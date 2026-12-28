import { actionUidKey } from "./action_uid.js";
import type { DurableLogRecord, DurableRecordDraft, GateOpenedLog } from "./durable_events.js";
import {
	actorContextForState,
	actorGenerationPath,
	actorLogicalOccurrencePath,
	actorOccurrencePath,
} from "./actors.js";
import { declaredArtifactsForState } from "./normalize.js";
import { nodeAt, templatePath } from "./paths.js";
import {
	createBranchProjection,
	projectBranch,
	type BranchProjection,
	projectedActorEndpoint,
	type ProjectionSkippedRecord,
} from "./projection.js";
import type { ActionUID, ChartAst, JsonValue, StatePath } from "./types.js";
import { gateOpenedDraft, userInteractionOpenedDraft } from "./machine.js";

export type ReplayBrokenRecord = Readonly<{
	index: number;
	seqId: number;
	record: DurableLogRecord;
	error: string;
	state?: StatePath;
	invokeSeqId?: number;
}>;

export type ReplaySkippedRecord = ProjectionSkippedRecord &
	Readonly<{
		index: number;
		seqId: number;
	}>;

export type ReplayStaleRecord = Readonly<{
	index: number;
	seqId: number;
	record: DurableLogRecord;
	state: StatePath;
	reason:
		| "action_definition_changed"
		| "guard_changed"
		| "guard_removed"
		| "actor_definition_changed"
		| "actor_placement_changed"
		| "actor_message_source_changed"
		| "actor_reply_contract_changed"
		| "user_interaction_contract_changed"
		| "gate_contract_changed";
	message: string;
	invokeSeqId?: number;
}>;

// A completion admitted for a state that declares deliverables, but recorded without artifact
// pins: a pre-versioning log or a runtime without an artifact store. The historical artifact
// values of such completions are unverifiable — a diagnostic, never an error.
export type ReplayUnpinnedRecord = Readonly<{
	index: number;
	seqId: number;
	record: DurableLogRecord;
	state: StatePath;
	message: string;
}>;

export type ReplayExplanation = Readonly<{
	// Number of records that applied before the first structurally broken record. If there is no
	// broken record this equals log.length. This is an array prefix end, not a durable seqId.
	prefixEnd: number;
	// Durable seqId of the last record in the valid prefix, when there is one.
	seqId?: number;
	broken?: ReplayBrokenRecord;
	skipped: readonly ReplaySkippedRecord[];
	stale: readonly ReplayStaleRecord[];
	unpinned: readonly ReplayUnpinnedRecord[];
}>;

export type ReplayRecordDiagnostics = Readonly<{
	stale: readonly ReplayStaleRecord[];
	unpinned: readonly ReplayUnpinnedRecord[];
}>;

/** @internal Streaming compatibility diagnostics evaluated against the projection prefix. */
export function replayRecordDiagnostics(
	ast: ChartAst,
	projection: BranchProjection,
	index: number,
	record: DurableLogRecord,
): ReplayRecordDiagnostics {
	const unpinned = unpinnedRecordFor(ast, index, record);
	return {
		stale: staleRecordsFor(ast, projection, index, record),
		unpinned: unpinned === undefined ? [] : [unpinned],
	};
}

/** Removed-guard verdicts are informational; every other compatibility gate remains. */
export function hasBlockingReplayWarnings(explanation: {
	skipped: readonly ProjectionSkippedRecord[];
	stale: readonly ReplayStaleRecord[];
}): boolean {
	return explanation.skipped.length > 0 || explanation.stale.some((entry) => entry.reason !== "guard_removed");
}

export function explainReplay(ast: ChartAst, log: readonly DurableLogRecord[]): ReplayExplanation {
	const projection = createBranchProjection(ast);
	const skipped: ReplaySkippedRecord[] = [];
	const stale: ReplayStaleRecord[] = [];
	const unpinned: ReplayUnpinnedRecord[] = [];
	for (let index = 0; index < log.length; index++) {
		const record = log[index];
		if (record === undefined) {
			continue;
		}
		const diagnostics = replayRecordDiagnostics(ast, projection, index, record);
		stale.push(...diagnostics.stale);
		unpinned.push(...diagnostics.unpinned);
		const skippedForRecord: ProjectionSkippedRecord[] = [];
		try {
			projectBranch(projection, ast, [record], [], skippedForRecord);
		} catch (error) {
			const previous = index > 0 ? log[index - 1] : undefined;
			return {
				prefixEnd: index,
				...(previous === undefined ? {} : { seqId: previous.seqId }),
				broken: brokenRecordFor(projection, log, index, record, error),
				skipped,
				stale,
				unpinned,
			};
		}
		for (const entry of skippedForRecord) {
			skipped.push({ ...entry, index, seqId: record.seqId });
		}
	}
	const last = log[log.length - 1];
	return {
		prefixEnd: log.length,
		...(last === undefined ? {} : { seqId: last.seqId }),
		skipped,
		stale,
		unpinned,
	};
}

