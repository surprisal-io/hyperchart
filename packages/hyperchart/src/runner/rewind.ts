import type { BranchId, DurableLogRecord } from "../core/durable_events.js";
import { parseChartModuleSync } from "../core/inspect.js";
import type { ChartAst } from "../core/types.js";
import { assertRunOwnership, assertStoppedRun } from "./branches.js";
import { BranchExecution } from "../execution/branch_execution.js";
import { findRewindMatch, type RewindMatch } from "../execution/rewind.js";
export { findRewindMatch, semanticStatesForRecord } from "../execution/rewind.js";
import { collectBranches, type RunLogStore } from "../runtime/generic/log_store.js";
import { openRunLogStore } from "../runtime/generic/log_store_factory.js";
import { PostgresLogStore } from "../runtime/generic/postgres_log_store.js";
import { loadRunMeta } from "../runtime/generic/run_dir.js";
import { requestLiveRunnerBranchMove, type RunnerMoveBranchCommit } from "../runtime/generic/runner_control.js";
import { isRunLive, patchRunStatus, readRunStatus } from "../runtime/generic/run_status.js";

export type RewindMode = "before" | "after";

export type RewindOptions = {
	runId: string;
	branchId: BranchId;
	state?: string;
	seqId?: number;
	to?: "compatible";
	mode: RewindMode;
	/** Working directory the run must belong to; rewinding a foreign run is refused. */
	cwd: string;
	/** Optional explicit chart path override (takes precedence over stored run meta). */
	chartPath?: string;
	/** Optional export name override when `chartPath` is supplied. */
	exportName?: string;
	/** Optional pre-parsed chart AST override (avoids re-parsing from disk). */
	ast?: ChartAst;
};

export type RewindResult = {
	runId: string;
	chartId: string;
	branchId: BranchId;
	targetLabel: string;
	previousHeadSeqId: number | null;
	headSeqId: number | null;
	/** Every machine record and downstream file remains in place. */
	preservedRecords: number;
};

/**
 * Move one durable named head. This operation is append-only: it never rewrites
 * log.jsonl and never moves/deletes sessions, gates, notifications, or artifacts.
 */
