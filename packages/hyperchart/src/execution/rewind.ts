import { actorPoolWorkerOccurrencePath } from "../core/actors.js";
import type { BranchId, DurableLogRecord } from "../core/durable_events.js";
import { instancePathFor, templatePath } from "../core/paths.js";
import { explainReplay } from "../core/replay_check.js";
import type { ChartAst, StatePath } from "../core/types.js";
import { openExecutionReplay, type RunHistoryStore } from "../runtime/generic/log_store.js";

export type RewindSelector = Readonly<{
	branchId: BranchId;
	state?: string;
	seqId?: number;
	to?: "compatible" | "retry";
	mode: "before" | "after";
}>;
export type RewindMatch = { index: number; label: string; recordSeqId: number; targetHeadSeqId: number | null };

export type RetryRewindReader = Pick<RunHistoryStore, "getBranch" | "getRecord">;

export type RetryRollbackTarget = Readonly<{
	/**
	 * Target head `seqId` to pass directly to `controller.moveBranch(branchId, targetHeadSeqId)`.
	 * `null` when the retry target is the root record (`parentId === null`), meaning rewind before root.
	 */
	targetHeadSeqId: number | null;
}>;

type FailureIntentRecord = Extract<DurableLogRecord, { type: "failure_intent" }>;
type CompleteStateActionRecord = Extract<DurableLogRecord, { type: "state_action"; kind: "complete" }>;

function completesCompoundExit(ast: ChartAst, compoundTemplate: StatePath, record: CompleteStateActionRecord): boolean {
	const recTemplate = templatePath(record.actionUid.state);
	const node = ast.states[recTemplate];
	if (node?.kind !== "state") {
		return false;
	}
	const eventType = record.event?.type;
	if (typeof eventType !== "string") {
		return false;
	}
	const transition = node.transitions[eventType];
	if (transition === undefined) {
		return false;
	}
	const resolvedTarget = node.parent === undefined ? transition.target : `${node.parent}.${transition.target}`;
	const targetNode = ast.states[resolvedTarget];
	return targetNode?.kind === "final" && targetNode.parent === compoundTemplate;
}

async function resolveCompoundRetrySeq(
	reader: RetryRewindReader,
	head: FailureIntentRecord,
	ast: ChartAst,
	compoundTemplate: StatePath,
): Promise<number | undefined> {
	const concreteCompound = instancePathFor(compoundTemplate, head.origin);
	const childPrefix = `${concreteCompound}.`;
	let earliestInvokeSeqId: number | undefined;
	let cursor = head.parentId;
	while (cursor !== null) {
		const record = await reader.getRecord(cursor);
		if (record === undefined) {
			break;
		}
		if (record.type === "state_action") {
			const state = record.actionUid.state;
			if (!state.startsWith(childPrefix)) {
				break;
			}
			if (record.kind === "complete" && completesCompoundExit(ast, compoundTemplate, record)) {
				break;
			}
			if (record.kind === "invoke") {
				earliestInvokeSeqId = record.seqId;
			}
		}
		cursor = record.parentId;
	}
	return earliestInvokeSeqId;
}

async function resolveAtomicRetrySeq(
	reader: RetryRewindReader,
	head: FailureIntentRecord,
	ast: ChartAst,
	targetTemplate: StatePath,
): Promise<number | undefined> {
	const targetNode = ast.states[targetTemplate];
	const concreteTarget = instancePathFor(targetTemplate, head.origin);
	const sharedParentTemplate =
		targetNode?.parent !== undefined && templatePath(head.origin).startsWith(`${targetNode.parent}.`)
			? targetNode.parent
			: undefined;
	if (sharedParentTemplate !== undefined) {
		const concreteParent = instancePathFor(sharedParentTemplate, head.origin);
		const parentPrefix = `${concreteParent}.`;
		let earliestInvokeSeqId: number | undefined;
		let cursor = head.parentId;
		while (cursor !== null) {
			const record = await reader.getRecord(cursor);
			if (record === undefined) {
				break;
			}
			if (record.type === "state_action") {
				const state = record.actionUid.state;
				if (!state.startsWith(parentPrefix)) {
					break;
				}
				if (record.kind === "complete" && completesCompoundExit(ast, sharedParentTemplate, record)) {
					break;
				}
				if (state === concreteTarget && record.kind === "invoke") {
					earliestInvokeSeqId = record.seqId;
				}
			}
			cursor = record.parentId;
		}
		return earliestInvokeSeqId;
	}
	let cursor = head.parentId;
	while (cursor !== null) {
		const record = await reader.getRecord(cursor);
		if (record === undefined) {
			break;
		}
		if (record.type === "state_action" && record.actionUid.state === concreteTarget && record.kind === "invoke") {
			return record.seqId;
		}
		cursor = record.parentId;
	}
	return undefined;
}

