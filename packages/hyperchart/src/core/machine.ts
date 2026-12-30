import { ArtifactVersionSchema } from "./artifact_version.js";
import type { ArtifactVersionAst, ArtifactVersionCst } from "./types.js";
import { artifactBindingOf, resolveTemplate, type ArtifactBinding } from "./projection.js";
import { randomUUID } from "../utils/random_uuid.js";
import { extractErrorCode } from "../utils/errors.js";
import assert from "./assert.js";
import type {
	ChartEvent,
	ActionStateAst,
	ActionUID,
	ActorEndpointDeclarationAst,
	ActorWorkflowStateAst,
	AgentActionAst,
	AgentTextValueAst,
	ResolvedAgentActionAst,
	ChartAst,
	CompletionDeclarationAst,
	GuardOutcome,
	ArtifactAst,
	ArtifactOfAst,
	ArtifactOfCst,
	JoinArtifactOfAst,
	JoinArtifactOfCst,
	JoinResultOfAst,
	JoinResultOfCst,
	GuardRefAst,
	InputRef,
	JsonValue,
	MapStateAst,
	GateActionAst,
	NotifyActionAst,
	WaitForActionAst,
	RecoveryPolicyAst,
	OnReenterAst,
	SchemaAst,
	ScriptActionAst,
	ImportedActionAst,
	StatePath,
	TemplateAst,
	Templatable,
	UserActionAst,
	ValueAst,
	GatePayloadAst,
} from "./types.js";
import { gatePayloadArtifactLeaves, isArtifactOfAst, isInputRef, jsonPointerSegment } from "./types.js";
import type {
	ActorMessageEnvelope,
	ActorMessageSource,
	AgentFailureKind,
	AgentRecoveryMode,
	AgentRecoveryScope,
	ArtifactPin,
	DurableLogRecord,
	DurableRecordDraft,
	GatePayloadArtifactProvenance,
	UserInteractionOpenedLog,
} from "./durable_events.js";
import {
	actorContextForState,
	actorDefinitionForEndpoint,
	actorGenerationPath,
	actorOccurrencePath,
	actorStatePath,
} from "./actors.js";
import { actionUidKey } from "./action_uid.js";
import { batchInvocationAppends } from "./invocation_batch.js";
import { declaredArtifactsForState } from "./normalize.js";
import {
	type ActiveCompoundTimer,
	actorEndpointCountForOwner,
	allowedEventsForAction,
	type BranchProjection,
	enclosingMapOnReenter,
	hasTransition,
	isFinalState,
	isReentryInScope,
	type PendingAction,
	type ProjectedActorEndpointOccurrence,
	type ProjectedActorOccurrence,
	type ProjectedActorPoolOccurrence,
	type ProjectedActorPoolWorker,
	projectedActorCurrentMessage,
	projectedActorEndpoint,
	projectedActorEndpoints,
	projectedActorMessage,
	projectBranch,
	resolveRef,
} from "./projection.js";
import {
	canonicalMapKeys,
	instancePathFor,
	lastSegmentKey,
	matchesDeclaredUid,
	nodeAt,
	parentPath,
	stripLastKey,
	templatePath,
	underScope,
} from "./paths.js";

export type MachineState = {
	ast: ChartAst;
	projection: BranchProjection;
	// Ids of effects already dispatched in this machine lifetime. Guards against dispatching the
	// same invoke/run/validation/feedback twice; starts empty on restart, so unfinished work
	// re-runs.
	dispatched: Set<EffectId>;
	// Artifact content answered for a map_over_artifact effect, held until its spawned fact is projected.
	// A machine-lifetime view: a restart before that fact reads the snapshot again.
	mapOverValues: Map<EffectId, JsonValue>;
	// Invoke seqIds committed during this machine lifetime (never populated for actions restored
	// from a prior lifetime on restart or rewind). Used to clear unpinned declared outputs once
	// before a brand-new invocation runs.
	freshInvokeSeqIds: Set<number>;
	// Accepted pool facts can be in flight while unrelated runtime events continue. These
	// reservations are a machine-lifetime scheduling view only: projection remains the durable
	// owner of mailbox and worker state once the matching append is acknowledged.
	poolAdmissionReservations: Map<StatePath, ActorPoolAdmissionReservation[]>;
};

export type EffectId = string;

export type ResumeRequest = Readonly<{
	message: string;
	session?: string;
}>;

export type AgentFailure = Readonly<{
	kind: AgentFailureKind;
	retryable: boolean;
	message: string;
	code?: string;
}>;

export type AgentOutcome =
	| Readonly<{ kind: "completed"; event: ChartEvent }>
	| Readonly<{ kind: "failed"; failure: AgentFailure }>;

export type AgentRecoveryRequest = Readonly<{
	mode: AgentRecoveryMode;
	scope: AgentRecoveryScope;
	nudgeAttempt: number;
	restartAttempt: number;
	failure: Readonly<{ kind: AgentFailureKind; message: string; code?: string }>;
}>;

// A file parameter with its path rendered and — when the producer declared one — the shape of
// its content; the runtime uses the shape both to instruct the agent and to verify the file.
// `snapshot` and `rollback` come from ArtifactBinding. The list carrying the file decides how a
// snapshot is delivered: a read receives the saved object's path, an action artifact gets the
// saved bytes materialized at its authored working path before the action starts.
export type RenderedArtifact = ArtifactBinding &
	Readonly<{
		// Present on the producing side: the artifact's declared name.
		name?: string;
		/** Producer state for artifact-backed reads; absent for raw paths and produced outputs. */
		sourceState?: string;
		/** One producer artifact or one expanded member of a map fan-in. */
		readKind?: "artifact" | "join";
		shape?: SchemaAst;
		// Present on artifactOf reads with a selector: the runtime hands the agent only this field of the
		// file's content (validated against `shape`, which describes the WHOLE file).
		select?: string;
	}>;

/** A joinArtifactOf env parameter is a list of file inputs, one per map instance. */
export type RenderedEnvValue = string | RenderedArtifact | readonly RenderedArtifact[];

export function isJoinedArtifacts(value: RenderedEnvValue): value is readonly RenderedArtifact[] {
	return Array.isArray(value);
}

// A spawn-ready subagent call: the definition name and frontmatter overrides live in `action`;
// task/output/reads are the templated parameters rendered into final text by the machine.
export type AgentEffect = Readonly<{
	kind: "agent";
	id: EffectId;
	actionUid: ActionUID;
	action: ResolvedAgentActionAst;
	task?: string;
	// The artifact channel: named deliverable files to produce (with shapes), files to read first.
	artifacts?: readonly RenderedArtifact[];
	reads?: readonly RenderedArtifact[];
	// The reply (stdout) channel — the step's RESULT: which completion event types the machine
	// will accept (own transitions plus bubbling ancestors), and what shape the event's payload
	// must have — it becomes results[state] once accepted. The runtime tells the agent both
	// upfront and validates the actual reply at the boundary.
	events: readonly string[];
	reply?: SchemaAst;
	resume?: ResumeRequest;
	/** Durable retry instruction; absent on the original invocation. */
	recovery?: AgentRecoveryRequest;
	/** Opaque identity durably assigned to this action invocation. */
	sessionId: string;
}>;

export type UserEffect = Readonly<{
	kind: "user";
	id: EffectId;
	/** Durable record that caused this user phase; public gate identity is (runId, branchId, seqId). */
	seqId: number;
	actionUid: ActionUID;
	action: UserActionAst;
	prompt: string;
	events: readonly string[];
	reply?: SchemaAst;
}>;

/** Render-only gate invocation metadata; pending gates never dispatch this to a runtime executor. */
export type GateEffect = Readonly<{
	kind: "gate";
	id: EffectId;
	seqId: number;
	actionUid: ActionUID;
	action: GateActionAst;
	event: string;
	/** The opened payload; absent while artifactOf() leaves have not been read yet. */
	payload?: JsonValue;
	events: readonly string[];
	reply?: SchemaAst;
}>;

/** An artifactOf() whose content becomes chart data, bound to the accepted snapshot it is read from. */
export type ArtifactContentRead = Omit<RenderedArtifact, "snapshot"> &
	Readonly<{
		snapshot: ArtifactPin;
		name: string;
		sourceState: StatePath;
		shape: SchemaAst;
	}>;

/** One artifactOf() leaf of a gate payload. */
export type GatePayloadArtifactRead = ArtifactContentRead &
	Readonly<{
		/** RFC 6901 pointer of the leaf inside the payload. */
		pointer: string;
	}>;

// Before a gate whose payload has artifactOf() leaves can open, the runtime reads each pinned
// snapshot, validates it against the declared shape, applies `select`, and answers with a
// `gate_payload` event. The machine then appends gate/opened with the content substituted.
export type GatePayloadEffect = Readonly<{
	kind: "gate_payload";
	id: EffectId;
	actionUid: ActionUID;
	artifacts: readonly GatePayloadArtifactRead[];
}>;

// Before a map over artifactOf() can spawn, the runtime reads the pinned snapshot, validates it
// against the declared shape, applies `select`, and answers with a `map_over_artifact` event. The machine
// then appends the spawned fact with the content. The id names the pin, so a moved pin is a new
// effect and an answer for the old one is ignored.
export type MapOverArtifactEffect = Readonly<{
	kind: "map_over_artifact";
	id: EffectId;
	/** Concrete path of the map waiting to spawn. */
	map: StatePath;
	artifact: ArtifactContentRead;
}>;

// A command to execute: same completion contract as an agent (events + reply for the parsed
// stdout), same artifact channels; parameters arrive as rendered env vars.
export type ScriptEffect = Readonly<{
	kind: "script";
	id: EffectId;
	actionUid: ActionUID;
	action: ScriptActionAst;
	command: string;
	args: readonly string[];
	// Strings are final template values. File descriptors and joined file lists are
	// resolved by runtime before dispatch; select additionally reads/validates JSON.
	env?: Readonly<Record<string, RenderedEnvValue>>;
	/** Pinned env artifacts restored before invocation; kept separate from path-valued env. */
	reads?: readonly RenderedArtifact[];
	artifacts?: readonly RenderedArtifact[];
	events: readonly string[];
	reply?: SchemaAst;
}>;

// A trusted in-process imported function invocation. The runtime resolves `env` values into the
// function's `params` argument and supplies paths/cancellation separately in its context.
export type ImportedActionEffect = Readonly<{
	kind: "tsImport";
	id: EffectId;
	actionUid: ActionUID;
	action: ImportedActionAst;
	module: string;
	export: string;
	env?: Readonly<Record<string, RenderedEnvValue>>;
	/** Pinned env artifacts restored before invocation; kept separate from path-valued env. */
	reads?: readonly RenderedArtifact[];
	artifacts?: readonly RenderedArtifact[];
	events: readonly string[];
	reply?: SchemaAst;
	input?: Readonly<Record<string, JsonValue>>;
}>;

export type CompletionNotifyEffect = Readonly<{
	kind: "completion_notify";
	id: EffectId;
	actionUid: ActionUID;
	visitId: number;
	action: NotifyActionAst;
	declaration: CompletionDeclarationAst;
	payload: JsonValue;
	schema: SchemaAst;
}>;

/** Render-only description of a root wait; the machine dispatches no executor effect for it. */
export type WaitForEffect = Readonly<{
	kind: "waitFor";
	id: EffectId;
	actionUid: ActionUID;
	visitId: number;
	action: WaitForActionAst;
	declaration: CompletionDeclarationAst;
}>;

export type ActionEffect =
	| AgentEffect
	| UserEffect
	| GateEffect
	| ScriptEffect
	| ImportedActionEffect
	| CompletionNotifyEffect
	| WaitForEffect;

export type DurableRecordsEffect = Readonly<{
	kind: "durable_records";
	id: EffectId;
	/**
	 * One effect is one atomic append unit: the runtime must commit every record
	 * together or commit none. Records are unstamped; the selected branch writer
	 * assigns every durable coordinate.
	 */
	records: readonly DurableRecordDraft[];
}>;

export type ActorCreateEffect = Readonly<{
	kind: "actor_create";
	id: EffectId;
	declaration: ActorEndpointDeclarationAst;
	occurrence: StatePath;
	/** Map member key when declaration.kind === "actorMap". */
	key?: string;
	generation: number;
	owner?: StatePath;
	input: unknown;
}>;

export type ActorEnqueueDelivery = Readonly<{
	occurrence: StatePath;
	generation: number;
	messages: readonly ActorMessageEnvelope[];
	memberKey?: string;
}>;

export type ActorEnqueueEffect = Readonly<{
	kind: "actor_enqueue";
	id: EffectId;
	schema: SchemaAst;
	/** Distinct message inputs to validate against `schema` before committing deliveries. */
	inputs: readonly unknown[];
	producerVisit: number;
	source: ActorMessageSource;
	/** Target deliveries in deterministic order (1 for send/call/batch, 0..N for broadcast/callAll). */
	deliveries: readonly ActorEnqueueDelivery[];
}>;

export type ActorReplyEffect = Readonly<{
	kind: "actor_reply";
	id: EffectId;
	occurrence: StatePath;
	messageId: string;
	message: string;
	callerState?: StatePath;
	callId?: string;
	replyEvent?: string;
	output?: unknown;
	schema?: SchemaAst;
	workerIndex?: number;
}>;

export type ActorEffect = ActorCreateEffect | ActorEnqueueEffect | ActorReplyEffect;

// Asks the runtime to run the state's validator against an action's completion. The runtime
// answers with a `validated` event; the completion is not processed until then.
export type ValidateEffect = Readonly<{
	kind: "validate";
	/** Provisional artifact ownership; a fork must obtain a local completion first. */
	completionBranchId?: string;
	/** Identity of the originating action, not this validation phase. */
	invocationId: string;
	id: EffectId;
	actionUid: ActionUID;
	guard: GuardRefAst;
	event: ChartEvent;
	// Rendered exactly like a script action's options. Values are resolved only while this
	// completion is pending; they are never durable facts or action results.
	reads?: readonly RenderedArtifact[];
	env?: Readonly<Record<string, RenderedEnvValue>>;
	artifacts?: readonly RenderedArtifact[];
	reply?: SchemaAst;
}>;

// A deadline racing a running action or active compound: fires at `firesAt` (absolute — the
// anchoring fact's timestamp plus after.delayMs, so a restarted machine waits only the remaining
// time). An action is anchored on its invoke; a compound on the first work-starting fact inside
// it. The runtime answers with a `timer` event; whether the firing still matters is the machine's
// call.
export type TimerEffect =
	| Readonly<{
			kind: "timer";
			id: EffectId;
			actionUid: ActionUID;
			firesAt: number;
	  }>
	| Readonly<{
			kind: "timer";
			id: EffectId;
			state: StatePath;
			firesAt: number;
	  }>;

// The action lost to its deadline: the runtime must stop the agent. Purely a kill signal — the
// chart has already moved on via the timer_fired fact.
/**
 * Deliver an open user() gate to host sessions, and stop once a host confirmed it or the
 * gate closed. Desired while the gate is open with no `presented` fact, so a restarted
 * machine delivers an unconfirmed gate again. Machine gate() actions never produce it.
 */
export type UserGateEffect =
	| Readonly<{ kind: "user_gate"; op: "deliver"; id: EffectId; opened: UserInteractionOpenedLog }>
	| Readonly<{ kind: "user_gate"; op: "settle"; id: EffectId; gateSeqId: number }>;