function unpinnedRecordFor(ast: ChartAst, index: number, record: DurableLogRecord): ReplayUnpinnedRecord | undefined {
	if (record.type !== "state_action" || record.kind !== "complete") {
		return undefined;
	}
	if (record.artifacts !== undefined || record.event.type === "FAILED") {
		return undefined;
	}
	const state = record.actionUid.state;
	const node = actorContextForState(ast, state)?.node ?? nodeAt(ast, state);
	if (node?.kind !== "state" || declaredArtifactsForState(node) === undefined) {
		return undefined;
	}
	return {
		index,
		seqId: record.seqId,
		record,
		state,
		message: `Completion for state ${state} has declared deliverables but no artifact pins; historical artifact values are unverifiable`,
	};
}

function staleRecordsFor(
	ast: ChartAst,
	projection: BranchProjection,
	index: number,
	record: DurableLogRecord,
): ReplayStaleRecord[] {
	if ((record.type === "user_interaction" || record.type === "gate") && record.kind === "opened") {
		const pending = projection.pendingActions.find(
			(entry) =>
				sameActionUid(entry.actionUid, record.actionUid) &&
				entry.seqId === record.phaseSeqId &&
				entry.phase === "running",
		);
		if (pending === undefined) {
			return [];
		}
		const expected =
			record.type === "gate"
				? expectedGateOpened(ast, projection, pending, record)
				: userInteractionOpenedDraft({ ast, projection }, pending);
		// Resolved gate input is durable informational provenance for consumers, not replay identity.
		// Omitting it preserves old opened records, while all pre-existing rendered-contract checks remain exact.
		if (
			expected !== undefined &&
			stableStringify(openedComparable(expected)) === stableStringify(openedComparable(record))
		) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state: record.actionUid.state,
				reason: record.type === "gate" ? "gate_contract_changed" : "user_interaction_contract_changed",
				message: `Rendered ${record.type === "gate" ? "gate" : "user interaction"} contract for ${record.actionUid.state} changed since gate seqId ${record.seqId}`,
				invokeSeqId: pending.invokeSeqId,
			},
		];
	}
	if (record.type === "actor_created") {
		const actor = ast.actors[record.declaration];
		if (actor === undefined) {
			return [
				{
					index,
					seqId: record.seqId,
					record,
					state: record.declaration,
					reason: "actor_placement_changed",
					message: `Actor declaration ${record.declaration} was removed or moved`,
				},
			];
		}
		const ownerMatches =
			(actor.owner === undefined) === (record.owner === undefined) &&
			(actor.owner === undefined || (record.owner !== undefined && templatePath(record.owner) === actor.owner));
		const keyMatches = (actor.kind === "actorMap") === (record.key !== undefined);
		const logicalOccurrence = actorLogicalOccurrencePath(record.occurrence, record.generation);
		const expectedLogicalOccurrence = actorOccurrencePath(actor, record.owner, record.key);
		if (
			!ownerMatches ||
			!keyMatches ||
			logicalOccurrence !== expectedLogicalOccurrence ||
			record.occurrence !== actorGenerationPath(logicalOccurrence, record.generation)
		) {
			return [
				{
					index,
					seqId: record.seqId,
					record,
					state: record.declaration,
					reason: "actor_placement_changed",
					message: `Actor owner, occurrence, or generation placement changed for ${record.declaration}`,
				},
			];
		}
		if (stableStringify(actor) === stableStringify(record.definition)) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state: record.declaration,
				reason: "actor_definition_changed",
				message: `Actor definition or protocol for ${record.declaration} changed since creation seqId ${record.seqId}`,
			},
		];
	}
	if (record.type === "actor_messages_enqueued" || record.type === "actor_broadcast_empty") {
		const actorContext = actorContextForState(ast, record.source.producerState);
		const current = actorContext?.node ?? nodeAt(ast, record.source.producerState);
		const selfSource = (current?.kind === "send" || current?.kind === "sendBatch") && current.self === true;
		if (
			record.type === "actor_messages_enqueued" &&
			selfSource &&
			(actorContext === undefined ||
				record.occurrence !== actorContext.endpointOccurrence ||
				record.source.targetDeclaration !== actorContext.declaration.path)
		) {
			return [
				{
					index,
					seqId: record.seqId,
					record,
					state: record.source.producerState,
					reason: "actor_message_source_changed",
					message: `Actor self-send escaped its producer occurrence for ${record.source.producerState}`,
				},
			];
		}
		const target = ast.actors[record.source.targetDeclaration];
		const schema = target?.protocol[record.source.event]?.input;
		const matches =
			(current?.kind === "send" ||
				current?.kind === "sendBatch" ||
				current?.kind === "broadcast" ||
				current?.kind === "call" ||
				current?.kind === "callBatch" ||
				current?.kind === "callAll") &&
			stableStringify(current) === stableStringify(record.source.definition) &&
			current.kind === record.source.kind &&
			current.to === record.source.targetDeclaration &&
			current.event === record.source.event &&
			stableStringify(schema) === stableStringify(record.source.inputSchema);
		if (matches) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state: record.source.producerState,
				reason: "actor_message_source_changed",
				message: `Actor ${record.source.kind} source, target, event, schema, or routing changed for ${record.source.producerState}`,
			},
		];
	}
	if (record.type === "actor_message" && record.kind === "replied") {
		const actor = projectedActorEndpoint(projection, record.occurrence);
		const contract = actor === undefined ? undefined : ast.actors[actor.declaration]?.protocol[record.message]?.reply;
		const schema =
			contract?.kind === "single"
				? contract.schema
				: contract?.kind === "named" && record.replyEvent !== undefined
					? contract.schemas[record.replyEvent]
					: undefined;
		if (stableStringify(schema) === stableStringify(record.schema)) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state: record.occurrence,
				reason: "actor_reply_contract_changed",
				message: `Actor reply contract for ${record.occurrence}/${record.message} changed`,
			},
		];
	}
	if (record.type !== "state_action") {
		return [];
	}
	// Resolved state-action input is informational provenance. Replay identity remains the
	// pre-existing explicit action-definition / guard checks, so old records may omit input.
	const state = record.actionUid.state;
	if (!projection.activeLeaves.includes(state) && record.kind !== "validated") {
		return [];
	}
	const node = actorContextForState(ast, state)?.node ?? nodeAt(ast, state);
	if (node?.kind !== "state") {
		return [];
	}
	if (record.kind === "invoke") {
		if (!isRecord(record.definition)) {
			return [];
		}
		if (stableStringify(record.definition) === stableStringify(node.action)) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state,
				reason: "action_definition_changed",
				message: `Action definition for state ${state} changed since invoke seqId ${record.seqId}`,
				invokeSeqId: record.seqId,
			},
		];
	}
	if (record.kind === "validated") {
		const pending = projection.pendingActions.find((entry) => sameActionUid(entry.actionUid, record.actionUid));
		const currentGuard = node.action.kind === "agent" ? node.action.validation?.guard : undefined;
		const invokedGuard = pending?.definition.kind === "agent" ? pending.definition.validation?.guard : undefined;
		if (currentGuard === undefined) {
			const issues: ReplayStaleRecord[] = [
				{
					index,
					seqId: record.seqId,
					record,
					state,
					reason: "guard_removed",
					message: `Validator removed from state ${state}; replay uses the recorded ${record.outcome === true ? "positive" : "rejected"} verdict, not the removed validator`,
					...(pending === undefined ? {} : { invokeSeqId: pending.invokeSeqId }),
				},
			];
			// Removing the current guard must not hide a different historical guard change.
			if (invokedGuard !== undefined && stableStringify(invokedGuard) !== stableStringify(record.guard)) {
				issues.push({
					index,
					seqId: record.seqId,
					record,
					state,
					reason: "guard_changed",
					...(pending === undefined ? {} : { invokeSeqId: pending.invokeSeqId }),
					message: `Recorded guard for state ${state} differs from its invocation validation policy`,
				});
			}
			return issues;
		}
		if (stableStringify(record.guard) === stableStringify(currentGuard)) {
			return [];
		}
		return [
			{
				index,
				seqId: record.seqId,
				record,
				state,
				reason: "guard_changed",
				message: `Guard for state ${state} changed since validation seqId ${record.seqId}`,
				...(pending === undefined ? {} : { invokeSeqId: pending.invokeSeqId }),
			},
		];
	}
	return [];
}

