import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { chart, compound, final, hyperchartSource, map, normalizeChartConfig, tsAction } from "@surprisal/hyperchart";
import type { DurableLogRecord } from "@surprisal/hyperchart";
import type { AgentEffect, AgentOutcome } from "../packages/hyperchart/src/core/machine.js";
import type { ActionUID } from "../packages/hyperchart/src/core/types.js";
import {
	createHyperchartRunnerController,
	findRewindMatch,
	resolveRetryRewindSeq,
	resolveRetryRollbackSeq,
	type HyperchartRunnerConfig,
	type RetryRewindReader,
	type SteerableAgentExecutor,
} from "@surprisal/hyperchart/runner";
import { resolveRunPaths, type RunStorage } from "../packages/hyperchart/src/runtime/generic/run_paths.js";

function makeReader(
	headSeqId: number | null,
	records: readonly DurableLogRecord[],
): RetryRewindReader & {
	captureSnapshot: (branchId: string) => Promise<{ branchId: string; headSeqId: number | null }>;
} {
	const bySeq = new Map(records.map((record) => [record.seqId, record]));
	return {
		captureSnapshot: async (branchId) => ({ branchId, headSeqId }),
		getBranch: async () => ({ branchId: "main", headSeqId, createdAt: 0 }),
		getRecord: async (seqId) => bySeq.get(seqId),
	};
}

function stateAction(
	seqId: number,
	parentId: number | null,
	state: string,
	kind: "invoke" | "complete" | "validated" | "retry",
	eventType?: string,
): DurableLogRecord {
	return {
		seqId,
		parentId,
		branchId: "main",
		timestamp: seqId * 1000,
		type: "state_action",
		kind,
		actionUid: { chart: "test-chart", state, action: "tsImport" },
		...(eventType === undefined ? {} : { event: { type: eventType } }),
	} as unknown as DurableLogRecord;
}

function failureIntent(
	seqId: number,
	parentId: number | null,
	origin: string,
	options?: { error?: string; code?: string },
): DurableLogRecord {
	return {
		seqId,
		parentId,
		branchId: "main",
		timestamp: seqId * 1000,
		type: "failure_intent",
		origin,
		error: options?.error ?? "failed",
		...(options?.code === undefined ? {} : { code: options.code }),
	} as unknown as DurableLogRecord;
}

function experimentChart(routeRetryFrom?: string | { state: string; whenCodes?: readonly string[] }) {
	return chart({
		id: "retry-from-test",
		initial: "prepare",
		states: {
			prepare: {
				kind: "state",
				action: tsAction("./step.mjs", "prepare"),
				transitions: { READY: "experiment" },
			},
			experiment: compound({
				initial: "run",
				states: {
					run: {
						kind: "state",
						action: tsAction("./step.mjs", "run"),
						transitions: { RAN: "review" },
					},
					review: {
						kind: "state",
						action: tsAction("./step.mjs", "review"),
						transitions: { REVIEWED: "route" },
					},
					route: {
						kind: "state",
						...(routeRetryFrom === undefined ? {} : { retryFrom: routeRetryFrom }),
						action: tsAction("./step.mjs", "route"),
						transitions: {
							RETRY: "run",
							COMPLETE: "finalize",
						},
					},
					finalize: {
						kind: "state",
						action: tsAction("./step.mjs", "finalize"),
						transitions: { FINALIZED: "done" },
					},
					done: final(),
				},
				onDone: "done",
			}),
			done: final(),
		},
	});
}