async function resolveSameStateInvokeSeq(reader: RetryRewindReader, head: FailureIntentRecord): Promise<number> {
	let targetSeqId = head.seqId;
	let cursor = head.parentId;
	while (cursor !== null) {
		const record = await reader.getRecord(cursor);
		if (record === undefined || record.type !== "state_action" || record.actionUid.state !== head.origin) {
			break;
		}
		targetSeqId = record.seqId;
		if (record.kind === "invoke") {
			break;
		}
		cursor = record.parentId;
	}
	return targetSeqId;
}

/**
 * Resolves the record `seqId` to rewind `before` when retrying a failed branch.
 *
 * - Returns `null` when the branch is empty or does not end in `failure_intent`.
 * - If the failed state declares `retryFrom` in `ast` (and `whenCodes`, if set,
 *   matches `failure_intent.code`), walks back to the earliest `invoke` of that
 *   compound/atomic retry scope without crossing an earlier completed visit.
 * - Otherwise walks back through contiguous `state_action` records for
 *   `failure_intent.origin` to the failed visit's `invoke` record.
 */
export async function resolveRetryRewindSeq(
	reader: RetryRewindReader,
	branchId: BranchId,
	ast: ChartAst,
): Promise<number | null> {
	const branch = await reader.getBranch(branchId);
	if (branch.headSeqId === null) {
		return null;
	}
	const head = await reader.getRecord(branch.headSeqId);
	if (head === undefined || head.type !== "failure_intent") {
		return null;
	}
	const originNode = ast.states[templatePath(head.origin)];
	const retryFrom = originNode?.kind === "state" ? originNode.retryFrom : undefined;
	const retryFromMatches =
		retryFrom !== undefined &&
		(retryFrom.whenCodes === undefined || (head.code !== undefined && retryFrom.whenCodes.includes(head.code)));
	if (retryFromMatches && retryFrom !== undefined) {
		const targetNode = ast.states[retryFrom.state];
		const resolved =
			targetNode?.kind === "compound"
				? await resolveCompoundRetrySeq(reader, head, ast, retryFrom.state)
				: targetNode?.kind === "state"
					? await resolveAtomicRetrySeq(reader, head, ast, retryFrom.state)
					: undefined;
		if (resolved !== undefined) {
			return resolved;
		}
	}
	return resolveSameStateInvokeSeq(reader, head);
}

function isUnknownBranchError(error: unknown): boolean {
	return error instanceof Error && error.message.startsWith("Unknown Hyperchart branch '");
}

/**
 * Resolves the rollback head target immediately before a failed branch's retry target,
 * in the exact shape accepted by `controller.moveBranch(branchId, targetHeadSeqId)`.
 *
 * - Returns `undefined` when the branch does not exist, is empty, or does not end in
 *   `failure_intent`.
 * - Resolves the retry target via {@link resolveRetryRewindSeq}: when the failed
 *   state declares a matching `retryFrom` (including `whenCodes` if set), targets
 *   the earliest `invoke` of that retry scope; otherwise targets the failed
 *   state's own `invoke` record (or the `failure_intent` itself if no contiguous
 *   `state_action` precedes it).
 * - Returns `{ targetHeadSeqId: targetRecord.parentId }` (`null` when the retry
 *   target is the root record with `parentId === null`).
 * - Throws if `resolveRetryRewindSeq` resolves a `seqId` whose record cannot be read.
 */
export async function resolveRetryRollbackSeq(
	reader: RetryRewindReader,
	branchId: BranchId,
	ast: ChartAst,
): Promise<RetryRollbackTarget | undefined> {
	let targetSeqId: number | null;
	try {
		targetSeqId = await resolveRetryRewindSeq(reader, branchId, ast);
	} catch (error) {
		if (isUnknownBranchError(error)) {
			return undefined;
		}
		throw error;
	}
	if (targetSeqId === null) {
		return undefined;
	}
	const target = await reader.getRecord(targetSeqId);
	if (target === undefined) {
		throw new Error(`Cannot find retry target seqId ${targetSeqId} in branch '${branchId}'`);
	}
	return { targetHeadSeqId: target.parentId };
}