export type CancelEffect = Readonly<{
	kind: "cancel";
	id: EffectId;
	actionUid: ActionUID;
	/** Rollback working files to restore once the action has stopped; see RestoreEffect. */
	restore?: readonly RenderedArtifact[];
}>;

// Unpinned declared outputs of a newly created invoke are cleared before the action starts,
// so stale files left on disk by an abandoned attempt (e.g. after rewind / retryFrom) cannot
// pass artifact validation as if the new invocation wrote them.
export type ClearOutputsEffect = Readonly<{
	kind: "clear_outputs";
	id: EffectId;
	actionUid: ActionUID;
	artifacts: readonly RenderedArtifact[];
}>;

// Borrowed working files are mounted from their selected snapshot (or empty) before the
// invocation's first action effect, once per agent session, and the action's rollback paths are
// returned to their `rollback.to` revision (or removed) when its outcome is accepted. The runtime performs
// both in effect order, before any later effect of the same batch.
export type BorrowEffect = Readonly<{
	kind: "borrow";
	id: EffectId;
	actionUid: ActionUID;
	artifacts: readonly RenderedArtifact[];
}>;

export type RestoreEffect = Readonly<{
	kind: "restore";
	id: EffectId;
	actionUid: ActionUID;
	artifacts: readonly RenderedArtifact[];
}>;

export type Effect =
	| ActionEffect
	| GatePayloadEffect
	| MapOverArtifactEffect
	| DurableRecordsEffect
	| ActorEffect
	| ValidateEffect
	| TimerEffect
	| CancelEffect
	| UserGateEffect
	| ClearOutputsEffect
	| BorrowEffect
	| RestoreEffect;

// A record the machine wants to append, before global numbering and branch provenance. Building
// an append is pure; only the serialized storage writer may stamp durable coordinates.
export type RecordAppend = Readonly<{
	kind: "append";
	id: EffectId;
	records: readonly DurableRecordDraft[];
}>;

export type ActionFailureMetadata = Readonly<{
	kind: "validation" | "protocol" | "runtime";
	code?: string;
}>;

export type AgentMachineEvent = Readonly<{
	kind: "agent";
	effectId: EffectId;
	outcome:
		| Readonly<{
				kind: "completed";
				event: ChartEvent;
				/** Revisions of declared deliverables snapshotted at admission. */
				artifacts?: Readonly<Record<string, ArtifactPin>>;
				failure?: ActionFailureMetadata;
		  }>
		| Readonly<{ kind: "failed"; failure: AgentFailure }>;
}>;

// A script's completion: same shape and handling as an agent's — the runtime maps the process
// outcome (exit code, parsed stdout) into a chart event.
export type ScriptMachineEvent = Readonly<{
	kind: "script";
	effectId: EffectId;
	event: ChartEvent;
	artifacts?: Readonly<Record<string, ArtifactPin>>;
	failure?: ActionFailureMetadata;
}>;

export type ImportedActionMachineEvent = Readonly<{
	kind: "tsImport";
	effectId: EffectId;
	event: ChartEvent;
	artifacts?: Readonly<Record<string, ArtifactPin>>;
	failure?: ActionFailureMetadata;
}>;

export type DurableRecordsAddedMachineEvent = Readonly<{
	kind: "durable_records_added";
	effectId: EffectId;
	records: readonly DurableLogRecord[];
}>;

// The runtime's answer to a validate effect.
export type ValidatedMachineEvent = Readonly<{
	kind: "validated";
	effectId: EffectId;
	outcome: GuardOutcome;
}>;

// The runtime's answer to a timer effect: the deadline passed.
export type TimerMachineEvent = Readonly<{
	kind: "timer";
	effectId: EffectId;
}>;

export type CompletionEffectMachineEvent = Readonly<{
	kind: "completion_effect";
	effectId: EffectId;
	operation: "notify";
	ok: boolean;
	error?: string;
}>;

export type ActorEffectMachineEvent = Readonly<{
	kind: "actor_effect";
	effectId: EffectId;
	operation: "create" | "enqueue" | "reply";
	ok: boolean;
	error?: string;
}>;

export type ArtifactContentFailure = Readonly<{
	kind: "failed";
	error: string;
	failureKind?: "validation" | "protocol" | "runtime";
	code?: string;
}>;

// The runtime's answer to a gate_payload effect: per leaf pointer, the pin it read and the value.
export type GatePayloadMachineEvent = Readonly<{
	kind: "gate_payload";
	effectId: EffectId;
	outcome:
		| Readonly<{ kind: "resolved"; values: Readonly<Record<string, Readonly<{ hash: string; value: JsonValue }>>> }>
		| ArtifactContentFailure;
}>;

// The runtime's answer to a map_over_artifact effect: the (selected) content of the pin the effect names.
export type MapOverArtifactMachineEvent = Readonly<{
	kind: "map_over_artifact";
	effectId: EffectId;
	outcome: Readonly<{ kind: "resolved"; value: JsonValue }> | ArtifactContentFailure;
}>;

/** No host confirmed a user() gate delivery before the controller's deadline. */
export type UserGateMachineEvent = Readonly<{
	kind: "user_gate";
	effectId: EffectId;
	error: string;
}>;

export type MachineStartEvent = Readonly<{
	kind: "start";
}>;

export type MachineEvent =
	| MachineStartEvent
	| AgentMachineEvent
	| ScriptMachineEvent
	| ImportedActionMachineEvent
	| DurableRecordsAddedMachineEvent
	| ValidatedMachineEvent
	| TimerMachineEvent
	| ActorEffectMachineEvent
	| CompletionEffectMachineEvent
	| GatePayloadMachineEvent
	| MapOverArtifactMachineEvent
	| UserGateMachineEvent;

export type MachineOutput = MachineOutputEffect | MachineOutputFinal | MachineOutputError;

export type MachineOutputError = Readonly<{
	kind: "error";
	state: MachineState;
	error: string;
}>;

export type MachineOutputFinal = Readonly<{
	kind: "final";
	state: MachineState;
	// Parting effects the runtime must still execute — e.g. cancels for agents abandoned by the
	// transition that finished the chart.
	effects: Effect[];
	result: unknown;
}>;

export type MachineOutputEffect = Readonly<{
	kind: "effect";
	state: MachineState;
	effects: Effect[];
}>;

export function createMachineOutput(state: MachineState, responses: readonly (Effect | RecordAppend)[]): MachineOutput {
	const executionError = pendingValidationExecutionError(state.ast, state.projection);
	if (executionError !== undefined) {
		return { kind: "error", state, error: executionError };
	}
	if (state.projection.failure !== undefined) {
		// Failure terminalizes immediately. Runtime cancellation is best-effort, just like
		// timeout/scope-exit cancellation; it is not part of the durable log contract.
		return {
			kind: "final",
			state,
			effects: [
				...responses.map((entry) => (entry.kind === "append" ? prepareAppend(state, entry) : entry)),
				...state.projection.pendingActions.map((pending) => cancelEffect(pending, pendingEffectId(pending))),
				...settleDispatchedUserGates(state),
			],
			result: undefined,
		};
	}
	if (isFinalState(state.projection, state.ast) && actorsTerminalForRun(state)) {
		return {
			kind: "final",
			state,
			effects: [
				...responses.map((entry) => (entry.kind === "append" ? prepareAppend(state, entry) : entry)),
				...settleDispatchedUserGates(state),
			],
			result: state.projection.results[state.projection.activeLeaves[0] ?? ""],
		};
	}

	// What the runtime should be doing right now, derived entirely from the projection: an invoke
	// record for every active action-leaf with nothing pending yet, plus the effects of each
	// pending action — run it (with a deadline timer, if the state has one), validate its
	// completion, or deliver the rejection.
	const completionFailures = dueCompletionLifecycleFailures(state);
	const desired: (Effect | RecordAppend)[] =
		completionFailures.length > 0
			? completionFailures
			: [
					...dueCompletionNotifications(state),
					...dueCompletionConsumptions(state),
					...dueSpawns(state),
					...dueActorCreates(state),
					...dueActorAdmissionFailures(state),
					...dueActorEnqueues(state),
					...dueActorAccepts(state),
					...dueInvokes(state).map((actionUid) => invokeAppend(state, actionUid)),
					...dueUserInteractionOpens(state),
					...dueActorReplies(state),
					...dueActorBatchResolutions(state),
					...dueActorScopeFacts(state),
					...dueCompoundTimers(state),
					...dueUserGateDeliveries(state),
					...state.projection.pendingActions.flatMap((pending) => pendingEffects(state, pending)),
				];

	// Each desired entry is dispatched once per machine lifetime; markers of entries no longer
	// desired are dropped, so re-entering the same state later dispatches again. A user gate
	// delivery that stops being desired (confirmed or closed) is settled explicitly.
	const desiredIds = new Set(desired.map((entry) => entry.id));
	const settled: UserGateEffect[] = [];
	for (const id of state.dispatched) {
		if (!desiredIds.has(id)) {
			state.dispatched.delete(id);
			const gateSeqId = userGateDeliveryGateSeqId(id);
			if (gateSeqId !== undefined) {
				settled.push({ kind: "user_gate", op: "settle", id: userGateSettleEffectId(gateSeqId), gateSeqId });
			}
		}
	}
	const fresh = desired.filter((entry) => !state.dispatched.has(entry.id));
	for (const entry of fresh) {
		state.dispatched.add(entry.id);
	}
	// Fresh invoke markers apply only to the immediate dispatch after invoke commit; an already
	// running action must never receive a delayed clear_outputs on a later tick.
	state.freshInvokeSeqIds.clear();

	// Keep per-invocation dispatch reservations, but acknowledge bounded groups of simultaneous
	// starts together. No executor runs before its invocation group is durably acknowledged.
	// Responses (including completion/emit units) retain their original commit boundaries.
	// Appends remain unstamped until the selected branch writer commits them.
	const effects = [...responses, ...settled, ...batchInvocationAppends(fresh)].map((entry) =>
		entry.kind === "append" ? prepareAppend(state, entry) : entry,
	);

	return { kind: "effect", state, effects };
}

const USER_GATE_DELIVERY_PREFIX = "user_gate:deliver:";

function userGateDeliveryEffectId(gateSeqId: number): EffectId {
	return `${USER_GATE_DELIVERY_PREFIX}${gateSeqId}`;
}

function userGateSettleEffectId(gateSeqId: number): EffectId {
	return `user_gate:settle:${gateSeqId}`;
}

function userGateDeliveryGateSeqId(effectId: EffectId): number | undefined {
	if (!effectId.startsWith(USER_GATE_DELIVERY_PREFIX)) {
		return undefined;
	}
	const gateSeqId = Number(effectId.slice(USER_GATE_DELIVERY_PREFIX.length));
	return Number.isSafeInteger(gateSeqId) ? gateSeqId : undefined;
}

/** Every open user() gate without a presented fact wants delivery; machine gate() actions never do. */
function dueUserGateDeliveries(state: MachineState): UserGateEffect[] {
	const effects: UserGateEffect[] = [];
	for (const entry of Object.values(state.projection.openUserInteractions)) {
		if (entry.opened.type !== "user_interaction" || (entry.presented ?? []).length > 0) {
			continue;
		}
		effects.push({
			kind: "user_gate",
			op: "deliver",
			id: userGateDeliveryEffectId(entry.opened.seqId),
			opened: entry.opened,
		});
	}
	return effects;
}

/** On a terminal output every in-flight delivery stops; the markers are dropped with the machine. */
function settleDispatchedUserGates(state: MachineState): UserGateEffect[] {
	const effects: UserGateEffect[] = [];
	for (const id of state.dispatched) {
		const gateSeqId = userGateDeliveryGateSeqId(id);
		if (gateSeqId !== undefined) {
			state.dispatched.delete(id);
			effects.push({ kind: "user_gate", op: "settle", id: userGateSettleEffectId(gateSeqId), gateSeqId });
		}
	}
	return effects;
}

function prepareAppend(state: MachineState, append: RecordAppend): DurableRecordsEffect {
	for (const record of append.records) {
		if (record.type !== "actor_message" || record.kind !== "accepted" || record.workerIndex === undefined) {
			continue;
		}
		const reservations = state.poolAdmissionReservations.get(record.occurrence) ?? [];
		reservations.push({
			effectId: append.id,
			messageId: record.messageId,
			workerIndex: record.workerIndex,
			receiveState: record.receiveState,
		});
		state.poolAdmissionReservations.set(record.occurrence, reservations);
	}
	return { kind: "durable_records", id: append.id, records: append.records };
}

// Every pending action's effect answers the log record that started its phase: invoke → run the
// action, complete → validate it, validated(false) → deliver the rejection. The record's seqId
// makes the id unique per phase, so each phase dispatches exactly once.
function pendingEffectId(pending: PendingAction): EffectId {
	return actionEffectId(pending.actionUid, pending.visitId, pending.seqId);
}

function actionEffectId(actionUid: ActionUID, visitId: number, seqId: number): EffectId {
	return `${actionUidKey(actionUid)}:${visitId}:${seqId}`;
}

function dueUserInteractionOpens(state: MachineState): (RecordAppend | GatePayloadEffect)[] {
	return state.projection.pendingActions.flatMap((pending): (RecordAppend | GatePayloadEffect)[] => {
		if (pending.phase === "validating" || pending.gateSeqId !== undefined) {
			return [];
		}
		const payloadRead = gatePayloadEffect(state, pending);
		if (payloadRead !== undefined) {
			return [payloadRead];
		}
		const draft = openedGateDraft(state, pending);
		if (draft === undefined) {
			return [];
		}
		return [{ kind: "append", id: gateOpenEffectId(pending), records: [draft] }];
	});
}

function openedGateDraft(
	state: Pick<MachineState, "ast" | "projection">,
	pending: PendingAction,
): Extract<DurableRecordDraft, { kind: "opened" }> | undefined {
	return userInteractionOpenedDraft(state, pending) ?? gateOpenedDraft(state, pending);
}

/** Exact durable rendering shared by fresh execution and replay provenance checks. */
export function userInteractionOpenedDraft(
	state: Pick<MachineState, "ast" | "projection">,
	pending: PendingAction,
): Extract<DurableRecordDraft, { type: "user_interaction"; kind: "opened" }> | undefined {
	if (pending.phase === "validating") {
		return undefined;
	}
	const node = actionStateAtMachine(state.ast, pending.actionUid.state);
	if (node?.action.kind !== "user") {
		return undefined;
	}
	return {
		type: "user_interaction",
		kind: "opened",
		actionUid: pending.actionUid,
		phaseSeqId: pending.seqId,
		...resolvedStateInput(state, pending.actionUid),
		prompt: renderTemplate(state as MachineState, node.action.prompt, pending.actionUid.state),
		options: node.action.options,
		events: allowedEventsForAction(state.ast, pending.actionUid.state).filter((event) => event !== "FAILED"),
		...(node.action.reply === undefined ? {} : { reply: node.action.reply }),
	};
}

function gateOpenEffectId(pending: PendingAction): EffectId {
	return `gate:open:${pendingEffectId(pending)}`;
}

function gatePayloadEffectId(pending: PendingAction): EffectId {
	return `gate:payload:${pendingEffectId(pending)}`;
}

function gatePayloadEffect(
	state: Pick<MachineState, "ast" | "projection">,
	pending: PendingAction,
): GatePayloadEffect | undefined {
	const node = actionStateAtMachine(state.ast, pending.actionUid.state);
	if (node?.action.kind !== "gate") {
		return undefined;
	}
	const artifacts = gatePayloadArtifactReads(state, node.action.payload, pending.actionUid.state);
	if (artifacts.length === 0) {
		return undefined;
	}
	return { kind: "gate_payload", id: gatePayloadEffectId(pending), actionUid: pending.actionUid, artifacts };
}