describe("declarative retryFrom and to=retry rewind", () => {
	it("normalizes, validates, and renders retryFrom in chart source", () => {
		const valid = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		expect(valid.ok).toBe(true);
		if (!valid.ok) {
			return;
		}
		const route = valid.ast.states["experiment.route"];
		expect(route?.kind).toBe("state");
		if (route?.kind === "state") {
			expect(route.retryFrom).toEqual({
				state: "experiment",
				whenCodes: ["EXPERIMENT_REJECTED"],
			});
		}
		const source = hyperchartSource(valid.ast);
		expect(source).toContain("retryFrom:");
		expect(source).toContain('"EXPERIMENT_REJECTED"');

		const unknown = normalizeChartConfig(experimentChart("does.not.exist"));
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) {
			expect(unknown.diagnostics.some((d) => d.code === "UNKNOWN_RETRY_FROM_TARGET")).toBe(true);
		}

		const finalTarget = normalizeChartConfig(experimentChart("done"));
		expect(finalTarget.ok).toBe(false);
		if (!finalTarget.ok) {
			expect(finalTarget.diagnostics.some((d) => d.code === "INVALID_RETRY_FROM_TARGET")).toBe(true);
		}

		const badCodes = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: [] }));
		expect(badCodes.ok).toBe(false);
		if (!badCodes.ok) {
			expect(badCodes.diagnostics.some((d) => d.code === "INVALID_RETRY_FROM")).toBe(true);
		}
	});

	it("rewinds to compound entry when failure code matches retryFrom.whenCodes, skipping interleaved records", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const emitBefore = {
			seqId: 100,
			parentId: 99,
			branchId: "main",
			timestamp: 100_000,
			type: "emit",
			origin: "prepare",
		} as unknown as DurableLogRecord;
		const interleavedTimer = {
			seqId: 109,
			parentId: 108,
			branchId: "main",
			timestamp: 109_000,
			type: "state_timer",
			state: "experiment.run",
		} as unknown as DurableLogRecord;

		const reader = makeReader(114, [
			stateAction(99, null, "prepare", "complete"),
			emitBefore,
			// Attempt 1
			stateAction(101, 100, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(103, 102, "experiment.review", "invoke"),
			stateAction(104, 103, "experiment.review", "complete"),
			stateAction(105, 104, "experiment.route", "invoke"),
			stateAction(106, 105, "experiment.route", "complete"),
			// Attempt 2
			stateAction(107, 106, "experiment.run", "invoke"),
			stateAction(108, 107, "experiment.run", "complete"),
			interleavedTimer,
			stateAction(110, 109, "experiment.review", "invoke"),
			stateAction(111, 110, "experiment.review", "complete"),
			stateAction(112, 111, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(101);
		const match = await findRewindMatch(reader as never, { branchId: "main", to: "retry", mode: "before" }, parsed.ast);
		expect(match.recordSeqId).toBe(101);
		expect(match.targetHeadSeqId).toBe(100);
	});

	it("falls back to single-state invoke rewind when failure code does not match whenCodes", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const reader = makeReader(114, [
			stateAction(101, null, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(110, 102, "experiment.review", "invoke"),
			stateAction(111, 110, "experiment.review", "complete"),
			stateAction(112, 111, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { error: "ENOENT" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(112);
	});

	it("does not cross an earlier completed compound visit when rewinding via retryFrom", async () => {
		const parsed = normalizeChartConfig(experimentChart("experiment"));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const reader = makeReader(210, [
			stateAction(190, null, "experiment.run", "invoke"),
			stateAction(195, 190, "experiment.finalize", "complete", "FINALIZED"),
			stateAction(201, 195, "experiment.run", "invoke"),
			stateAction(202, 201, "experiment.run", "complete"),
			stateAction(203, 202, "experiment.review", "invoke"),
			stateAction(204, 203, "experiment.review", "complete"),
			stateAction(205, 204, "experiment.route", "invoke"),
			failureIntent(210, 205, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(201);
	});

	it("supports atomic retryFrom targets and concretizes map instance prefixes", async () => {
		const mapped = normalizeChartConfig(
			chart({
				id: "mapped-retry",
				initial: "seed",
				states: {
					seed: {
						kind: "state",
						action: tsAction("./step.mjs", "seed"),
						transitions: { READY: "batch" },
					},
					batch: map({
						over: { kind: "result", state: "seed" },
						initial: "work",
						states: {
							work: compound({
								initial: "run",
								states: {
									run: {
										kind: "state",
										action: tsAction("./step.mjs", "run"),
										transitions: { RAN: "check" },
									},
									check: {
										kind: "state",
										retryFrom: "batch.work.run",
										action: tsAction("./step.mjs", "check"),
										transitions: { RETRY: "run", OK: "done" },
									},
									done: final(),
								},
								onDone: "done",
							}),
							done: final(),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);
		if (!mapped.ok) {
			throw new Error("expected valid mapped chart");
		}

		const reader = makeReader(50, [
			stateAction(10, null, "batch#1.work.run", "invoke"),
			stateAction(20, 10, "batch#2.work.run", "invoke"),
			stateAction(21, 20, "batch#2.work.run", "complete"),
			stateAction(22, 21, "batch#2.work.check", "invoke"),
			stateAction(23, 22, "batch#2.work.check", "complete", "RETRY"),
			stateAction(30, 23, "batch#2.work.run", "invoke"),
			stateAction(31, 30, "batch#2.work.run", "complete"),
			stateAction(40, 31, "batch#2.work.check", "invoke"),
			failureIntent(50, 40, "batch#2.work.check"),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", mapped.ast)).toBe(20);
	});
});

describe("resolveRetryRollbackSeq", () => {
	it("returns parentId of the matching retryFrom target record", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}
		const reader = makeReader(114, [
			stateAction(100, null, "prepare", "complete"),
			stateAction(101, 100, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(112, 102, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRollbackSeq(reader, "main", parsed.ast)).toBe(100);
	});

	it("returns 0 when the retry target is the root record (parentId === null)", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}
		const reader = makeReader(114, [
			stateAction(101, null, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(112, 102, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRollbackSeq(reader, "main", parsed.ast)).toBe(0);
	});

	it("falls back to parentId of the failed state's invoke record when retryFrom does not match or is absent", async () => {
		const withCodes = normalizeChartConfig(
			experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }),
		);
		const withoutRetryFrom = normalizeChartConfig(experimentChart());
		if (!withCodes.ok || !withoutRetryFrom.ok) {
			throw new Error("expected valid charts");
		}
		const reader = makeReader(114, [
			stateAction(101, null, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(112, 102, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { code: "OTHER_ERROR" }),
		]);

		expect(await resolveRetryRollbackSeq(reader, "main", withCodes.ast)).toBe(102);
		expect(await resolveRetryRollbackSeq(reader, "main", withoutRetryFrom.ast)).toBe(102);

		// When no contiguous state_action precedes failure_intent, falls back to failure_intent.parentId ?? 0.
		const bareFailureReader = makeReader(114, [
			stateAction(102, null, "experiment.run", "complete"),
			failureIntent(114, 102, "experiment.route", { code: "OTHER_ERROR" }),
		]);
		expect(await resolveRetryRollbackSeq(bareFailureReader, "main", withoutRetryFrom.ast)).toBe(102);
	});

	it("returns null for non-failed, empty, or nonexistent branches", async () => {
		const parsed = normalizeChartConfig(experimentChart("experiment"));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const emptyReader = makeReader(null, []);
		expect(await resolveRetryRollbackSeq(emptyReader, "main", parsed.ast)).toBeNull();

		const runningReader = makeReader(101, [stateAction(101, null, "experiment.run", "invoke")]);
		expect(await resolveRetryRollbackSeq(runningReader, "main", parsed.ast)).toBeNull();

		const missingBranchReader: RetryRewindReader = {
			getBranch: async (branchId) => {
				throw new Error(`Unknown Hyperchart branch '${branchId}'`);
			},
			getRecord: async () => undefined,
		};
		expect(await resolveRetryRollbackSeq(missingBranchReader, "missing", parsed.ast)).toBeNull();
	});

	it("propagates real storage errors instead of swallowing them", async () => {
		const parsed = normalizeChartConfig(experimentChart("experiment"));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}
		const brokenReader: RetryRewindReader = {
			getBranch: async () => {
				throw new Error("ECONNRESET: database unavailable");
			},
			getRecord: async () => undefined,
		};

		await expect(resolveRetryRollbackSeq(brokenReader, "main", parsed.ast)).rejects.toThrow("ECONNRESET");
	});
});

const tempRoots: string[] = [];

afterEach(() => {
	for (const root of tempRoots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

class ControlledExecutor implements SteerableAgentExecutor {
	private emit?: (outcome: AgentOutcome) => void;
	constructor(private readonly onStart?: (effect: AgentEffect, emit: (outcome: AgentOutcome) => void) => void) {}
	start(effect: AgentEffect, emit: (outcome: AgentOutcome) => void): void {
		this.emit = emit;
		this.onStart?.(effect, emit);
	}
	async cancel(_actionUid: ActionUID): Promise<void> {}
	async dispose(): Promise<void> {}
	async steer() {
		return undefined;
	}
	respond(outcome: AgentOutcome): void {
		this.emit?.(outcome);
	}
}

function readJournalRecords(runDir: string): DurableLogRecord[] {
	return readFileSync(join(runDir, "log.jsonl"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { kind?: string } & DurableLogRecord)
		.filter((entry) => entry.kind !== "branch");
}

function createRunnerFixture(
	chartSource: string,
	extraFiles: Record<string, string> = {},
	opts: { runId?: string; chartId?: string; startInitialBranches?: boolean } = {},
): {
	workDir: string;
	runDir: string;
	storage: RunStorage;
	config: HyperchartRunnerConfig;
} {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-retry-rollback-"));
	tempRoots.push(root);
	const workDir = join(root, "work");
	const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" };
	const runId = opts.runId ?? "retry-rollback-run";
	const chartId = opts.chartId ?? "retry-rollback-chart";
	const runDir = resolveRunPaths(runId, storage).runDir;
	mkdirSync(workDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });
	const chartPath = join(workDir, "chart.mjs");
	writeFileSync(chartPath, chartSource, "utf8");
	for (const [name, content] of Object.entries(extraFiles)) {
		writeFileSync(join(workDir, name), content, "utf8");
	}
	return {
		workDir,
		runDir,
		storage,
		config: {
			runId,
			branchId: "main",
			storage,
			chartPath,
			chartId,
			workDir,
			...(opts.startInitialBranches === undefined ? {} : { startInitialBranches: opts.startInitialBranches }),
		},
	};
}

const hyperchartUrl = pathToFileURL(join(process.cwd(), "packages/hyperchart/src/index.ts")).href;

describe("HyperchartRunnerController resolveRetryRollbackSeq & startInitialBranches", () => {
	it("supports startInitialBranches: false, resolves retryFrom rollback seq, and recovers already-failed main", async () => {
		const chartSource = `
import { chart, compound, final, tsAction } from ${JSON.stringify(hyperchartUrl)};

export default chart({
	id: "retry-rollback-chart",
	initial: "prepare",
	states: {
		prepare: {
			kind: "state",
			action: tsAction("./step.mjs", "prepare"),
			transitions: { PREPARED: "experiment" },
		},
		experiment: compound({
			initial: "run",
			states: {
				run: {
					kind: "state",
					action: tsAction("./step.mjs", "run"),
					transitions: { RAN: "check" },
				},
				check: {
					kind: "state",
					retryFrom: { state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] },
					action: tsAction("./step.mjs", "check"),
					transitions: { DONE: "done" },
				},
				done: final(),
			},
			onDone: "finished",
		}),
		finished: final(),
	},
});
`;
		const stepSource = `
export async function prepare() {
	return { type: "PREPARED", output: { ok: true } };
}
export async function run() {
	return { type: "RAN", output: { ran: true } };
}
export async function check() {
	const err = new Error("rejected by verifier");
	err.code = "EXPERIMENT_REJECTED";
	throw err;
}
`;
		const fixture = createRunnerFixture(chartSource, { "step.mjs": stepSource }, { startInitialBranches: false });

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		expect(controller.liveBranchIds).toEqual([]);
		expect(controller.canStartBranch("main")).toBe(true);
		expect(await controller.durableBranchIds()).toEqual(["main"]);

		const hold = controller.acquireHold();
		const aggregatePromise = controller.start();
		expect(controller.liveBranchIds).toEqual([]);

		const branchOutcome = await controller.startBranch("main");
		expect(branchOutcome.outcome).toBe("failed");
		expect(branchOutcome.failure?.origin).toBe("experiment.check");
		expect(branchOutcome.failure?.code).toBe("EXPERIMENT_REJECTED");

		const records = readJournalRecords(fixture.runDir);
		const runInvoke = records.find(
			(record) =>
				record.type === "state_action" && record.kind === "invoke" && record.actionUid.state === "experiment.run",
		);
		if (runInvoke === undefined) {
			throw new Error("expected experiment.run invoke record");
		}
		const expectedRollbackSeq = runInvoke.parentId ?? 0;

		expect(await controller.resolveRetryRollbackSeq("main")).toBe(expectedRollbackSeq);
		expect(await controller.resolveRetryRollbackSeq("nonexistent")).toBeNull();

		hold.release();
		const aggregate = await aggregatePromise;
		expect(aggregate.state).toBe("failed");

		// Strictly read-only: still works cleanly after the runner has closed its writer store.
		expect(await controller.resolveRetryRollbackSeq("main")).toBe(expectedRollbackSeq);

		// Simulating controller restart after a crash between failure_intent and persisting halt_state:
		// a new controller with startInitialBranches: false can explicitly startBranch("main"),
		// immediately observes the durable failure without re-running actions, and resolves the same rollback seq.
		const restarted = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		expect(restarted.canStartBranch("main")).toBe(true);
		const restartedHold = restarted.acquireHold();
		const restartedAggregate = restarted.start();
		const recoveredOutcome = await restarted.startBranch("main");
		expect(recoveredOutcome.outcome).toBe("failed");
		expect(recoveredOutcome.failure?.origin).toBe("experiment.check");
		expect(recoveredOutcome.failure?.code).toBe("EXPERIMENT_REJECTED");
		expect(await restarted.resolveRetryRollbackSeq("main")).toBe(expectedRollbackSeq);

		restartedHold.release();
		expect((await restartedAggregate).state).toBe("failed");
	});

	it("is safe to call concurrently while a branch is actively running", async () => {
		const chartSource = `
import { agent, chart, final } from ${JSON.stringify(hyperchartUrl)};

export default chart({
	id: "concurrent-rollback-check",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: agent("worker", "do work"),
			transitions: { DONE: "finished" },
		},
		finished: final(),
	},
});
`;
		const fixture = createRunnerFixture(
			chartSource,
			{},
			{ chartId: "concurrent-rollback-check", startInitialBranches: false },
		);
		let resolveStarted!: () => void;
		const started = new Promise<void>((resolve) => {
			resolveStarted = resolve;
		});
		const executor = new ControlledExecutor(() => resolveStarted());

		const controller = await createHyperchartRunnerController(fixture.config, () => executor);
		const hold = controller.acquireHold();
		const aggregatePromise = controller.start();
		const branchPromise = controller.startBranch("main");

		await started;
		// Call resolveRetryRollbackSeq concurrently while the runner's writer store is active.
		const concurrentReads = await Promise.all([
			controller.resolveRetryRollbackSeq("main"),
			controller.resolveRetryRollbackSeq("main"),
			controller.resolveRetryRollbackSeq("missing-branch"),
		]);
		expect(concurrentReads).toEqual([null, null, null]);

		executor.respond({ kind: "completed", event: { type: "DONE", output: { ok: true } } });
		const outcome = await branchPromise;
		expect(outcome.outcome).toBe("complete");

		// Completed branch has no failure_intent.
		expect(await controller.resolveRetryRollbackSeq("main")).toBeNull();

		hold.release();
		expect((await aggregatePromise).state).toBe("complete");
	});

	it("completes cleanly when startInitialBranches: false has no branches started", async () => {
		const chartSource = `
import { agent, chart, final } from ${JSON.stringify(hyperchartUrl)};

export default chart({
	id: "empty-start-chart",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: agent("worker", "do work"),
			transitions: { DONE: "finished" },
		},
		finished: final(),
	},
});
`;
		const fixture = createRunnerFixture(chartSource, {}, { chartId: "empty-start-chart", startInitialBranches: false });
		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const hold = controller.acquireHold();
		const aggregatePromise = controller.start();
		hold.release();
		const outcome = await aggregatePromise;
		expect(outcome).toEqual({ state: "complete", branches: [] });
	});
});