function brokenRecordFor(
	projection: BranchProjection,
	log: readonly DurableLogRecord[],
	index: number,
	record: DurableLogRecord,
	error: unknown,
): ReplayBrokenRecord {
	const base = {
		index,
		seqId: record.seqId,
		record,
		error: error instanceof Error ? error.message : String(error),
	};
	if (record.type !== "state_action") {
		if (record.type === "user_interaction" || record.type === "gate" || record.type === "emit") {
			const actionUid = record.actionUid;
			if (actionUid !== undefined) {
				const pending = projection.pendingActions.find((entry) => sameActionUid(entry.actionUid, actionUid));
				return {
					...base,
					state: actionUid.state,
					...(pending === undefined ? {} : { invokeSeqId: pending.invokeSeqId }),
				};
			}
			return base;
		}
		if (record.type === "spawned") {
			return { ...base, state: record.path };
		}
		if (record.type === "state_timer") {
			return { ...base, state: record.state };
		}
		if (record.type === "actor_created") {
			return { ...base, state: record.occurrence };
		}
		if (record.type === "actor_messages_enqueued" || record.type === "actor_message" || record.type === "actor_scope") {
			return { ...base, state: record.occurrence };
		}
		if (record.type === "actor_broadcast_empty") {
			return { ...base, state: record.producerState };
		}
		if (record.type === "actor_call_resolved" || record.type === "actor_batch_call_resolved") {
			return { ...base, state: record.callerState };
		}
		if (record.type === "failure_intent") {
			return { ...base, state: record.origin };
		}
		return base;
	}
	const pending = projection.pendingActions.find((entry) => sameActionUid(entry.actionUid, record.actionUid));
	const invokeSeqId =
		pending?.invokeSeqId ?? (record.kind === "invoke" ? record.seqId : lastInvokeSeqId(log, index, record.actionUid));
	return {
		...base,
		state: record.actionUid.state,
		...(invokeSeqId === undefined ? {} : { invokeSeqId }),
	};
}