/**
 * Bind every artifactOf() leaf of a gate payload to its producer's accepted snapshot. Like other
 * artifactOf reads this looks up the last accepted occurrence pin, never the workspace file; a
 * producer without an accepted pinned completion fails closed.
 */
function gatePayloadArtifactReads(
	state: Pick<MachineState, "ast" | "projection">,
	payload: GatePayloadAst,
	stateId: StatePath,
): GatePayloadArtifactRead[] {
	return gatePayloadArtifactLeaves(payload).map(({ pointer, ref }) => ({
		...artifactContentRead(state, ref, stateId, `Gate payload in state ${stateId}`),
		pointer,
	}));
}

function artifactContentRead(
	state: Pick<MachineState, "ast" | "projection">,
	ref: ArtifactOfAst,
	stateId: StatePath,
	context: string,
): ArtifactContentRead {
	const read = renderRead(state as MachineState, ref, stateId);
	const { snapshot, name, sourceState, shape } = read;
	if (snapshot === undefined || snapshot === "empty" || name === undefined || sourceState === undefined) {
		throw new Error(`${context}: artifactOf('${ref.state}') has no accepted snapshot to read`);
	}
	if (shape === undefined) {
		throw new Error(`${context}: artifact '${name}' of ${sourceState} declares no shape`);
	}
	return { ...read, snapshot, name, sourceState, shape };
}

/**
 * Exact durable rendering for a chart-level host gate. artifactOf() leaves take their content from
 * `artifactValues` (keyed by payload pointer): the runtime's read on first open, or the recorded
 * payload when replay checks an existing gate/opened fact.
 */
export function gateOpenedDraft(
	state: Pick<MachineState, "ast" | "projection">,
	pending: PendingAction,
	artifactValues: Readonly<Record<string, JsonValue>> = {},
): Extract<DurableRecordDraft, { type: "gate"; kind: "opened" }> | undefined {
	if (pending.phase === "validating") {
		return undefined;
	}
	const node = actionStateAtMachine(state.ast, pending.actionUid.state);
	if (node?.action.kind !== "gate") {
		return undefined;
	}
	const stateId = pending.actionUid.state;
	const reads = gatePayloadArtifactReads(state, node.action.payload, stateId);
	return {
		type: "gate",
		kind: "opened",
		actionUid: pending.actionUid,
		phaseSeqId: pending.seqId,
		...resolvedStateInput(state, pending.actionUid),
		event: node.action.event,
		payload: asJsonValue(
			resolveGatePayload(state as MachineState, node.action.payload, stateId, artifactValues, ""),
			`Gate payload in state ${stateId}`,
		),
		...(reads.length === 0
			? {}
			: {
					payloadArtifacts: Object.fromEntries(
						reads.map((read): [string, GatePayloadArtifactProvenance] => [
							read.pointer,
							{
								state: read.sourceState,
								artifact: read.name,
								...(read.select === undefined ? {} : { select: read.select }),
								hash: read.snapshot.hash,
								size: read.snapshot.size,
							},
						]),
					),
				}),
		...(node.action.reply === undefined ? {} : { reply: node.action.reply }),
	};
}

function resolveGatePayload(
	state: MachineState,
	value: GatePayloadAst,
	stateId: StatePath,
	artifactValues: Readonly<Record<string, JsonValue>>,
	pointer: string,
): unknown {
	if (isArtifactOfAst(value)) {
		if (!Object.hasOwn(artifactValues, pointer)) {
			throw new Error(
				`Gate payload in state ${stateId}: artifactOf('${value.state}') at '${pointer}' was not read from its accepted snapshot`,
			);
		}
		return artifactValues[pointer];
	}
	if (value === null || typeof value !== "object" || isInputRef(value)) {
		return resolveValueAst(state, value, stateId);
	}
	const child = (key: string, entry: GatePayloadAst) =>
		resolveGatePayload(state, entry, stateId, artifactValues, `${pointer}/${jsonPointerSegment(key)}`);
	if (Array.isArray(value)) {
		return value.map((entry: GatePayloadAst, index) => child(String(index), entry));
	}
	return Object.fromEntries(Object.entries(value).map(([key, entry]) => [key, child(key, entry)]));
}

// All effects a pending action currently wants: its phase effect, plus — while running under a
// deadline — the timer racing it.
function pendingEffects(state: MachineState, pending: PendingAction): Effect[] {
	const ast = state.ast;
	const node = actionStateAtMachine(ast, pending.actionUid.state);
	// User phases are represented and completed exclusively by journal facts. They never
	// dispatch a live executor effect; validation after a resolved fact remains ordinary.
	const journalAction =
		node?.action.kind === "user" ||
		node?.action.kind === "gate" ||
		node?.action.kind === "waitFor" ||
		node?.action.kind === "notify";
	const effects: Effect[] = [...clearOutputsEffects(state, pending), ...borrowEffects(pending)];
	if (!journalAction || pending.phase === "validating") {
		effects.push(pendingEffect(state, pending));
	}
	if (pending.phase === "running") {
		if (node?.after !== undefined) {
			effects.push({
				kind: "timer",
				id: timerEffectId(pending),
				actionUid: pending.actionUid,
				firesAt: pending.timestamp + node.after.delayMs,
			});
		}
	}
	return effects;
}

function timerEffectId(pending: PendingAction): EffectId {
	return actionEffectId(pending.actionUid, pending.visitId, pending.seqId);
}

function compoundTimerEffectId(timer: ActiveCompoundTimer): EffectId {
	return `state_timer:${timer.state}:${timer.seqId}`;
}

function dueCompoundTimers(state: MachineState): TimerEffect[] {
	const timers: TimerEffect[] = [];
	for (const timer of Object.values(state.projection.compoundTimers)) {
		const node = nodeAt(state.ast, timer.state);
		if (node?.kind !== "compound" || node.after === undefined) {
			continue;
		}
		timers.push({
			kind: "timer",
			id: compoundTimerEffectId(timer),
			state: timer.state,
			firesAt: timer.startedAt + node.after.delayMs,
		});
	}
	return timers;
}

function pendingEffect(state: MachineState, pending: PendingAction): Effect {
	const node = actionStateAtMachine(state.ast, pending.actionUid.state);
	if (node === undefined || !matchesDeclaredUid(pending.actionUid, node.action.uid)) {
		throw new Error(`Pending action does not match the chart in state ${pending.actionUid.state}`);
	}
	const id = pendingEffectId(pending);
	switch (pending.phase) {
		case "running":
			return actionInvocationForAction(
				state,
				pending.actionUid,
				pending.definition,
				id,
				pending.seqId,
				pending.sessionId,
				pending.lastRetry,
			);
		case "validating": {
			const validation = pending.definition.kind === "agent" ? pending.definition.validation : undefined;
			if (validation === undefined) {
				throw new Error(`Cannot validate a completion for state ${pending.actionUid.state} without an agent validator`);
			}
			// Render from the same projection and original invoke context as the action effect. The
			// completion is still pending, so its output has not entered results and cannot perturb
			// the rendered paths. This also makes a replayed pending completion deterministic.
			return {
				kind: "validate",
				...(pending.completionArtifacts === undefined
					? {}
					: { completionBranchId: pending.completionArtifacts.branchId }),
				invocationId: pending.sessionId,
				id,
				actionUid: pending.actionUid,
				guard: validation.guard,
				event: pending.event,
				...renderScriptOptions(
					state,
					validation.guard as ScriptOptionsAst,
					pending.actionUid.state,
					pending.actionUid.state,
				),
			};
		}
	}
}

export function renderPendingActionInvocation(
	ast: ChartAst,
	projection: BranchProjection,
	pending: Extract<PendingAction, { phase: "running" }>,
): ActionEffect {
	const node = actionStateAtMachine(ast, pending.actionUid.state);
	if (node === undefined || !matchesDeclaredUid(pending.actionUid, node.action.uid)) {
		throw new Error(`Pending action does not match the chart in state ${pending.actionUid.state}`);
	}
	return actionInvocationForAction(
		createMachine(ast, projection),
		pending.actionUid,
		node.action,
		actionEffectId(pending.actionUid, pending.visitId, pending.invokeSeqId),
		pending.seqId,
		pending.sessionId,
	);
}

function actionInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: ActionStateAst["action"],
	id: EffectId,
	seqId: number,
	sessionId: string,
	recovery?: PendingAction["lastRetry"],
): ActionEffect {
	switch (action.kind) {
		case "agent":
			return agentInvocationForAction(state, actionUid, action, id, sessionId, recovery);
		case "script":
			return scriptInvocationForAction(state, actionUid, action, id);
		case "tsImport":
			return importedActionInvocationForAction(state, actionUid, action, id);
		case "user":
			return userInvocationForAction(state, actionUid, action, id, seqId);
		case "gate":
			return gateInvocationForAction(state, actionUid, action, id, seqId);
		case "notify":
			return completionNotifyInvocation(state, actionUid, action, id);
		case "waitFor":
			return waitForInvocation(state, actionUid, action, id);
	}
}

function resolveAgentText(
	state: MachineState,
	value: AgentTextValueAst,
	statePath: StatePath,
	field: "name" | "model" | "thinking",
): string | undefined {
	if (typeof value === "string") {
		if (value.length === 0) {
			assert(field !== "name", `Agent action name in state ${statePath} resolved to an empty string`);
			return undefined;
		}
		return value;
	}
	if (field !== "name" && value.refs.length === 1 && value.strings[0] === "" && value.strings[1] === "") {
		const raw = resolveRef(
			{ ast: state.ast, projection: state.projection },
			value.refs[0] as InputRef,
			statePath,
			`Agent ${field}`,
			true,
		);
		if (raw === undefined || raw === null) {
			return undefined;
		}
		if (typeof raw !== "string" && typeof raw !== "number" && typeof raw !== "boolean") {
			throw new Error(`Agent ${field} in state ${statePath} resolved to a non-primitive value`);
		}
		const rendered = String(raw);
		return rendered.length === 0 ? undefined : rendered;
	}
	const rendered = renderTemplate(state, value, statePath);
	if (rendered.length === 0) {
		assert(field !== "name", `Agent action name in state ${statePath} resolved to an empty string`);
		return undefined;
	}
	return rendered;
}

function resolveAgentAction(state: MachineState, action: AgentActionAst, statePath: StatePath): ResolvedAgentActionAst {
	const name = resolveAgentText(state, action.name, statePath, "name") as string;
	const model = action.model === undefined ? undefined : resolveAgentText(state, action.model, statePath, "model");
	const thinking =
		action.thinking === undefined ? undefined : resolveAgentText(state, action.thinking, statePath, "thinking");
	const { model: _rawModel, thinking: _rawThinking, ...rest } = action;
	return {
		...rest,
		name,
		...(model === undefined ? {} : { model }),
		...(thinking === undefined ? {} : { thinking }),
	};
}

function agentInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: AgentActionAst,
	id: EffectId,
	sessionId: string,
	recovery?: PendingAction["lastRetry"],
): AgentEffect {
	const resume = resumeRequestForAction(state, actionUid, id);
	const resolvedAction = resolveAgentAction(state, action, actionUid.state);
	return {
		kind: "agent",
		id,
		actionUid,
		action: resolvedAction,
		sessionId,
		events: allowedEventsForAction(state.ast, actionUid.state),
		...(action.reply === undefined ? {} : { reply: action.reply }),
		...(resume === undefined ? {} : { resume }),
		...(recovery === undefined ? {} : { recovery }),
		...(action.task === undefined ? {} : { task: renderTemplate(state, action.task, actionUid.state) }),
		...(action.artifacts === undefined
			? {}
			: {
					artifacts: Object.entries(action.artifacts).map(([name, declared]) => ({
						name,
						...renderArtifact(state, declared, actionUid.state, name),
					})),
				}),
		...(action.reads === undefined
			? {}
			: {
					reads: action.reads.flatMap((read) =>
						read.kind === "joinArtifactOf"
							? renderJoin(state, read, actionUid.state)
							: [renderRead(state, read, actionUid.state)],
					),
				}),
	};
}

type ScriptOptionsAst = {
	env?: Readonly<
		Record<string, TemplateAst | ArtifactVersionAst | ArtifactOfAst | JoinArtifactOfAst | JoinResultOfAst>
	>;
	artifacts?: Readonly<Record<string, ArtifactAst>>;
	reply?: SchemaAst;
};

function renderScriptOptions(
	state: MachineState,
	action: ScriptOptionsAst,
	stateId: StatePath,
	selfActionArtifactsState?: StatePath,
): {
	env?: Readonly<Record<string, RenderedEnvValue>>;
	reads?: readonly RenderedArtifact[];
	artifacts?: readonly RenderedArtifact[];
	reply?: SchemaAst;
} {
	const { env, reads } = renderScriptEnv(state, action.env ?? {}, stateId, selfActionArtifactsState);
	return {
		...(action.env === undefined ? {} : { env }),
		...(reads.length === 0 ? {} : { reads }),
		...(action.artifacts === undefined
			? {}
			: {
					artifacts: Object.entries(action.artifacts).map(([name, declared]) => ({
						name,
						...renderArtifact(state, declared, stateId, name),
					})),
				}),
		...(action.reply === undefined ? {} : { reply: action.reply }),
	};
}

function renderScriptEnv(
	state: MachineState,
	env: Readonly<Record<string, Templatable | ArtifactVersionCst | ArtifactOfCst | JoinArtifactOfCst | JoinResultOfCst>>,
	stateId: StatePath,
	selfActionArtifactsState?: StatePath,
): { env: Readonly<Record<string, RenderedEnvValue>>; reads: RenderedArtifact[] } {
	const rendered: Record<string, RenderedEnvValue> = {};
	const reads: RenderedArtifact[] = [];
	for (const [name, value] of Object.entries(env)) {
		if (typeof value === "string") {
			rendered[name] = value;
			continue;
		}
		switch (value.kind) {
			case "template":
				rendered[name] = renderTemplate(state, value, stateId);
				break;
			case "joinResultOf":
				rendered[name] = JSON.stringify(renderResultJoin(state, value, stateId));
				break;
			case "joinArtifactOf": {
				const joined = renderJoin(state, value, stateId);
				reads.push(...joined);
				rendered[name] = joined;
				break;
			}
			case "artifactOf":
			case "artifactVersion": {
				const read = renderRead(state, value, stateId, selfActionArtifactsState);
				reads.push(read);
				rendered[name] = read;
				break;
			}
		}
	}
	return { env: rendered, reads };
}

function scriptInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: ScriptActionAst,
	id: EffectId,
): ScriptEffect {
	return {
		kind: "script",
		id,
		actionUid,
		action,
		command: action.command,
		args: action.args,
		events: allowedEventsForAction(state.ast, actionUid.state),
		...renderScriptOptions(state, action, actionUid.state),
	};
}

function importedActionInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: ImportedActionAst,
	id: EffectId,
): ImportedActionEffect {
	return {
		kind: "tsImport",
		id,
		actionUid,
		action,
		module: action.module,
		export: action.export,
		events: allowedEventsForAction(state.ast, actionUid.state),
		...renderScriptOptions(state, action, actionUid.state),
		...resolvedStateInput(state, actionUid),
	};
}

function userInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: UserActionAst,
	id: EffectId,
	seqId: number,
): UserEffect {
	return {
		kind: "user",
		id,
		seqId,
		actionUid,
		action,
		prompt: renderTemplate(state, action.prompt, actionUid.state),
		events: allowedEventsForAction(state.ast, actionUid.state),
		...(action.reply === undefined ? {} : { reply: action.reply }),
	};
}