export async function rewindHyperchartRun(opts: RewindOptions): Promise<RewindResult> {
	const targetCount = [opts.state, opts.seqId, opts.to].filter((target) => target !== undefined).length;
	if (targetCount !== 1) {
		throw new Error("rewind requires exactly one of state, seqId, or to=compatible");
	}
	const status = await readRunStatus(opts.runId);
	const live = isRunLive(status);
	if (!live) {
		await assertStoppedRun(opts.runId, "rewinding");
	}
	await assertRunOwnership(opts.runId, opts.cwd);
	let ast: ChartAst;
	if (opts.ast !== undefined) {
		ast = opts.ast;
	} else {
		const meta = opts.chartPath === undefined ? await loadRunMeta(opts.runId) : undefined;
		const chartPath = opts.chartPath ?? meta!.chartPath;
		const exportName = opts.exportName ?? meta?.exportName;
		const parsed = parseChartModuleSync(chartPath, exportName === undefined ? {} : { exportName });
		if (!parsed.ok) {
			throw new Error(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
		}
		ast = parsed.ast;
	}

	const store = await openRunLogStore(opts.runId, { branchId: opts.branchId, access: live ? "read" : "writer" });
	let match: RewindMatch;
	let moveCommit: RunnerMoveBranchCommit | undefined;
	try {
		const previous = await store.getBranch(opts.branchId);
		match = await findRewindMatch(store, opts, ast);
		if (match.targetHeadSeqId === previous.headSeqId) {
			throw new Error(`Rewind would not move branch '${opts.branchId}'; choose a different target`);
		}
		if (!live) {
			const semantic = await BranchExecution.restore({
				ast,
				branchId: opts.branchId,
				store,
				saveCheckpoint: "never",
				snapshot: { branchId: opts.branchId, headSeqId: match.targetHeadSeqId },
			});
			const checkpoint = semantic.prepareExactCheckpoint(match.targetHeadSeqId);
			const moved = await store.moveBranch(
				opts.branchId,
				match.targetHeadSeqId,
				checkpoint === undefined ? undefined : { checkpoint },
			);
			moveCommit = {
				moveSeqId: moved.moveSeqId,
				previousHeadSeqId: moved.previousHeadSeqId,
				preservedRecords: moved.preservedRecords,
			};
		}
	} finally {
		await store.close();
	}
	if (live) {
		if (status?.attemptId === undefined) {
			throw new Error(`Live run '${opts.runId}' has no runner attempt identity`);
		}
		moveCommit = await requestLiveRunnerBranchMove(opts.runId, {
			attemptId: status.attemptId,
			branchId: opts.branchId,
			targetHeadSeqId: match.targetHeadSeqId,
		});
	} else {
		await patchRunStatus(opts.runId, {
			chartId: ast.id,
			branchIds: [opts.branchId],
			state: "stopped",
			pid: undefined,
			heartbeatAt: undefined,
			exitCode: 0,
			error: undefined,
		});
	}
	if (moveCommit === undefined) {
		throw new Error("Branch move completed without commit metadata");
	}
	return {
		runId: opts.runId,
		chartId: ast.id,
		branchId: opts.branchId,
		targetLabel: match.label,
		previousHeadSeqId: moveCommit.previousHeadSeqId,
		headSeqId: match.targetHeadSeqId,
		preservedRecords: moveCommit.preservedRecords,
	};
}

export type RunRewindToSeqOptions = Readonly<{
	runId: string;
	targetSeqId: number;
	/** Working directory the run must belong to; rewinding a foreign run is refused. */
	cwd: string;
}>;

export type RunBranchRewindMove = Readonly<{
	branchId: BranchId;
	previousHeadSeqId: number | null;
	targetHeadSeqId: number | null;
	createdAfterTarget: boolean;
	failedAfterTarget: boolean;
}>;

export type RunRewindToSeqPlan = Readonly<{
	runId: string;
	targetSeqId: number;
	moves: readonly RunBranchRewindMove[];
	failedBranches: number;
	createdBranches: number;
}>;

function isFailureRecord(record: DurableLogRecord): boolean {
	return (
		record.type === "failure_intent" ||
		("error" in record && typeof record.error === "string" && record.error.length > 0)
	);
}

async function computeRunRewindPlan(
	store: RunLogStore,
	runId: string,
	targetSeqId: number,
): Promise<RunRewindToSeqPlan> {
	const branches = await collectBranches(store);
	const targetRecord = targetSeqId > 0 ? await store.getRecord(targetSeqId) : undefined;
	const moves: RunBranchRewindMove[] = [];
	let failedBranches = 0;
	let createdBranches = 0;

	for (const branch of branches) {
		if (branch.headSeqId === null) {
			continue;
		}
		const createdAfterTarget =
			targetSeqId === 0 || (targetRecord !== undefined && branch.createdAt > targetRecord.timestamp);
		let failedAfterTarget = false;
		let cursor: number | null = branch.headSeqId;

		while (cursor !== null && cursor > targetSeqId) {
			const record = await store.getRecord(cursor);
			if (record === undefined) {
				cursor = null;
				break;
			}
			if (isFailureRecord(record)) {
				failedAfterTarget = true;
			}
			cursor = record.parentId;
		}

		const targetHeadSeqId = createdAfterTarget ? null : cursor;
		if (targetHeadSeqId === branch.headSeqId) {
			continue;
		}
		if (createdAfterTarget) {
			createdBranches += 1;
		}
		if (failedAfterTarget) {
			failedBranches += 1;
		}
		moves.push({
			branchId: branch.branchId,
			previousHeadSeqId: branch.headSeqId,
			targetHeadSeqId,
			createdAfterTarget,
			failedAfterTarget,
		});
	}

	return { runId, targetSeqId, moves, failedBranches, createdBranches };
}

/**
 * Preview which branches would move to restore the whole run to `targetSeqId`.
 * Branches created after `targetSeqId` move to `null`.
 */
export async function planHyperchartRunRewindToSeq(opts: RunRewindToSeqOptions): Promise<RunRewindToSeqPlan> {
	await assertRunOwnership(opts.runId, opts.cwd);
	const store = await openRunLogStore(opts.runId, { access: "read" });
	try {
		return await computeRunRewindPlan(store, opts.runId, opts.targetSeqId);
	} finally {
		await store.close();
	}
}

/**
 * Atomically rewind every branch in a stopped run back to `targetSeqId` using
 * append-only `branch_move` entries. Branches created after `targetSeqId` are
 * moved to `null`.
 */
export async function rewindHyperchartRunToSeq(opts: RunRewindToSeqOptions): Promise<RunRewindToSeqPlan> {
	await assertStoppedRun(opts.runId, "rewinding");
	await assertRunOwnership(opts.runId, opts.cwd);
	const meta = await loadRunMeta(opts.runId);
	const store = await openRunLogStore(opts.runId, { access: "writer" });
	let plan: RunRewindToSeqPlan;
	try {
		plan = await computeRunRewindPlan(store, opts.runId, opts.targetSeqId);
		if (plan.moves.length > 0) {
			if (store instanceof PostgresLogStore) {
				await store.transaction(async (tx) => {
					for (const move of plan.moves) {
						await tx.moveBranch(move.branchId, move.targetHeadSeqId);
					}
				});
			} else {
				for (const move of plan.moves) {
					await store.moveBranch(move.branchId, move.targetHeadSeqId);
				}
			}
		}
	} finally {
		await store.close();
	}
	await patchRunStatus(opts.runId, {
		chartId: meta.chartId,
		branchIds: plan.moves.map((move) => move.branchId),
		state: "stopped",
		pid: undefined,
		heartbeatAt: undefined,
		exitCode: 0,
		error: undefined,
	});
	return plan;
}