function lastInvokeSeqId(
	log: readonly DurableLogRecord[],
	beforeIndex: number,
	actionUid: ActionUID,
): number | undefined {
	for (let index = beforeIndex - 1; index >= 0; index--) {
		const record = log[index];
		if (
			record?.type === "state_action" &&
			record.kind === "invoke" &&
			actionUidKey(record.actionUid) === actionUidKey(actionUid)
		) {
			return record.seqId;
		}
	}
	return undefined;
}

function sameActionUid(left: ActionUID, right: ActionUID): boolean {
	return left.chart === right.chart && left.state === right.state && left.action === right.action;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

// artifactOf() payload leaves are facts read once from the artifact store: replay takes their
// values from the record, while the leaf positions and the pins they name must still match the
// current chart and the accepted snapshots in this ancestry.
function expectedGateOpened(
	ast: ChartAst,
	projection: BranchProjection,
	pending: BranchProjection["pendingActions"][number],
	record: GateOpenedLog,
): Extract<DurableRecordDraft, { type: "gate"; kind: "opened" }> | undefined {
	const recordedValues: Record<string, JsonValue> = {};
	for (const pointer of Object.keys(record.payloadArtifacts ?? {})) {
		const value = jsonValueAtPointer(record.payload, pointer);
		if (value !== undefined) {
			recordedValues[pointer] = value;
		}
	}
	try {
		return gateOpenedDraft({ ast, projection }, pending, recordedValues);
	} catch {
		// The current chart no longer renders this gate (for example its artifact source changed).
		return undefined;
	}
}

function jsonValueAtPointer(value: JsonValue, pointer: string): JsonValue | undefined {
	if (pointer === "") {
		return value;
	}
	let current: JsonValue | undefined = value;
	for (const token of pointer.slice(1).split("/")) {
		const key = token.replaceAll("~1", "/").replaceAll("~0", "~");
		if (Array.isArray(current)) {
			current = current[Number(key)];
		} else if (current !== null && typeof current === "object" && Object.hasOwn(current, key)) {
			current = (current as { readonly [key: string]: JsonValue })[key];
		} else {
			return undefined;
		}
	}
	return current;
}

function openedComparable(record: Extract<DurableLogRecord | DurableRecordDraft, { kind: "opened" }>) {
	const { input: _input, ...withoutInput } = record;
	if (!("seqId" in withoutInput)) {
		return withoutInput;
	}
	const { seqId: _seqId, parentId: _parentId, branchId: _branchId, timestamp: _timestamp, ...draft } = withoutInput;
	return draft;
}

export function stableStringify(value: unknown): string {
	return JSON.stringify(stableValue(value));
}

function stableValue(value: unknown): unknown {
	if (Array.isArray(value)) {
		return value.map(stableValue);
	}
	if (typeof value !== "object" || value === null) {
		return value;
	}
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, entry]) => entry !== undefined)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(([key, entry]) => [key, stableValue(entry)]),
	);
}