function gateInvocationForAction(
	state: MachineState,
	actionUid: ActionUID,
	action: GateActionAst,
	id: EffectId,
	seqId: number,
): GateEffect {
	return {
		kind: "gate",
		id,
		seqId,
		actionUid,
		action,
		event: action.event,
		...gateInvocationPayload(state, actionUid, action),
		events: allowedEventsForAction(state.ast, actionUid.state).filter((event) => event !== "FAILED"),
		...(action.reply === undefined ? {} : { reply: action.reply }),
	};
}

// Once the gate is open its payload is the recorded fact; before that, a payload with artifactOf()
// leaves has no value yet because only the runtime reads artifact snapshots.
function gateInvocationPayload(
	state: MachineState,
	actionUid: ActionUID,
	action: GateActionAst,
): { payload?: JsonValue } {
	const pending = state.projection.pendingActions.find(
		(entry) => entry.phase === "running" && entry.actionUid.state === actionUid.state,
	);
	const opened =
		pending?.gateSeqId === undefined ? undefined : state.projection.openUserInteractions[pending.gateSeqId]?.opened;
	if (opened?.type === "gate") {
		return { payload: opened.payload };
	}
	if (gatePayloadArtifactLeaves(action.payload).length > 0) {
		return {};
	}
	return {
		payload: asJsonValue(
			resolveGatePayload(state, action.payload, actionUid.state, {}, ""),
			`Gate payload in state ${actionUid.state}`,
		),
	};
}

function completionNotifyInvocation(
	state: MachineState,
	actionUid: ActionUID,
	action: NotifyActionAst,
	id: EffectId,
): CompletionNotifyEffect {
	const declaration = state.ast.completions[action.to];
	assert(declaration !== undefined, `notify() in ${actionUid.state} targets unknown completion ${action.to}`);
	const parts = effectIdParts(id);
	assert(parts !== null, `notify() in ${actionUid.state} has invalid effect id ${id}`);
	return {
		kind: "completion_notify",
		id,
		actionUid,
		visitId: parts.visitId,
		action,
		declaration,
		payload: asJsonValue(
			resolveValueAst(state, action.payload, actionUid.state),
			`Completion payload in state ${actionUid.state}`,
		),
		schema: declaration.schema,
	};
}

function waitForInvocation(
	state: MachineState,
	actionUid: ActionUID,
	action: WaitForActionAst,
	id: EffectId,
): WaitForEffect {
	const declaration = state.ast.completions[action.from];
	assert(declaration !== undefined, `waitFor() in ${actionUid.state} targets unknown completion ${action.from}`);
	const parts = effectIdParts(id);
	assert(parts !== null, `waitFor() in ${actionUid.state} has invalid effect id ${id}`);
	return { kind: "waitFor", id, actionUid, visitId: parts.visitId, action, declaration };
}

function resumeRequestForAction(state: MachineState, actionUid: ActionUID, id: EffectId): ResumeRequest | undefined {
	const parts = effectIdParts(id);
	if (parts === null || parts.visitId <= 1) {
		return undefined;
	}
	const match = onReenterForAction(state, actionUid.state);
	if (match === undefined || match.policy === "restart") {
		return undefined;
	}
	return {
		message: renderTemplate(state, match.policy.message, match.scope),
		...(state.projection.sessions[actionUidKey(actionUid)] === undefined
			? {}
			: { session: state.projection.sessions[actionUidKey(actionUid)] }),
	};
}

function onReenterForAction(
	state: MachineState,
	statePath: StatePath,
): { policy: OnReenterAst; scope: StatePath } | undefined {
	const own = actionStateAtMachine(state.ast, statePath);
	if (own?.action.kind === "agent" && own.action.reentry !== undefined) {
		if (own.action.reentry === "restart") {
			return { policy: "restart", scope: statePath };
		}
		// A visit from an earlier spawn belongs to another map visit: only map.onReenter spans those.
		if (isReentryInScope(state, statePath)) {
			return { policy: { kind: "resume", message: own.action.reentry.resume }, scope: statePath };
		}
	}
	return enclosingMapOnReenter(state.ast, statePath);
}

function effectIdParts(id: EffectId): { actionUid: ActionUID; visitId: number; seqId: number } | null {
	const [chart, state, action, visit, seq] = id.split(":");
	const visitId = Number(visit);
	const seqId = Number(seq);
	if (!chart || !state || !action || !Number.isInteger(visitId) || !Number.isInteger(seqId)) {
		return null;
	}

	return { actionUid: { chart, state, action }, visitId, seqId };
}

function sameActionUid(left: ActionUID, right: ActionUID): boolean {
	return left.chart === right.chart && left.state === right.state && left.action === right.action;
}

function failureKindForAgentFailure(kind: AgentFailureKind): "validation" | "protocol" | "runtime" {
	switch (kind) {
		case "validation":
		case "artifacts":
			return "validation";
		case "incomplete":
			return "protocol";
		case "provider":
		case "runtime":
		case "explicit":
			return "runtime";
	}
}

function recoveryDecisionRecords(
	pending: PendingAction,
	failure: AgentFailure,
	scope: AgentRecoveryScope,
): DurableRecordDraft[] {
	const failureIntent = (): DurableRecordDraft => ({
		type: "failure_intent",
		origin: pending.actionUid.state,
		error: failure.message,
		failureKind: failureKindForAgentFailure(failure.kind),
		...(failure.code === undefined ? {} : { code: failure.code }),
	});
	if (!failure.retryable || pending.definition.kind !== "agent") {
		return [failureIntent()];
	}
	const policy: RecoveryPolicyAst =
		scope === "validation"
			? (pending.definition.validation?.onFail ?? pending.definition.onFail)
			: pending.definition.onFail;
	const counters = pending.recovery[scope];
	let mode: AgentRecoveryMode | undefined;
	if (counters.nudges < policy.nudge) {
		mode = "nudge";
	} else if (counters.restarts < policy.restart) {
		mode = "restart";
	}
	if (mode === undefined) {
		return [failureIntent()];
	}
	const sessionId = mode === "restart" ? randomUUID() : pending.sessionId;
	return [
		{
			type: "state_action",
			kind: "retry",
			actionUid: pending.actionUid,
			failure: {
				kind: failure.kind,
				message: failure.message,
				...(failure.code === undefined ? {} : { code: failure.code }),
			},
			scope,
			mode,
			previousSessionId: pending.sessionId,
			resultingSessionId: sessionId,
			nudgeAttempt: mode === "nudge" ? counters.nudges + 1 : 0,
			restartAttempt: mode === "restart" ? counters.restarts + 1 : counters.restarts,
		},
	];
}

export function emittedRecordsForAcceptedCompletion(
	state: MachineState,
	actionUid: ActionUID,
	event: ChartEvent,
): DurableRecordDraft[] {
	const node = actionStateAtMachine(state.ast, actionUid.state);
	assert(node !== undefined, `Cannot emit for non-action state ${actionUid.state}`);
	return (node.emit ?? []).map((emitted) => {
		const payload = asJsonValue(
			resolveValueAst(state, emitted.payload, actionUid.state, event),
			`Emit '${emitted.event}' payload in state ${actionUid.state}`,
		);
		return {
			type: "emit",
			actionUid,
			event: emitted.event,
			payload,
		};
	});
}

export function stepMachine(state: MachineState, event: MachineEvent): MachineOutput {
	if (state.projection.failure !== undefined && event.kind !== "durable_records_added" && event.kind !== "start") {
		return createMachineOutput(state, []);
	}
	switch (event.kind) {
		case "agent": {
			const pending = findPendingAction(state, event.effectId);
			if (pending === null) {
				break;
			}
			if (typeof pending === "string") {
				return { kind: "error", state, error: pending };
			}
			if (event.outcome.kind === "failed") {
				return createMachineOutput(state, [
					{
						kind: "append",
						id: `recovery:${event.effectId}`,
						records: recoveryDecisionRecords(pending, event.outcome.failure, "general"),
					},
				]);
			}
			const completion = event.outcome;
			if (completion.event.type === "FAILED") {
				const error = "error" in completion.event ? completion.event.error : "Agent emitted FAILED";
				const code = completion.failure?.code ?? extractErrorCode(error);
				return createMachineOutput(state, [
					{
						kind: "append",
						id: `failure:${event.effectId}`,
						records: [
							{
								type: "failure_intent",
								origin: pending.actionUid.state,
								error,
								failureKind: completion.failure?.kind ?? "runtime",
								...(code === undefined ? {} : { code }),
							},
						],
					},
				]);
			}
			if (!hasActionTransition(state.ast, pending.actionUid.state, completion.event.type)) {
				return {
					kind: "error",
					state,
					error: `No transition found for event type ${completion.event.type} in state ${pending.actionUid.state}`,
				};
			}
			const complete: DurableRecordDraft = {
				type: "state_action",
				kind: "complete",
				actionUid: pending.actionUid,
				...resolvedStateInput(state, pending.actionUid),
				event: completion.event,
				...(completion.artifacts === undefined ? {} : { artifacts: completion.artifacts }),
			};
			const guarded = pending.definition.kind === "agent" && pending.definition.validation !== undefined;
			if (guarded) {
				// The working view stays open for the validator and any correction round.
				return createMachineOutput(state, [{ kind: "append", id: event.effectId, records: [complete] }]);
			}
			return createMachineOutput(state, [
				...restoreEffects(pending, event.effectId),
				{
					kind: "append",
					id: event.effectId,
					records: [complete, ...emittedRecordsForAcceptedCompletion(state, pending.actionUid, completion.event)],
				},
			]);
		}
		case "script":
		case "tsImport": {
			const pending = findPendingAction(state, event.effectId);
			if (pending === null) {
				break;
			}
			if (typeof pending === "string") {
				return { kind: "error", state, error: pending };
			}
			if (event.event.type === "FAILED") {
				const error = "error" in event.event ? event.event.error : "Action emitted FAILED";
				const code = event.failure?.code ?? extractErrorCode(error);
				return createMachineOutput(state, [
					{
						kind: "append",
						id: `failure:${event.effectId}`,
						records: [
							{
								type: "failure_intent",
								origin: pending.actionUid.state,
								error,
								failureKind: event.failure?.kind ?? "runtime",
								...(code === undefined ? {} : { code }),
							},
						],
					},
				]);
			}
			if (!hasActionTransition(state.ast, pending.actionUid.state, event.event.type)) {
				return {
					kind: "error",
					state,
					error: `No transition found for event type ${event.event.type} in state ${pending.actionUid.state}`,
				};
			}
			return createMachineOutput(state, [
				...restoreEffects(pending, event.effectId),
				{
					kind: "append",
					id: event.effectId,
					records: [
						{
							type: "state_action",
							kind: "complete",
							actionUid: pending.actionUid,
							...resolvedStateInput(state, pending.actionUid),
							event: event.event,
							...(event.artifacts === undefined ? {} : { artifacts: event.artifacts }),
						},
						...emittedRecordsForAcceptedCompletion(state, pending.actionUid, event.event),
					],
				},
			]);
		}
		case "validated": {
			const validating = state.projection.pendingActions.find(
				(pending): pending is Extract<PendingAction, { phase: "validating" }> =>
					pending.phase === "validating" && pendingEffectId(pending) === event.effectId,
			);
			if (!validating) {
				// A verdict for a cancelled or superseded completion is a race loser, like a stale agent outcome.
				break;
			}
			const validation = validating.definition.kind === "agent" ? validating.definition.validation : undefined;
			if (validation === undefined) {
				return { kind: "error", state, error: `State ${validating.actionUid.state} has no agent validator` };
			}
			const validated: DurableRecordDraft = {
				type: "state_action",
				kind: "validated",
				actionUid: validating.actionUid,
				...resolvedStateInput(state, validating.actionUid),
				event: validating.event,
				guard: validation.guard,
				outcome: event.outcome,
			};
			const records =
				event.outcome === true
					? [validated, ...emittedRecordsForAcceptedCompletion(state, validating.actionUid, validating.event)]
					: [
							validated,
							...recoveryDecisionRecords(
								validating,
								{
									kind: "validation",
									retryable: true,
									message:
										typeof event.outcome === "object"
											? event.outcome.reason
											: "Agent completion was rejected by validation",
								},
								"validation",
							),
						];
			const restores = event.outcome === true ? restoreEffects(validating, event.effectId) : [];
			return createMachineOutput(state, [...restores, { kind: "append", id: event.effectId, records }]);
		}
		case "gate_payload": {
			const pending = state.projection.pendingActions.find(
				(entry) =>
					entry.phase === "running" && entry.gateSeqId === undefined && gatePayloadEffectId(entry) === event.effectId,
			);
			// The phase moved on (cancelled, superseded, or already opened): a stale read is ignored.
			if (pending === undefined) {
				break;
			}
			if (event.outcome.kind === "failed") {
				return createMachineOutput(state, [
					artifactContentFailureAppend(event.effectId, pending.actionUid.state, event.outcome),
				]);
			}
			const current = gatePayloadEffect(state, pending);
			const values = event.outcome.values;
			if (
				current === undefined ||
				current.artifacts.some((read) => values[read.pointer]?.hash !== read.snapshot.hash)
			) {
				// The accepted pins moved while the runtime was reading: read the current ones again.
				state.dispatched.delete(event.effectId);
				break;
			}
			const draft = gateOpenedDraft(
				state,
				pending,
				Object.fromEntries(current.artifacts.map((read) => [read.pointer, values[read.pointer]?.value ?? null])),
			);
			assert(draft !== undefined, `Gate payload read for non-gate state ${pending.actionUid.state}`);
			return createMachineOutput(state, [{ kind: "append", id: gateOpenEffectId(pending), records: [draft] }]);
		}
		case "map_over_artifact": {
			const waiting = mapsAwaitingSpawn(state).find(
				({ leaf, node }) =>
					isArtifactOfAst(node.over) && mapOverArtifactEffect(state, leaf, node.over).id === event.effectId,
			);
			// The map was left, already spawned, or its accepted pin moved: a stale read is ignored.
			if (waiting === undefined) {
				break;
			}
			if (event.outcome.kind === "failed") {
				return createMachineOutput(state, [artifactContentFailureAppend(event.effectId, waiting.leaf, event.outcome)]);
			}
			state.mapOverValues.set(event.effectId, event.outcome.value);
			break;
		}
		case "user_gate": {
			// Undelivered gate: fail the branch at the gate's state, like any other action failure.
			// Stale once the gate was confirmed or closed.
			const gateSeqId = userGateDeliveryGateSeqId(event.effectId);
			const entry = gateSeqId === undefined ? undefined : state.projection.openUserInteractions[gateSeqId];
			if (entry === undefined || entry.opened.type !== "user_interaction" || (entry.presented ?? []).length > 0) {
				break;
			}
			return createMachineOutput(state, [
				{
					kind: "append",
					id: `failure:${event.effectId}`,
					records: [
						{
							type: "failure_intent",
							origin: entry.opened.actionUid.state,
							error: event.error,
							failureKind: "runtime",
							code: "USER_GATE_UNDELIVERED",
						},
					],
				},
			]);
		}
		case "completion_effect": {
			const pending = state.projection.pendingActions.find(
				(entry) => entry.phase === "running" && pendingEffectId(entry) === event.effectId,
			);
			// Async schema validation can lose to actor-scope exit or global failure.
			// Like stale actor-effect responses, a completion response with no current
			// notify owner is a race loser and cannot publish or fail the chart.
			if (pending === undefined || pending.definition.kind !== "notify") {
				break;
			}
			if (!event.ok) {
				return createMachineOutput(state, [
					{
						kind: "append",
						id: `failure:${event.effectId}`,
						records: [
							{
								type: "failure_intent",
								origin: pending.actionUid.state,
								error: event.error ?? "Completion payload validation failed",
								failureKind: "validation",
							},
						],
					},
				]);
			}
			if (state.projection.completions[pending.definition.to] !== undefined) {
				return createMachineOutput(state, dueCompletionLifecycleFailures(state));
			}
			const effect = completionNotifyInvocation(state, pending.actionUid, pending.definition, event.effectId);
			return createMachineOutput(state, [
				{
					kind: "append",
					id: event.effectId,
					records: [
						{
							type: "completion",
							kind: "notified",
							endpoint: effect.declaration.name,
							event: effect.declaration.event,
							payload: effect.payload,
							source: {
								actionUid: pending.actionUid,
								visitId: pending.visitId,
								definition: pending.definition,
								declaration: effect.declaration,
							},
						},
						{
							type: "state_action",
							kind: "complete",
							actionUid: pending.actionUid,
							...resolvedStateInput(state, pending.actionUid),
							event: { type: "NOTIFIED" },
						},
					],
				},
			]);
		}
		case "actor_effect": {
			const effect = [...dueActorCreates(state), ...dueActorEnqueues(state), ...dueActorReplies(state)].find(
				(candidate) => candidate.id === event.effectId,
			);
			// A response whose effect is no longer due lost a race — e.g. the owner
			// scope exited before actor-create validation returned. Race losers are
			// no-ops, mirroring invoke/spawn facts on inactive leaves.
			if (effect === undefined) {
				break;
			}
			if (!event.ok) {
				const origin = effect.kind === "actor_enqueue" ? effect.source.producerState : effect.occurrence;
				return createMachineOutput(state, [
					{
						kind: "append",
						id: `failure:${effect.id}`,
						records: [
							{
								type: "failure_intent",
								origin,
								error: event.error ?? `Actor ${event.operation} validation failed`,
								failureKind: "validation",
							},
						],
					},
				]);
			}
			switch (effect.kind) {
				case "actor_create":
					return createMachineOutput(state, [
						{
							kind: "append",
							id: effect.id,
							records: [
								{
									type: "actor_created",
									declaration: effect.declaration.path,
									occurrence: effect.occurrence,
									...(effect.key === undefined ? {} : { key: effect.key }),
									generation: effect.generation,
									...(effect.owner === undefined ? {} : { owner: effect.owner }),
									input: effect.input,
									definition: effect.declaration,
								},
							],
						},
					]);
				case "actor_enqueue": {
					if (effect.deliveries.length === 0) {
						return createMachineOutput(state, [
							{
								kind: "append",
								id: effect.id,
								records: [
									{
										type: "actor_broadcast_empty",
										producerState: effect.source.producerState,
										producerVisit: effect.producerVisit,
										source: effect.source,
									},
								],
							},
						]);
					}
					const isFanout = effect.source.kind === "broadcast" || effect.source.kind === "callAll";
					const count = effect.deliveries.length;
					return createMachineOutput(state, [
						{
							kind: "append",
							id: effect.id,
							records: effect.deliveries.map((delivery, index) => ({
								type: "actor_messages_enqueued" as const,
								occurrence: delivery.occurrence,
								generation: delivery.generation,
								source: effect.source,
								messages: delivery.messages,
								...(isFanout ? { fanout: { index, count, memberKey: delivery.memberKey ?? "" } } : {}),
							})),
						},
					]);
				}
				case "actor_reply": {
					const resolution = actorCallResolutionAfterReply(state, effect);
					return createMachineOutput(state, [
						{
							kind: "append",
							id: effect.id,
							records: [
								{
									type: "actor_message",
									kind: "replied",
									occurrence: effect.occurrence,
									messageId: effect.messageId,
									message: effect.message,
									...(effect.workerIndex === undefined ? {} : { workerIndex: effect.workerIndex }),
									...(effect.replyEvent === undefined ? {} : { replyEvent: effect.replyEvent }),
									...(Object.hasOwn(effect, "output") ? { output: effect.output } : {}),
									...(effect.schema === undefined ? {} : { schema: effect.schema }),
								},
								{
									type: "actor_message",
									kind: "settled",
									occurrence: effect.occurrence,
									messageId: effect.messageId,
									...(effect.workerIndex === undefined ? {} : { workerIndex: effect.workerIndex }),
								},
								...resolution,
							],
						},
					]);
				}
				default: {
					const exhaustive: never = effect;
					throw new Error(`Unhandled actor effect: ${JSON.stringify(exhaustive)}`);
				}
			}
		}
		case "timer": {
			const running = state.projection.pendingActions.find(
				(pending) => pending.phase === "running" && timerEffectId(pending) === event.effectId,
			);
			if (running !== undefined) {
				// The expiry is a fact; the transition target is the projection's job. The cancel signal
				// rides along — the runtime must stop the now-abandoned agent.
				return createMachineOutput(state, [
					{
						kind: "append",
						id: event.effectId,
						records: [{ type: "state_action", kind: "timer_fired", actionUid: running.actionUid }],
					},
					cancelEffect(running, event.effectId),
				]);
			}
			const compoundTimer = Object.values(state.projection.compoundTimers).find(
				(timer) => compoundTimerEffectId(timer) === event.effectId,
			);
			if (compoundTimer !== undefined) {
				// Exiting the compound during durable_records_added collects every active descendant
				// into `abandoned` and emits cancel effects for all abandoned work.
				return createMachineOutput(state, [
					{
						kind: "append",
						id: event.effectId,
						records: [
							{ type: "state_timer", kind: "fired", state: compoundTimer.state, anchorSeqId: compoundTimer.seqId },
						],
					},
				]);
			}
			// The action or compound exited before its deadline: stale, ignored.
			break;
		}
		case "start":
			// Nothing to apply: the derivation in createMachineOutput starts whatever is due.
			break;
		case "durable_records_added": {
			// The projection reports what an exit dropped while its session was alive — e.g. one
			// region's event exited the whole parallel. The runtime must kill it.
			const abandoned: PendingAction[] = [];
			state.projection = projectBranch(state.projection, state.ast, event.records, abandoned);
			for (const record of event.records) {
				if (record.type === "state_action" && record.kind === "invoke") {
					state.freshInvokeSeqIds.add(record.seqId);
				}
			}
			removePoolAdmissionReservations(state, event.effectId);
			return createMachineOutput(
				state,
				abandoned.map((pending) => cancelEffect(pending, pendingEffectId(pending))),
			);
		}
	}

	return createMachineOutput(state, []);
}