export async function findRewindMatch(
	reader: RunHistoryStore,
	opts: RewindSelector,
	ast: ChartAst,
): Promise<RewindMatch> {
	const snapshot = await reader.captureSnapshot(opts.branchId);
	if (opts.seqId !== undefined) {
		const record = await reader.getRecord(opts.seqId);
		if (record === undefined) {
			throw new Error(`No durable log record with seqId ${opts.seqId}`);
		}
		return {
			index: -1,
			label: `${opts.mode} seqId ${opts.seqId}`,
			recordSeqId: opts.seqId,
			targetHeadSeqId: opts.mode === "before" ? record.parentId : record.seqId,
		};
	}
	if (opts.to === "retry") {
		const targetSeqId = await resolveRetryRewindSeq(reader, opts.branchId, ast);
		if (targetSeqId === null) {
			throw new Error(`Branch '${opts.branchId}' has no failure to rewind`);
		}
		const target = await reader.getRecord(targetSeqId);
		if (target === undefined) {
			throw new Error(`Cannot find retry target seqId ${targetSeqId} in branch '${opts.branchId}'`);
		}
		return {
			index: -1,
			label: `retry ${opts.mode} seqId ${targetSeqId}`,
			recordSeqId: targetSeqId,
			targetHeadSeqId: opts.mode === "before" ? target.parentId : target.seqId,
		};
	}
	const ancestry: DurableLogRecord[] = [];
	for await (const batch of openExecutionReplay(reader, { targetHeadSeqId: snapshot.headSeqId, afterSeqId: null })) {
		ancestry.push(...batch);
	}
	if (opts.to === "compatible") {
		const explanation = explainReplay(ast, ancestry);
		const broken = explanation.broken;
		if (broken === undefined) {
			const warnings = explanation.skipped.length + explanation.stale.length;
			throw new Error(
				warnings === 0
					? "Selected branch ancestry is already compatible with the current chart; no rewind needed"
					: `Selected branch ancestry has no structural incompatibility (${warnings} warning record(s)); choose state or seqId to move it`,
			);
		}
		const targetSeqId = broken.record.type === "state_action" ? (broken.invokeSeqId ?? broken.seqId) : broken.seqId;
		const index = ancestry.findIndex((record) => record.seqId === targetSeqId);
		const target = ancestry[index];
		if (target === undefined) {
			throw new Error(`Cannot find compatible target seqId ${targetSeqId} in branch '${opts.branchId}'`);
		}
		return {
			index,
			label: `compatible before seqId ${targetSeqId}`,
			recordSeqId: targetSeqId,
			targetHeadSeqId: target.parentId,
		};
	}
	const state = opts.state ?? "";
	const index = ancestry.findIndex((record, recordIndex) => recordMatchesState(ancestry, recordIndex, state));
	const record = ancestry[index];
	if (record === undefined) {
		throw new Error(`No durable log record matched state '${state}' in branch '${opts.branchId}'`);
	}
	return {
		index,
		label: `${opts.mode} state ${state}`,
		recordSeqId: record.seqId,
		targetHeadSeqId: opts.mode === "before" ? record.parentId : record.seqId,
	};
}

export function semanticStatesForRecord(
	record: DurableLogRecord,
	records: readonly DurableLogRecord[],
	recordIndex: number,
): StatePath[] {
	if (record.type === "spawned") {
		return [record.path];
	}
	if (record.type === "state_timer") {
		return [record.state];
	}
	if (record.type === "state_action") {
		return [record.actionUid.state];
	}
	if (record.type === "failure_intent") {
		return [record.origin];
	}
	if (record.type === "actor_created") {
		return [record.declaration, record.occurrence];
	}
	if (record.type === "actor_messages_enqueued") {
		return [record.source.producerState, record.occurrence];
	}
	if (record.type === "actor_broadcast_empty") {
		return [record.producerState];
	}
	if (record.type === "actor_message") {
		if (record.workerIndex === undefined) {
			return [record.occurrence];
		}
		const workerOccurrence = actorPoolWorkerOccurrencePath(record.occurrence, record.workerIndex);
		let accepted: Extract<DurableLogRecord, { type: "actor_message"; kind: "accepted" }> | undefined;
		if (record.kind === "accepted") {
			accepted = record;
		} else {
			for (let index = recordIndex - 1; index >= 0; index--) {
				const candidate = records[index];
				if (
					candidate?.type === "actor_message" &&
					candidate.kind === "accepted" &&
					candidate.occurrence === record.occurrence &&
					candidate.workerIndex === record.workerIndex &&
					candidate.messageId === record.messageId
				) {
					accepted = candidate;
					break;
				}
			}
		}
		return accepted === undefined
			? [record.occurrence, workerOccurrence]
			: [record.occurrence, workerOccurrence, accepted.receiveState];
	}
	if (record.type === "actor_scope") {
		return [record.occurrence];
	}
	if (record.type === "actor_call_resolved" || record.type === "actor_batch_call_resolved") {
		return [record.callerState];
	}
	return ["<run>"];
}

function recordMatchesState(records: readonly DurableLogRecord[], recordIndex: number, state: string): boolean {
	const record = records[recordIndex];
	return (
		record !== undefined &&
		semanticStatesForRecord(record, records, recordIndex).some(
			(path) => path === state || templatePath(path) === state || isUnderState(path, state),
		)
	);
}
function isUnderState(path: string, state: string): boolean {
	return (
		path === state ||
		path.startsWith(`${state}.`) ||
		path.startsWith(`${state}#`) ||
		templatePath(path).startsWith(`${state}.`)
	);
}