function artifactContentFailureAppend(
	effectId: EffectId,
	origin: StatePath,
	failure: ArtifactContentFailure,
): RecordAppend {
	return {
		kind: "append",
		id: `failure:${effectId}`,
		records: [
			{
				type: "failure_intent",
				origin,
				error: failure.error,
				failureKind: failure.failureKind ?? "runtime",
				...(failure.code === undefined ? {} : { code: failure.code }),
			},
		],
	};
}

// Borrowed working files belong to the pending invocation whose bindings selected them. Rollback
// paths are restored only from that invocation's accepted outcome or cancellation; outcomes of a
// cancelled or superseded invocation are discarded before this point, so they restore nothing.
function rollbackArtifacts(pending: PendingAction): RenderedArtifact[] {
	return Object.values(pending.artifactBindings ?? {}).filter((binding) => binding.rollback !== undefined);
}

function cancelEffect(pending: PendingAction, id: EffectId): CancelEffect {
	const restore = rollbackArtifacts(pending);
	if (restore.length === 0) {
		return { kind: "cancel", id, actionUid: pending.actionUid };
	}
	return { kind: "cancel", id, actionUid: pending.actionUid, restore };
}

function restoreEffects(pending: PendingAction, id: EffectId): RestoreEffect[] {
	const artifacts = rollbackArtifacts(pending);
	if (artifacts.length === 0) {
		return [];
	}
	return [{ kind: "restore", id: `restore:${id}`, actionUid: pending.actionUid, artifacts }];
}

// Desired once for a brand-new invoke created in this machine lifetime: removes stale unpinned
// declared outputs left on disk (e.g. from an abandoned attempt before a rewind). Skips restored
// pending actions, retries/nudges, borrowed/rollback paths, pinned paths (e.g. reentry), and any
// path declared by another active action.
function clearOutputsEffects(state: MachineState, pending: PendingAction): ClearOutputsEffect[] {
	if (
		pending.phase !== "running" ||
		pending.seqId !== pending.invokeSeqId ||
		!state.freshInvokeSeqIds.has(pending.invokeSeqId)
	) {
		return [];
	}
	const declared = "artifacts" in pending.definition ? pending.definition.artifacts : undefined;
	if (declared === undefined) {
		return [];
	}
	const otherActivePaths = new Set<string>();
	for (const other of state.projection.pendingActions) {
		if (other.invokeSeqId === pending.invokeSeqId) {
			continue;
		}
		for (const binding of Object.values(other.artifactBindings ?? {})) {
			otherActivePaths.add(binding.path);
		}
	}
	const seen = new Set<string>();
	const artifacts: RenderedArtifact[] = [];
	for (const [name, binding] of Object.entries(pending.artifactBindings ?? {})) {
		const spec = declared[name];
		if (
			spec === undefined ||
			spec.source !== undefined ||
			binding.rollback !== undefined ||
			state.projection.artifactPins[binding.path] !== undefined ||
			otherActivePaths.has(binding.path) ||
			seen.has(binding.path)
		) {
			continue;
		}
		seen.add(binding.path);
		artifacts.push(binding);
	}
	if (artifacts.length === 0) {
		return [];
	}
	const id = `clear_outputs:${actionUidKey(pending.actionUid)}:${pending.visitId}:${pending.invokeSeqId}`;
	return [{ kind: "clear_outputs", id, actionUid: pending.actionUid, artifacts }];
}

// Desired in every phase of one session, so nudges and guard corrections keep the working edits;
// a restart (new session) or a new machine lifetime mounts the selected source again.
function borrowEffects(pending: PendingAction): BorrowEffect[] {
	const declared = "artifacts" in pending.definition ? pending.definition.artifacts : undefined;
	const artifacts = Object.entries(pending.artifactBindings ?? {})
		.filter(([name]) => declared?.[name]?.source !== undefined)
		.map(([, binding]) => binding);
	if (artifacts.length === 0) {
		return [];
	}
	const id = `borrow:${actionUidKey(pending.actionUid)}:${pending.visitId}:${pending.sessionId}`;
	return [{ kind: "borrow", id, actionUid: pending.actionUid, artifacts }];
}

function dueCompletionLifecycleFailures(state: MachineState): RecordAppend[] {
	for (const pending of state.projection.pendingActions) {
		if (pending.phase !== "running") {
			continue;
		}
		if (pending.definition.kind === "notify" && state.projection.completions[pending.definition.to] !== undefined) {
			return [
				{
					kind: "append",
					id: `completion:duplicate:${pendingEffectId(pending)}`,
					records: [
						{
							type: "failure_intent",
							origin: pending.actionUid.state,
							error: `Completion '${pending.definition.to}' was notified more than once`,
							failureKind: "protocol",
						},
					],
				},
			];
		}
		if (pending.definition.kind === "waitFor") {
			const completion = state.projection.completions[pending.definition.from];
			if (completion?.consumed !== undefined) {
				return [
					{
						kind: "append",
						id: `completion:stale-wait:${pendingEffectId(pending)}`,
						records: [
							{
								type: "failure_intent",
								origin: pending.actionUid.state,
								error: `Completion '${pending.definition.from}' cannot be consumed by another wait visit`,
								failureKind: "protocol",
							},
						],
					},
				];
			}
		}
	}
	return [];
}

function dueCompletionNotifications(state: MachineState): CompletionNotifyEffect[] {
	const reserved = new Set<string>();
	return state.projection.pendingActions.flatMap((pending): CompletionNotifyEffect[] => {
		if (
			pending.phase !== "running" ||
			pending.definition.kind !== "notify" ||
			state.projection.completions[pending.definition.to] !== undefined ||
			reserved.has(pending.definition.to)
		) {
			return [];
		}
		// At most one schema-validation effect per endpoint may be in flight. The
		// first pending notifier deterministically owns this machine-lifetime
		// reservation until its append is acknowledged or the action is canceled.
		reserved.add(pending.definition.to);
		return [completionNotifyInvocation(state, pending.actionUid, pending.definition, pendingEffectId(pending))];
	});
}

function dueCompletionConsumptions(state: MachineState): RecordAppend[] {
	return state.projection.pendingActions.flatMap((pending): RecordAppend[] => {
		if (pending.phase !== "running" || pending.definition.kind !== "waitFor") {
			return [];
		}
		const completion = state.projection.completions[pending.definition.from];
		if (completion === undefined || completion.consumed !== undefined) {
			return [];
		}
		return [
			{
				kind: "append",
				id: `completion:consume:${pendingEffectId(pending)}:${completion.notificationSeqId}`,
				records: [
					{
						type: "completion",
						kind: "consumed",
						endpoint: pending.definition.from,
						notificationSeqId: completion.notificationSeqId,
						actionUid: pending.actionUid,
						visitId: pending.visitId,
						definition: pending.definition,
					},
					{
						type: "state_action",
						kind: "complete",
						actionUid: pending.actionUid,
						...resolvedStateInput(state, pending.actionUid),
						event: { type: completion.event, output: completion.payload },
					},
				],
			},
		];
	});
}

function isPendingBatchComplete(
	projection: BranchProjection,
	pending: Extract<import("./projection.js").PendingActorCall, { kind: "batch" }>,
	justSettledMessageId?: string,
): boolean {
	return (
		pending.messageIds.length === pending.expectedCount &&
		pending.messageIds.every((messageId) => {
			const occurrence = pending.occurrences[messageId];
			return (
				occurrence !== undefined &&
				projectedActorEndpoint(projection, occurrence) !== undefined &&
				(messageId === justSettledMessageId || projectedActorMessage(projection, messageId)?.status === "settled")
			);
		})
	);
}

function batchCallResolvedRecord(
	pending: Extract<import("./projection.js").PendingActorCall, { kind: "batch" }>,
): DurableRecordDraft {
	return {
		type: "actor_batch_call_resolved",
		callId: pending.callId,
		callerState: pending.callerState,
		messageIds: pending.messageIds,
		...(pending.resultKind === "map" ? { resultKind: "map" as const } : {}),
	};
}

function dueActorBatchResolutions(state: MachineState): RecordAppend[] {
	return Object.values(state.projection.pendingActorCalls).flatMap((pending) =>
		pending.kind === "batch" && isPendingBatchComplete(state.projection, pending)
			? [{ kind: "append", id: `actor:batch-resolve:${pending.callId}`, records: [batchCallResolvedRecord(pending)] }]
			: [],
	);
}

function actorCallResolutionAfterReply(state: MachineState, effect: ActorReplyEffect): DurableRecordDraft[] {
	if (effect.callId === undefined || effect.callerState === undefined) {
		return [];
	}
	const pending = state.projection.pendingActorCalls[effect.callId];
	if (pending?.kind === "batch") {
		return isPendingBatchComplete(state.projection, pending, effect.messageId)
			? [batchCallResolvedRecord(pending)]
			: [];
	}
	return [
		{
			type: "actor_call_resolved",
			callId: effect.callId,
			callerState: effect.callerState,
			messageId: effect.messageId,
			...(effect.replyEvent === undefined ? {} : { replyEvent: effect.replyEvent }),
			...(Object.hasOwn(effect, "output") ? { output: effect.output } : {}),
		},
	];
}

// null means "nothing pending for this action" — not an error, the completion may simply have
// lost a race; a string is a protocol violation to report.
function findPendingAction(machine: MachineState, effectId: EffectId): PendingAction | string | null {
	const parsed = effectIdParts(effectId);
	if (!parsed) {
		return `Invalid effectId ${effectId}`;
	}
	const pending = machine.projection.pendingActions.find(
		(el) => sameActionUid(el.actionUid, parsed.actionUid) && el.visitId === parsed.visitId,
	);
	if (!pending || pendingEffectId(pending) !== effectId) {
		return null;
	}
	if (pending.phase === "validating") {
		return `Validation already in flight for ${effectId}`;
	}
	const curState = actionStateAtMachine(machine.ast, parsed.actionUid.state);
	if (curState === undefined) {
		return `State ${parsed.actionUid.state} is not actionable`;
	}
	return pending;
}

// The machine decides when actions start: an invoke record is due for every active action-leaf
// whose action is not pending yet. This covers the initial state, every transition target and
// all parallel regions — the runtime never initiates anything on its own. The id carries no
// seqId, but between two entries into the same state the action is always pending, so the
// dispatch marker is dropped in between.
function dueInvokes(state: MachineState): ActionUID[] {
	const due: ActionUID[] = [];
	for (const leaf of state.projection.activeLeaves) {
		const node = nodeAt(state.ast, leaf);
		if (node?.kind !== "state") {
			continue;
		}
		// The uid of the invoke carries the INSTANCE path — that is the action's identity in the
		// log and in effect ids; the chart's declared uid keeps the template path.
		const actionUid = { ...node.action.uid, state: leaf };
		if (!state.projection.pendingActions.some((entry) => sameActionUid(entry.actionUid, actionUid))) {
			due.push(actionUid);
		}
	}
	for (const actor of executableActorInstances(state)) {
		if (actor.status === "stopped" || actor.status === "failed" || actor.status === "cancelled") {
			continue;
		}
		const node = actor.definition.states[actor.currentState];
		if (node?.kind !== "state") {
			continue;
		}
		const actionUid = { ...node.action.uid, state: actorStatePath(actor.occurrence, actor.currentState) };
		if (!state.projection.pendingActions.some((entry) => sameActionUid(entry.actionUid, actionUid))) {
			due.push(actionUid);
		}
	}
	return due;
}

// A bare map leaf is a placeholder awaiting its fan-out: resolve `over` from the same facts
// templates render from and pin the keys and items as a spawned fact. Replay reads the fact and
// never re-resolves — the instances are frozen at birth. An artifactOf() source is read by the
// runtime first (map_over_artifact); the spawn becomes due once that content is known.
function dueSpawns(state: MachineState): (RecordAppend | MapOverArtifactEffect)[] {
	const due: (RecordAppend | MapOverArtifactEffect)[] = [];
	const usedValues = new Set<EffectId>();
	for (const { leaf, node } of mapsAwaitingSpawn(state)) {
		let over: unknown;
		if (isArtifactOfAst(node.over)) {
			const read = mapOverArtifactEffect(state, leaf, node.over);
			if (!state.mapOverValues.has(read.id)) {
				due.push(read);
				continue;
			}
			usedValues.add(read.id);
			over = state.mapOverValues.get(read.id);
		} else {
			over = resolveRef(state, node.over, leaf);
		}
		const instances = Array.isArray(over) ? Object.fromEntries(over.map((item, index) => [String(index), item])) : over;
		if (typeof instances !== "object" || instances === null) {
			throw new Error(`Map ${leaf}: 'over' must resolve to a record or an array, got ${typeof over}`);
		}
		for (const key of canonicalMapKeys(instances)) {
			if (!/^[A-Za-z0-9_-]+$/.test(key)) {
				throw new Error(`Map ${leaf}: instance key '${key}' must match [A-Za-z0-9_-]+`);
			}
		}
		due.push({
			kind: "append",
			id: `spawn:${leaf}`,
			records: [{ type: "spawned", path: leaf, instances: instances as Record<string, unknown> }],
		});
	}
	for (const id of state.mapOverValues.keys()) {
		if (!usedValues.has(id)) {
			state.mapOverValues.delete(id);
		}
	}
	return due;
}

function mapsAwaitingSpawn(state: MachineState): Array<{ leaf: StatePath; node: MapStateAst }> {
	return state.projection.activeLeaves.flatMap((leaf) => {
		const node = nodeAt(state.ast, leaf);
		return node?.kind === "map" && lastSegmentKey(leaf) === undefined ? [{ leaf, node }] : [];
	});
}

function mapOverArtifactEffect(state: MachineState, leaf: StatePath, over: ArtifactOfAst): MapOverArtifactEffect {
	const artifact = artifactContentRead(state, over, leaf, `Map ${leaf}`);
	return { kind: "map_over_artifact", id: `map:over:${leaf}:${artifact.snapshot.hash}`, map: leaf, artifact };
}

function ownerOccurrencesForActor(
	state: MachineState,
	declaration: ActorEndpointDeclarationAst,
): Array<StatePath | undefined> {
	if (declaration.owner === undefined) {
		return [undefined];
	}
	const ownerNode = nodeAt(state.ast, declaration.owner);
	if (ownerNode?.kind === "map") {
		const occurrences: StatePath[] = [];
		for (const [mapPath, instances] of Object.entries(state.projection.spawns)) {
			if (templatePath(mapPath) !== declaration.owner) {
				continue;
			}
			for (const key of canonicalMapKeys(instances)) {
				const occurrence = `${mapPath}#${key}`;
				if (state.projection.activeLeaves.some((leaf) => underScope(leaf, occurrence))) {
					occurrences.push(occurrence);
				}
			}
		}
		return occurrences;
	}
	const occurrences = new Set<StatePath>();
	for (const leaf of state.projection.activeLeaves) {
		const concrete = instancePathFor(declaration.owner, leaf);
		if (underScope(leaf, concrete)) {
			occurrences.add(concrete);
		}
	}
	return [...occurrences];
}

const ACTOR_MAP_KEY_PATTERN = /^[A-Za-z0-9_-]+$/;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function resolveMessagingKey(state: MachineState, node: MessagingNode, producerState: StatePath): string | undefined {
	if (!("key" in node) || node.key === undefined) {
		return undefined;
	}
	return typeof node.key === "string" ? node.key : renderTemplate(state, node.key, producerState);
}

function dueActorCreates(state: MachineState): ActorCreateEffect[] {
	const effects: ActorCreateEffect[] = [];
	for (const declaration of Object.values(state.ast.actors)) {
		for (const owner of ownerOccurrencesForActor(state, declaration)) {
			const scope = owner ?? state.projection.activeLeaves[0] ?? state.ast.initial;
			if (declaration.kind === "actorMap") {
				const raw = resolveValueAst(state, declaration.inputValue, scope);
				if (!isPlainRecord(raw)) {
					continue;
				}
				for (const key of canonicalMapKeys(raw)) {
					if (!ACTOR_MAP_KEY_PATTERN.test(key)) {
						continue;
					}
					const logicalOccurrence = actorOccurrencePath(declaration, owner, key);
					const generations = projectedActorEndpoints(state.projection)
						.filter((actor) => actor.logicalOccurrence === logicalOccurrence)
						.sort((left, right) => right.generation - left.generation);
					const latest = generations[0];
					if (
						latest !== undefined &&
						(declaration.owner === undefined || latest.status !== "stopped" || actorOwnerIsClosing(state, latest))
					) {
						continue;
					}
					const generation = (latest?.generation ?? 0) + 1;
					const occurrence = actorGenerationPath(logicalOccurrence, generation);
					effects.push({
						kind: "actor_create",
						id: `actor:create:${occurrence}`,
						declaration,
						occurrence,
						key,
						generation,
						...(owner === undefined ? {} : { owner }),
						input: raw[key],
					});
				}
				continue;
			}
			const logicalOccurrence = actorOccurrencePath(declaration, owner);
			const generations = projectedActorEndpoints(state.projection)
				.filter((actor) => actor.logicalOccurrence === logicalOccurrence)
				.sort((left, right) => right.generation - left.generation);
			const latest = generations[0];
			if (
				latest !== undefined &&
				(declaration.owner === undefined || latest.status !== "stopped" || actorOwnerIsClosing(state, latest))
			) {
				continue;
			}
			const generation = (latest?.generation ?? 0) + 1;
			const occurrence = actorGenerationPath(logicalOccurrence, generation);
			effects.push({
				kind: "actor_create",
				id: `actor:create:${occurrence}`,
				declaration,
				occurrence,
				generation,
				...(owner === undefined ? {} : { owner }),
				input: resolveValueAst(state, declaration.inputValue, scope),
			});
		}
	}
	return effects;
}

type MessagingNode = Extract<
	ActorWorkflowStateAst | import("./types.js").StateAst,
	{ kind: "send" | "sendBatch" | "broadcast" | "call" | "callBatch" | "callAll" }
>;

function isMessagingNode(node: { kind: string } | undefined): node is MessagingNode {
	return (
		node?.kind === "send" ||
		node?.kind === "sendBatch" ||
		node?.kind === "broadcast" ||
		node?.kind === "call" ||
		node?.kind === "callBatch" ||
		node?.kind === "callAll"
	);
}

function messagingStates(state: MachineState): Array<{ path: StatePath; node: MessagingNode }> {
	const states: Array<{ path: StatePath; node: MessagingNode }> = [];
	for (const leaf of state.projection.activeLeaves) {
		const node = nodeAt(state.ast, leaf);
		if (isMessagingNode(node)) {
			states.push({ path: leaf, node });
		}
	}
	for (const actor of executableActorInstances(state)) {
		if (actor.status === "stopped" || actor.status === "failed" || actor.status === "cancelled") {
			continue;
		}
		const node = actor.definition.states[actor.currentState];
		if (isMessagingNode(node)) {
			states.push({ path: actorStatePath(actor.occurrence, actor.currentState), node });
		}
	}
	return states;
}

function isLiveActor(endpoint: ProjectedActorEndpointOccurrence): boolean {
	return endpoint.status !== "stopped" && endpoint.status !== "failed" && endpoint.status !== "cancelled";
}

function latestLiveActorEndpoints(
	projection: BranchProjection,
	predicate: (endpoint: ProjectedActorEndpointOccurrence) => boolean,
): ProjectedActorEndpointOccurrence[] {
	const latest = new Map<StatePath, ProjectedActorEndpointOccurrence>();
	for (const endpoint of projectedActorEndpoints(projection)) {
		if (!isLiveActor(endpoint) || !predicate(endpoint)) {
			continue;
		}
		const existing = latest.get(endpoint.logicalOccurrence);
		if (existing === undefined || endpoint.generation > existing.generation) {
			latest.set(endpoint.logicalOccurrence, endpoint);
		}
	}
	return [...latest.values()];
}

function targetActorsForProducer(
	state: MachineState,
	node: MessagingNode,
	producerState: StatePath,
	memberKey?: string,
): ProjectedActorEndpointOccurrence[] {
	const scoped = instancePathFor(node.to, producerState);
	let matches: (endpoint: ProjectedActorEndpointOccurrence) => boolean;
	switch (node.kind) {
		case "broadcast":
		case "callAll": {
			const prefix = `${stripLastKey(scoped)}#`;
			const senderOccurrence =
				node.excludeSelf === true ? actorContextForState(state.ast, producerState)?.endpointOccurrence : undefined;
			const excludedKey =
				node.exclude === undefined
					? undefined
					: typeof node.exclude === "string"
						? node.exclude
						: renderTemplate(state, node.exclude, producerState);
			matches = (endpoint) =>
				endpoint.declaration === node.to &&
				endpoint.logicalOccurrence.startsWith(prefix) &&
				endpoint.definition.kind !== "actorPool" &&
				endpoint.occurrence !== senderOccurrence &&
				(excludedKey === undefined || (endpoint as ProjectedActorOccurrence).key !== excludedKey);
			break;
		}
		case "send":
		case "sendBatch":
		case "call":
		case "callBatch": {
			if ("self" in node && node.self === true) {
				const occurrence = actorContextForState(state.ast, producerState)?.endpointOccurrence;
				matches = (endpoint) => occurrence !== undefined && endpoint.occurrence === occurrence;
			} else {
				const logicalOccurrence = memberKey === undefined ? scoped : `${stripLastKey(scoped)}#${memberKey}`;
				matches = (endpoint) => endpoint.logicalOccurrence === logicalOccurrence;
			}
			break;
		}
	}
	return latestLiveActorEndpoints(state.projection, matches).sort((left, right) =>
		((left as ProjectedActorOccurrence).key ?? "").localeCompare((right as ProjectedActorOccurrence).key ?? ""),
	);
}

function producerMayUseClosingActor(state: MachineState, producerState: StatePath): boolean {
	const context = actorContextForState(state.ast, producerState);
	if (context === undefined) {
		return false;
	}
	const endpoint = projectedActorEndpoint(state.projection, context.endpointOccurrence);
	if (endpoint === undefined) {
		return false;
	}
	if (context.workerIndex !== undefined && endpoint.definition.kind === "actorPool") {
		return (endpoint as ProjectedActorPoolOccurrence).workers[context.workerIndex]?.currentMessageId !== undefined;
	}
	return (endpoint as ProjectedActorOccurrence).currentMessageId !== undefined;
}

function dueActorAdmissionFailures(state: MachineState): RecordAppend[] {
	for (const declaration of Object.values(state.ast.actors)) {
		if (declaration.kind !== "actorMap") {
			continue;
		}
		for (const owner of ownerOccurrencesForActor(state, declaration)) {
			const scope = owner ?? state.projection.activeLeaves[0] ?? state.ast.initial;
			const raw = resolveValueAst(state, declaration.inputValue, scope);
			if (!isPlainRecord(raw)) {
				return [
					{
						kind: "append",
						id: `failure:actor-map-input:${declaration.path}:${owner ?? "root"}`,
						records: [
							{
								type: "failure_intent",
								origin: owner ?? declaration.path,
								error: `actorMap '${declaration.path}' input must resolve to a plain object mapping member keys to actor inputs`,
								failureKind: "validation",
							},
						],
					},
				];
			}
			for (const key of canonicalMapKeys(raw)) {
				if (!ACTOR_MAP_KEY_PATTERN.test(key)) {
					return [
						{
							kind: "append",
							id: `failure:actor-map-key:${declaration.path}:${key}`,
							records: [
								{
									type: "failure_intent",
									origin: owner ?? declaration.path,
									error: `actorMap '${declaration.path}' member key '${key}' must match [A-Za-z0-9_-]+`,
									failureKind: "validation",
								},
							],
						},
					];
				}
			}
		}
	}
	const pendingCreates = dueActorCreates(state);
	for (const { path, node } of messagingStates(state)) {
		const isFanout = node.kind === "broadcast" || node.kind === "callAll";
		if (isFanout && pendingCreates.some((create) => create.declaration.path === node.to)) {
			continue;
		}
		const memberKey = resolveMessagingKey(state, node, path);
		if ("key" in node && node.key !== undefined && (memberKey === undefined || memberKey.length === 0)) {
			return [
				{
					kind: "append",
					id: `failure:actor-map-empty-key:${path}`,
					records: [
						{
							type: "failure_intent",
							origin: path,
							error: `${node.kind} in ${path} resolved an empty actorMap key`,
							failureKind: "validation",
						},
					],
				},
			];
		}
		const targets = targetActorsForProducer(state, node, path, memberKey);
		if (
			!isFanout &&
			targets.length === 0 &&
			node.key !== undefined &&
			!("self" in node && node.self === true) &&
			state.ast.actors[node.to]?.kind === "actorMap"
		) {
			const stillCreating = pendingCreates.some((create) => create.declaration.path === node.to);
			if (!stillCreating) {
				const logicalOccurrence = `${stripLastKey(instancePathFor(node.to, path))}#${memberKey}`;
				const stoppedMatch = projectedActorEndpoints(state.projection).find(
					(actor) => actor.logicalOccurrence === logicalOccurrence,
				);
				return [
					{
						kind: "append",
						id: `failure:actor-map-target:${path}:${memberKey}`,
						records: [
							{
								type: "failure_intent",
								origin: path,
								error:
									stoppedMatch !== undefined
										? `${node.kind} in ${path} targets ${stoppedMatch.status} actor ${logicalOccurrence}`
										: `${node.kind} in ${path} targets unknown key '${memberKey}' in actorMap '${node.to}'`,
								failureKind: stoppedMatch !== undefined ? "protocol" : "validation",
							},
						],
					},
				];
			}
		}
		for (const target of targets) {
			if ((target.status === "closing" || target.status === "draining") && !producerMayUseClosingActor(state, path)) {
				return [
					{
						kind: "append",
						id: `failure:closing-admission:${path}:${target.occurrence}`,
						records: [
							{
								type: "failure_intent",
								origin: path,
								error: `External ${node.kind} cannot target closing actor ${target.logicalOccurrence}`,
								failureKind: "protocol",
							},
						],
					},
				];
			}
		}
	}
	return [];
}

function dueActorEnqueues(state: MachineState): ActorEnqueueEffect[] {
	const effects: ActorEnqueueEffect[] = [];
	const pendingCreates = dueActorCreates(state);
	for (const { path, node } of messagingStates(state)) {
		const isCall = node.kind === "call" || node.kind === "callBatch" || node.kind === "callAll";
		if (isCall && Object.values(state.projection.pendingActorCalls).some((call) => call.callerState === path)) {
			continue;
		}
		const isFanout = node.kind === "broadcast" || node.kind === "callAll";
		if (isFanout && pendingCreates.some((create) => create.declaration.path === node.to)) {
			continue;
		}
		const memberKey = resolveMessagingKey(state, node, path);
		if ("key" in node && node.key !== undefined && (memberKey === undefined || memberKey.length === 0)) {
			continue;
		}
		const targets = targetActorsForProducer(state, node, path, memberKey);
		const singleTarget = targets[0];
		if (!isFanout && singleTarget === undefined) {
			continue;
		}
		if (
			targets.some(
				(target) =>
					(target.status === "closing" || target.status === "draining") && !producerMayUseClosingActor(state, path),
			)
		) {
			continue;
		}
		const declaration = isFanout
			? state.ast.actors[node.to]
			: liveActorDeclaration(state, singleTarget as ProjectedActorEndpointOccurrence);
		assert(declaration !== undefined, `${node.kind} in ${path} targets unknown actor declaration ${node.to}`);
		const contract = declaration.protocol[node.event];
		assert(contract !== undefined, `${node.kind} in ${path} names unknown protocol message ${node.event}`);
		if (node.kind === "callBatch" || node.kind === "callAll") {
			assert(contract.reply.kind === "single", `${node.kind}() in ${path} requires a single-reply protocol message`);
		}
		const visit = (state.projection.actorProducerVisits[path] ?? 0) + 1;
		const batch = node.kind === "sendBatch" || node.kind === "callBatch";
		const inputs = batch ? resolveValueAst(state, node.inputs, path) : [resolveValueAst(state, node.input, path)];
		assert(Array.isArray(inputs), `${node.kind} in ${path} inputs must resolve to an array`);
		assert(inputs.length > 0, `${node.kind} in ${path} must contain at least one message`);
		assert(batch || inputs.length === 1, `${node.kind} in ${path} sends exactly one message`);
		const callId = isCall ? `${path}:call:${visit}` : undefined;
		const deliveries: ActorEnqueueDelivery[] = isFanout
			? targets.map((target, index) => {
					const targetKey = (target as ProjectedActorOccurrence).key ?? "";
					return {
						occurrence: target.occurrence,
						generation: target.generation,
						memberKey: targetKey,
						messages: [
							{
								messageId: `${path}:message:${visit}:${index}`,
								event: node.event,
								input: inputs[0],
								producerState: path,
								producerVisit: visit,
								...(callId === undefined ? {} : { callId }),
								batchIndex: index,
								memberKey: targetKey,
							},
						],
					};
				})
			: [
					{
						occurrence: (singleTarget as ProjectedActorEndpointOccurrence).occurrence,
						generation: (singleTarget as ProjectedActorEndpointOccurrence).generation,
						messages: inputs.map(
							(input, batchIndex): ActorMessageEnvelope => ({
								messageId: `${path}:message:${visit}:${batchIndex}`,
								event: node.event,
								input,
								producerState: path,
								producerVisit: visit,
								...(callId === undefined ? {} : { callId }),
								batchIndex,
							}),
						),
					},
				];
		effects.push({
			kind: "actor_enqueue",
			id: `actor:enqueue:${path}:${visit}`,
			schema: contract.input,
			inputs,
			producerVisit: visit,
			source: {
				producerState: path,
				kind: node.kind,
				definition: node,
				targetDeclaration: node.to,
				event: node.event,
				inputSchema: contract.input,
			},
			deliveries,
		});
	}
	return effects;
}

export type ActorAdmissionAssignment = Readonly<{
	occurrence: StatePath;
	messageId: string;
	receiveState: StatePath;
	workerIndex?: number;
}>;

export type ActorPoolAdmissionReservation = Readonly<{
	effectId: EffectId;
	messageId: string;
	workerIndex: number;
	receiveState: StatePath;
}>;

export type ActorAdmissionView = Readonly<{
	assignments: readonly ActorAdmissionAssignment[];
	failure?: { origin: StatePath; error: string; occurrence: StatePath; messageId: string };
}>;

type ActorAdmissionOptions = Readonly<{
	poolReservations?: ReadonlyMap<StatePath, readonly ActorPoolAdmissionReservation[]>;
	selectPoolWorker?: (eligible: readonly ProjectedActorPoolWorker[]) => ProjectedActorPoolWorker;
}>;

/** Shared FIFO admission view used by execution and hosts. Worker selection is a scheduler choice. */
export function actorEndpointAdmission(
	ast: ChartAst,
	projection: BranchProjection,
	options: ActorAdmissionOptions = {},
): ActorAdmissionView {
	const assignments: ActorAdmissionAssignment[] = [];
	for (const endpoint of projectedActorEndpoints(projection)) {
		if (
			endpoint.mailbox.length === 0 ||
			endpoint.status === "stopped" ||
			endpoint.status === "cancelled" ||
			endpoint.status === "failed"
		) {
			continue;
		}
		const definition = actorDefinitionForEndpoint(ast.actors[endpoint.declaration] ?? endpoint.definition);
		if (endpoint.definition.kind !== "actorPool") {
			const actor = endpoint as ProjectedActorOccurrence;
			if (actor.currentMessageId !== undefined) {
				continue;
			}
			const head = projectedActorMessage(projection, actor.mailbox[0]);
			const receive = definition.states[actor.currentState];
			if (head === undefined || receive?.kind !== "receive") {
				continue;
			}
			if (receive.on[head.event] === undefined) {
				return {
					assignments: [],
					failure: {
						origin: actorStatePath(actor.occurrence, actor.currentState),
						error: `FIFO head '${head.event}' is unsupported by receive '${actor.currentState}'`,
						occurrence: actor.occurrence,
						messageId: head.messageId,
					},
				};
			}
			assignments.push({
				occurrence: actor.occurrence,
				messageId: head.messageId,
				receiveState: actorStatePath(actor.occurrence, actor.currentState),
			});
			continue;
		}
		const pool = endpoint as ProjectedActorPoolOccurrence;
		const inFlight = options.poolReservations?.get(pool.occurrence) ?? [];
		const reservedWorkers = new Set(
			pool.workers.filter((worker) => worker.currentMessageId !== undefined).map((worker) => worker.index),
		);
		for (const reservation of inFlight) {
			reservedWorkers.add(reservation.workerIndex);
		}
		let mailboxIndex = 0;
		for (const reservation of inFlight) {
			const reservedMessage = projectedActorMessage(projection, pool.mailbox[mailboxIndex]);
			assert.equal(
				reservedMessage?.messageId,
				reservation.messageId,
				`Pool ${pool.occurrence} in-flight reservations must remain an ordered mailbox prefix`,
			);
			mailboxIndex++;
		}
		for (; mailboxIndex < pool.mailbox.length; mailboxIndex++) {
			const head = projectedActorMessage(projection, pool.mailbox[mailboxIndex]);
			if (head === undefined) {
				break;
			}
			const eligible = pool.workers.filter((candidate) => {
				if (
					reservedWorkers.has(candidate.index) ||
					candidate.status === "stopped" ||
					candidate.status === "failed" ||
					candidate.status === "cancelled"
				) {
					return false;
				}
				const receive = definition.states[candidate.currentState];
				return receive?.kind === "receive" && receive.on[head.event] !== undefined;
			});
			if (eligible.length === 0) {
				const anyBusy = pool.workers.some((candidate) => reservedWorkers.has(candidate.index));
				if (!anyBusy) {
					const states = pool.workers.map((candidate) => candidate.currentState).join(", ");
					return {
						assignments: [],
						failure: {
							origin: actorStatePath(
								pool.workers[0]?.occurrence ?? pool.occurrence,
								pool.workers[0]?.currentState ?? "",
							),
							error: `FIFO head '${head.event}' is unsupported by idle pool workers in receive states [${states}]`,
							occurrence: pool.occurrence,
							messageId: head.messageId,
						},
					};
				}
				break;
			}
			const worker = options.selectPoolWorker?.(eligible) ?? eligible[0]!;
			assert(eligible.includes(worker), `Pool ${pool.occurrence} scheduler selected an ineligible worker`);
			reservedWorkers.add(worker.index);
			assignments.push({
				occurrence: pool.occurrence,
				messageId: head.messageId,
				receiveState: actorStatePath(worker.occurrence, worker.currentState),
				workerIndex: worker.index,
			});
		}
	}
	return { assignments };
}

function dueActorAccepts(state: MachineState): RecordAppend[] {
	const admission = actorEndpointAdmission(state.ast, state.projection, {
		poolReservations: state.poolAdmissionReservations,
	});
	if (admission.failure !== undefined) {
		return [
			{
				kind: "append",
				id: `failure:unsupported-head:${admission.failure.occurrence}:${admission.failure.messageId}`,
				records: [
					{
						type: "failure_intent",
						origin: admission.failure.origin,
						error: admission.failure.error,
						failureKind: "protocol",
					},
				],
			},
		];
	}
	return admission.assignments.map((assignment) => ({
		kind: "append",
		id: `actor:accept:${assignment.occurrence}:${assignment.messageId}`,
		records: [
			{
				type: "actor_message",
				kind: "accepted",
				occurrence: assignment.occurrence,
				messageId: assignment.messageId,
				receiveState: assignment.receiveState,
				...(assignment.workerIndex === undefined ? {} : { workerIndex: assignment.workerIndex }),
			},
		],
	}));
}

function dueActorReplies(state: MachineState): ActorReplyEffect[] {
	const effects: ActorReplyEffect[] = [];
	for (const actor of executableActorInstances(state)) {
		const message = actor.currentMessage;
		const reply = actor.definition.states[actor.currentState];
		if (message === undefined || reply?.kind !== "reply" || message.status === "replied") {
			continue;
		}
		const contract = actor.definition.protocol[message.event]?.reply;
		assert(contract !== undefined, `Actor ${actor.occurrence} has no protocol contract for ${message.event}`);
		const schema =
			contract.kind === "single"
				? contract.schema
				: contract.kind === "named" && reply.event !== undefined
					? contract.schemas[reply.event]
					: undefined;
		const output =
			reply.output === undefined
				? undefined
				: resolveValueAst(state, reply.output, actorStatePath(actor.occurrence, actor.currentState));
		effects.push({
			kind: "actor_reply",
			id: `actor:reply:${actor.occurrence}:${message.messageId}`,
			occurrence: actor.endpoint.occurrence,
			messageId: message.messageId,
			message: message.event,
			...(actor.workerIndex === undefined ? {} : { workerIndex: actor.workerIndex }),
			...(message.callId === undefined ? {} : { callId: message.callId, callerState: message.producerState }),
			...(reply.event === undefined ? {} : { replyEvent: reply.event }),
			...(reply.output === undefined ? {} : { output }),
			...(schema === undefined ? {} : { schema }),
		});
	}
	return effects;
}

function liveActorDeclaration(
	state: MachineState,
	actor: ProjectedActorEndpointOccurrence,
): ActorEndpointDeclarationAst {
	const declaration = state.ast.actors[actor.declaration];
	assert(
		declaration !== undefined,
		`Actor ${actor.occurrence} declaration ${actor.declaration} is missing from the live chart`,
	);
	return declaration;
}

type ExecutableActorInstance = {
	endpoint: ProjectedActorEndpointOccurrence;
	occurrence: StatePath;
	currentState: StatePath;
	currentMessage?: import("./projection.js").ProjectedActorMessage;
	status: "idle" | "busy" | "draining" | "stopped" | "failed" | "cancelled";
	definition: ReturnType<typeof actorDefinitionForEndpoint>;
	workerIndex?: number;
};

function executableActorInstances(state: MachineState): ExecutableActorInstance[] {
	return projectedActorEndpoints(state.projection).flatMap((endpoint): ExecutableActorInstance[] => {
		const live = liveActorDeclaration(state, endpoint);
		const definition = actorDefinitionForEndpoint(live);
		if (endpoint.definition.kind !== "actorPool") {
			const actor = endpoint as ProjectedActorOccurrence;
			const currentMessage = projectedActorCurrentMessage(state.projection, actor);
			return [
				{
					endpoint,
					occurrence: actor.occurrence,
					currentState: actor.currentState,
					...(currentMessage === undefined ? {} : { currentMessage }),
					status: actor.status === "closing" ? "draining" : actor.status,
					definition,
				},
			];
		}
		const pool = endpoint as ProjectedActorPoolOccurrence;
		return pool.workers.map((worker) => {
			const currentMessage = projectedActorCurrentMessage(state.projection, pool, worker);
			return {
				endpoint,
				occurrence: worker.occurrence,
				currentState: worker.currentState,
				...(currentMessage === undefined ? {} : { currentMessage }),
				status: worker.status,
				definition,
				workerIndex: worker.index,
			};
		});
	});
}

function actorOwnerIsClosing(state: MachineState, actor: ProjectedActorEndpointOccurrence): boolean {
	if (actor.owner === undefined) {
		return state.projection.activeLeaves.some((leaf) => {
			const node = nodeAt(state.ast, leaf);
			return node?.kind === "final" && node.parent === undefined;
		});
	}
	const ownerNode = nodeAt(state.ast, actor.owner);
	const leaves = state.projection.activeLeaves.filter((leaf) => underScope(leaf, actor.owner as string));
	if (ownerNode?.kind === "map" && leaves.length > 0) {
		return leaves.every((leaf) => nodeAt(state.ast, leaf)?.kind === "final");
	}
	return leaves.length === 0 || leaves.every((leaf) => nodeAt(state.ast, leaf)?.kind === "final");
}

function isActorQuiescent(actor: ProjectedActorEndpointOccurrence): boolean {
	return actor.definition.kind === "actorPool"
		? (actor as ProjectedActorPoolOccurrence).workers.every((worker) => worker.currentMessageId === undefined)
		: (actor as ProjectedActorOccurrence).currentMessageId === undefined;
}

function dueActorScopeFacts(state: MachineState): RecordAppend[] {
	const appends: RecordAppend[] = [];
	const enqueueTargets = new Set(
		dueActorEnqueues(state).flatMap((effect) => effect.deliveries.map((delivery) => delivery.occurrence)),
	);
	const pendingCreateOwners = new Set(dueActorCreates(state).map((effect) => effect.owner ?? "__root__"));
	const endpoints = projectedActorEndpoints(state.projection);
	for (const actor of endpoints) {
		if (
			(actor.status === "idle" || actor.status === "busy") &&
			actorOwnerIsClosing(state, actor) &&
			!enqueueTargets.has(actor.occurrence)
		) {
			appends.push({
				kind: "append",
				id: `actor:closing:${actor.occurrence}`,
				records: [{ type: "actor_scope", kind: "closing", occurrence: actor.occurrence }],
			});
		}
	}
	// Stop closing/draining actors only once every live actor in the same owner scope is quiescent
	// with an empty mailbox and no pending enqueues, so sibling actors can exchange peer-to-peer
	// messages while the scope drains.
	const liveByOwner = new Map<string, ProjectedActorEndpointOccurrence[]>();
	for (const actor of endpoints) {
		if (actor.status === "stopped" || actor.status === "failed" || actor.status === "cancelled") {
			continue;
		}
		const scopeKey = actor.owner ?? "__root__";
		const group = liveByOwner.get(scopeKey);
		if (group === undefined) {
			liveByOwner.set(scopeKey, [actor]);
		} else {
			group.push(actor);
		}
	}
	for (const [scopeKey, scopeActors] of liveByOwner) {
		if (pendingCreateOwners.has(scopeKey)) {
			continue;
		}
		const scopeQuiescent = scopeActors.every(
			(actor) =>
				(actor.status === "closing" || actor.status === "draining") &&
				isActorQuiescent(actor) &&
				actor.mailbox.length === 0 &&
				!enqueueTargets.has(actor.occurrence),
		);
		if (!scopeQuiescent) {
			continue;
		}
		for (const actor of scopeActors) {
			appends.push({
				kind: "append",
				id: `actor:stopped:${actor.occurrence}`,
				records: [{ type: "actor_scope", kind: "stopped", occurrence: actor.occurrence }],
			});
		}
	}
	return appends;
}

function actorsTerminalForRun(state: MachineState): boolean {
	const rootDeclarations = Object.values(state.ast.actors).filter((actor) => actor.owner === undefined);
	const endpoints = projectedActorEndpoints(state.projection);
	const scope = state.projection.activeLeaves[0] ?? state.ast.initial;
	if (
		rootDeclarations.some((declaration) => {
			const stopped = new Set(
				endpoints
					.filter((actor) => actor.declaration === declaration.path && actor.status === "stopped")
					.map((actor) => actor.logicalOccurrence),
			);
			return stopped.size < actorEndpointCountForOwner(state, declaration, scope);
		})
	) {
		return false;
	}
	return endpoints.every((actor) => actor.status === "stopped");
}

function isEventBinding(value: unknown): value is { readonly kind: "event"; readonly path?: string } {
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		return false;
	}
	const record = value as Record<string, unknown>;
	if (record.kind !== "event") {
		return false;
	}
	const keys = Object.keys(record);
	if (keys.length === 1) {
		return true;
	}
	return keys.length === 2 && typeof record.path === "string";
}

function resolveValueAst(
	state: MachineState,
	value: ValueAst,
	stateId: StatePath,
	acceptedEvent?: ChartEvent,
): unknown {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((entry) => resolveValueAst(state, entry, stateId, acceptedEvent));
	}
	if (isEventBinding(value)) {
		if (acceptedEvent === undefined) {
			throw new Error(`Value in state ${stateId}: event() is only valid inside an emit() payload`);
		}
		if (!("output" in acceptedEvent) || acceptedEvent.output === undefined) {
			throw new Error(`Emit in state ${stateId}: event() has no accepted output`);
		}
		const selected = selectPath(acceptedEvent.output, value.path);
		if (selected === undefined) {
			throw new Error(
				`Emit in state ${stateId}: event(${value.path === undefined ? "" : `'${value.path}'`}) selector is missing`,
			);
		}
		return selected;
	}
	if (isInputRef(value)) {
		if (
			acceptedEvent !== undefined &&
			value.kind === "result" &&
			(value.state === stateId || value.state === templatePath(stateId))
		) {
			if (!("output" in acceptedEvent) || acceptedEvent.output === undefined) {
				throw new Error(`Emit in state ${stateId}: result('${value.state}') has no accepted output`);
			}
			const selected = selectPath(acceptedEvent.output, value.path);
			if (selected === undefined) {
				throw new Error(`Emit in state ${stateId}: result('${value.state}') selector '${value.path}' is missing`);
			}
			return selected;
		}
		return resolveRef(state, value, stateId);
	}
	return Object.fromEntries(
		Object.entries(value).map(([key, entry]) => [key, resolveValueAst(state, entry, stateId, acceptedEvent)]),
	);
}

function selectPath(value: unknown, path: string | undefined): unknown {
	if (path === undefined || path.length === 0) {
		return value;
	}
	let current = value;
	for (const segment of path.split(".")) {
		if (typeof current !== "object" || current === null || !(segment in current)) {
			return undefined;
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}

function asJsonValue(value: unknown, context: string): JsonValue {
	if (value === null || typeof value === "string" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "number" && Number.isFinite(value)) {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map((entry, index) => asJsonValue(entry, `${context}[${index}]`));
	}
	if (typeof value === "object" && value !== null) {
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) {
			throw new Error(`${context} must resolve to plain JSON data`);
		}
		return Object.fromEntries(
			Object.entries(value).map(([key, entry]) => [key, asJsonValue(entry, `${context}.${key}`)]),
		);
	}
	throw new Error(`${context} must resolve to JSON data`);
}

// Templates are rendered, never logged: the same args/results facts always render to the same
// text, so a restarted machine hands the agent an identical call. This is the effect boundary —
// the last moment the engine holds the value — so the parameter contract is enforced here: a ref
// into a missing arg/result and a non-primitive value without a json() mark both fail loud.
export function renderTemplate(state: MachineState, template: TemplateAst, stateId: string): string {
	return resolveTemplate(state, template, stateId);
}

function renderArtifact(state: MachineState, declared: ArtifactAst, stateId: string, name?: string): RenderedArtifact {
	const pending = state.projection.pendingActions.find((action) => action.actionUid.state === stateId);
	const binding = name === undefined ? undefined : pending?.artifactBindings?.[name];
	if (binding !== undefined) {
		return { ...binding, ...(declared.shape === undefined ? {} : { shape: declared.shape }) };
	}
	// Borrowed sources and rollback targets are fixed at invoke; never re-select them from later facts.
	if (declared.source !== undefined) {
		throw new Error(`State ${stateId}: borrowed artifact '${name ?? "*"}' has no invocation binding`);
	}
	return {
		path: renderTemplate(state, declared.path, stateId),
		...(declared.shape === undefined ? {} : { shape: declared.shape }),
	};
}

// An artifactOf read resolves to the producer's declared artifact — rendered from the same facts, so
// path and shape can never drift from what the producer was told to write. Normalize guarantees
// the reference resolves to exactly one artifact; a miss here means the chart changed under a
// live log — fail loud.
export function renderRead(
	state: MachineState,
	read: TemplateAst | ArtifactVersionAst | ArtifactOfAst,
	stateId: string,
	selfActionArtifactsState?: StatePath,
): RenderedArtifact {
	if (read.kind === "template") {
		return { path: renderTemplate(state, read, stateId) };
	}
	if (read.kind === "artifactVersion") {
		const version = ArtifactVersionSchema.parse(resolveRef(state, read.version, stateId));
		return { path: version.path, snapshot: { hash: version.hash, size: version.size } };
	}
	const actor = actorContextForState(state.ast, stateId);
	const producerState =
		actor === undefined ? instancePathFor(read.state, stateId) : actorStatePath(actor.occurrence, read.state);
	const producer = actionStateAtMachine(state.ast, producerState);
	const artifacts =
		producer === undefined
			? undefined
			: producerState === selfActionArtifactsState && "artifacts" in producer.action
				? producer.action.artifacts
				: declaredArtifactsForState(producer);
	const names = Object.keys(artifacts ?? {});
	const name = read.artifact ?? (names.length === 1 ? names[0] : undefined);
	const declared = name === undefined ? undefined : artifacts?.[name];
	if (declared === undefined || name === undefined) {
		throw new Error(`Read in state ${stateId}: cannot resolve artifact '${read.artifact ?? "*"}' of ${read.state}`);
	}
	// A validator reading its own action's output needs the provisional working file, not a snapshot.
	const self = producerState === selfActionArtifactsState;
	const binding = self
		? { path: renderArtifact(state, declared, producerState, name).path }
		: artifactBindingOf(state, { ...read, artifact: name }, stateId, declared.path);
	return {
		...binding,
		...(declared.shape === undefined ? {} : { shape: declared.shape }),
		name,
		sourceState: producerState,
		...(read.select === undefined ? {} : { select: read.select }),
	};
}

// A fan-in read over a map: one artifact per spawned instance, in spawn-fact key order. The
// producer's declared path renders in each instance's scope — key()/item() and result() refs in
// it resolve exactly as they did for the producer itself.
export function renderJoin(state: MachineState, read: JoinArtifactOfAst, stateId: string): RenderedArtifact[] {
	const container = enclosingMapPath(state.ast, read.state, stateId);
	// A top-level map has one shared spawn fact. A nested map has one spawn fact per enclosing
	// parent instance (for example `chapters#intro.visuals`). Re-scope the template container to
	// the caller, then strip the joined map's own instance key: a join inside `items#a.check` still
	// fans in all `items`, while a join inside `chapters#intro` fans in only that chapter's nested
	// `visuals` instances.
	const mapPath = stripLastKey(instancePathFor(container, stateId));
	const instances = state.projection.spawns[mapPath];
	if (instances === undefined) {
		throw new Error(`Read in state ${stateId}: map ${mapPath} has no spawned instances`);
	}
	const single: ArtifactOfAst = {
		kind: "artifactOf",
		state: read.state,
		...(read.artifact === undefined ? {} : { artifact: read.artifact }),
	};
	return canonicalMapKeys(instances).map((key) => ({
		...renderRead(state, single, `${mapPath}#${key}${read.state.slice(container.length)}`),
		readKind: "join" as const,
	}));
}

function renderResultJoin(state: MachineState, read: JoinResultOfAst, stateId: string): unknown[] {
	const container = enclosingMapPath(state.ast, read.state, stateId);
	const mapPath = stripLastKey(instancePathFor(container, stateId));
	const instances = state.projection.spawns[mapPath];
	if (instances === undefined) {
		throw new Error(`Read in state ${stateId}: map ${mapPath} has no spawned instances`);
	}
	const single: InputRef = {
		kind: "result",
		state: read.state,
		...(read.path === undefined ? {} : { path: read.path }),
	};
	return canonicalMapKeys(instances).map((key) =>
		resolveRef(state, single, `${mapPath}#${key}${read.state.slice(container.length)}`),
	);
}

// The innermost map the producer's template path sits in — the container whose instances the
// fan-in expands over. Normalize guarantees one exists; a miss means the chart changed under a
// live log.
function enclosingMapPath(ast: ChartAst, producer: StatePath, stateId: string): StatePath {
	let path = parentPath(producer);
	while (path !== undefined) {
		if (nodeAt(ast, path)?.kind === "map") {
			return path;
		}
		path = parentPath(path);
	}
	throw new Error(`Read in state ${stateId}: joinArtifactOf('${producer}') is not inside a map`);
}

function resolvedStateInput(
	state: Pick<MachineState, "ast" | "projection">,
	actionUid: ActionUID,
): { input?: Readonly<Record<string, JsonValue>> } {
	const node = actionStateAtMachine(state.ast, actionUid.state);
	assert(node !== undefined, `Cannot resolve input for non-action state ${actionUid.state}`);
	if (node.input === undefined) {
		return {};
	}
	const input = state.projection.inputs[actionUid.state];
	assert(input !== undefined, `State ${actionUid.state} has no resolved input`);
	return { input: structuredClone(input) as Readonly<Record<string, JsonValue>> };
}

function invokeAppend(state: MachineState, actionUid: ActionUID): RecordAppend {
	const node = actionStateAtMachine(state.ast, actionUid.state);
	assert(node !== undefined, `Cannot invoke non-action state ${actionUid.state}`);
	return {
		kind: "append",
		id: `invoke:${actionUidKey(actionUid)}`,
		records: [
			{
				type: "state_action",
				kind: "invoke",
				actionUid,
				sessionId: randomUUID(),
				...resolvedStateInput(state, actionUid),
				definition: node.action,
			},
		],
	};
}

function hasActionTransition(ast: ChartAst, statePath: StatePath, event: string): boolean {
	const actor = actorContextForState(ast, statePath)?.node;
	return actor?.kind === "state" ? actor.transitions[event] !== undefined : hasTransition(ast, statePath, event);
}

function actionStateAtMachine(ast: ChartAst, statePath: StatePath): ActionStateAst | undefined {
	const main = nodeAt(ast, statePath);
	if (main?.kind === "state") {
		return main;
	}
	const actor = actorContextForState(ast, statePath)?.node;
	return actor?.kind === "state" ? actor : undefined;
}

function removePoolAdmissionReservations(state: MachineState, effectId: EffectId): void {
	for (const [occurrence, reservations] of state.poolAdmissionReservations) {
		const remaining = reservations.filter((reservation) => reservation.effectId !== effectId);
		if (remaining.length === 0) {
			state.poolAdmissionReservations.delete(occurrence);
		} else if (remaining.length !== reservations.length) {
			state.poolAdmissionReservations.set(occurrence, remaining);
		}
	}
}

/** Restoring durable facts does not imply that their unfinished work can run on this chart. */
function pendingValidationExecutionError(ast: ChartAst, projection: BranchProjection): string | undefined {
	// Failure cleanup must still cancel outstanding work, even if its validator is gone.
	if (projection.failure !== undefined) {
		return undefined;
	}

	for (const pending of projection.pendingActions) {
		if (pending.phase === "running") {
			continue;
		}
		const statePath = pending.actionUid.state;
		const currentState = actionStateAtMachine(ast, statePath);
		if (currentState?.action.kind === "agent" && currentState.action.validation !== undefined) {
			continue;
		}
		return (
			`Cannot resume state ${statePath} (invoke seqId ${pending.invokeSeqId}): historical agent validator was removed; ` +
			"restore it or rewind before the invocation."
		);
	}

	return undefined;
}

export function createMachine(ast: ChartAst, projection: BranchProjection): MachineState {
	return {
		ast,
		projection,
		dispatched: new Set(),
		mapOverValues: new Map(),
		freshInvokeSeqIds: new Set(),
		poolAdmissionReservations: new Map(),
	};
}
