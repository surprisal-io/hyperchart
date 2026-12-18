import type { HyperchartInspectValue } from "../core/inspect_ast.js";
import type { ChartArgumentAst, JsonSchema } from "../core/types.js";
import type { BranchListChunk, BranchListCursor, HistorySnapshot } from "../runtime/generic/log_store.js";

export type { HyperchartInspectRef, HyperchartInspectValue } from "../core/inspect_ast.js";

/** Canonical serializable launch metadata, including the normalized argument JSON Schema when declared. */
export type HyperchartLaunchArgumentInfo = ChartArgumentAst;

export interface HyperchartInfo {
	name: string;
	description: string;
	scope: "user" | "project";
	source?: string;
	definitionSource?: string;
	/** Launch-form metadata. Runtime argument values live on HyperchartRunInfo.args. */
	args?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
	states?: HyperchartStateInfo[];
	stateCount: number;
	updatedAt?: number;
}

export type HyperchartRunStatus = "running" | "completed" | "failed" | "paused" | "blocked";
export type HyperchartStateStatus =
	| "pending"
	| "waiting"
	| "running"
	| "done"
	| "failed"
	| "skipped"
	| "stale"
	| "unknown";
export type HyperchartStateType =
	| "agent"
	| "user"
	| "gate"
	| "waitFor"
	| "notify"
	| "script"
	| "tsImport"
	| "send"
	| "sendBatch"
	| "broadcast"
	| "call"
	| "callBatch"
	| "callAll"
	| "actor-declaration"
	| "actor-occurrence"
	| "receive"
	| "reply"
	| "map"
	| "parallel"
	| "compound"
	| "region"
	| "final";

export interface HyperchartUsageInfo {
	input?: number;
	output?: number;
	total?: number;
	cost?: number;
	cacheRead?: number;
	cacheWrite?: number;
}

export interface HyperchartRecoveryPolicyInfo {
	nudge: number;
	restart: number;
}

export interface HyperchartTransitionInfo {
	event: string;
	target: string;
	input?: Record<string, string>;
	taken?: boolean;
}

export type HyperchartIssueSeverity = "error" | "warning" | "info";
export type HyperchartIssueKind =
	| "run_failed"
	| "replay_warning"
	| "action_failed"
	| "validation_rejected"
	| "session_failed";
export type HyperchartIssueSource = "status" | "durable_log" | "session_progress";

export interface HyperchartIssueInfo {
	severity: HyperchartIssueSeverity;
	kind: HyperchartIssueKind;
	message: string;
	source: HyperchartIssueSource;
	stateId?: string;
	seqId?: number;
	timestamp?: number;
	payload?: unknown;
}

export interface HyperchartBranchInfo {
	id?: string;
	taskPreview?: string;
	agent?: string;
	issueCount?: number;
}

export interface HyperchartMapItemInfo {
	key: string;
	label: string;
	summary?: string;
	status?: HyperchartStateStatus;
	state?: string;
	value?: unknown;
	visits?: number[];
	issueCount?: number;
}

export interface HyperchartMapVisitInfo {
	visit: number;
	spawnSeqId: number;
	startedAt: number;
	instances: Record<string, unknown>;
}

export interface HyperchartSchemaInfo {
	schemaName?: string;
	schema?: Record<string, unknown>;
}

export interface HyperchartActorReplyContractInfo {
	kind: "void" | "single" | "named";
	schema?: HyperchartSchemaInfo;
	schemas?: Record<string, HyperchartSchemaInfo>;
}

export interface HyperchartActorMessageContractInfo {
	event: string;
	input: HyperchartSchemaInfo;
	reply: HyperchartActorReplyContractInfo;
}

export interface HyperchartActorMessageDefinitionInfo {
	kind: "send" | "sendBatch" | "broadcast" | "call" | "callBatch" | "callAll" | "receive" | "reply";
	to?: string;
	resolvedTo?: string;
	targetKind?: "actor" | "self";
	/** actorMap member key as authored: a literal key or a template preview. */
	key?: string;
	/** Excluded member for broadcast()/callAll(). */
	exclude?: string;
	event?: string;
	target?: string;
	payload?: {
		label: "input" | "inputs" | "output";
		source: string;
		value?: HyperchartInspectValue;
		schema?: HyperchartSchemaInfo;
	};
	contracts?: HyperchartActorMessageContractInfo[];
}

export interface HyperchartActorDeclarationInfo {
	kind: "actor" | "actorPool" | "actorMap";
	declarationPath: string;
	ownerPath?: string;
	definitionSource?: string;
	inputSchema: HyperchartSchemaInfo;
	/** Concrete configured placement value/expression; runtime occurrences expose their resolved input separately. */
	inputValue: unknown;
	/** Authored source of inputValue; for actorMap it is the member key → input record. */
	inputSource?: string;
	protocol: HyperchartActorMessageContractInfo[];
	initialReceive: string;
	concurrency?: number;
}

export type HyperchartActorMessageStatus = "queued" | "accepted" | "replied" | "settled" | "failed" | "cancelled";

export interface HyperchartActorMessageBatchInfo {
	occurrencePath: string;
	enqueueSeqId: number;
	enqueuedAt: number;
	messages: HyperchartActorMessageInfo[];
}

export interface HyperchartActorMessageInfo {
	messageId: string;
	actorOccurrencePath?: string;
	actorLogicalPath?: string;
	actorGeneration?: number;
	event: string;
	input?: unknown;
	producerVisit: string;
	callId?: string;
	batchIndex?: number;
	status: HyperchartActorMessageStatus;
	receiveState?: string;
	replyState?: string;
	acceptedAt?: number;
	repliedAt?: number;
	replyEvent?: string;
	replyOutput?: unknown;
	workerIndex?: number;
	workerOccurrencePath?: string;
	replySchema?: HyperchartSchemaInfo;
	validation?: "pending" | "valid" | "invalid";
}

export interface HyperchartActorSentMessageInfo {
	messageId: string;
	/** Durable enqueue coordinate used to place messaging actions in execution chronology. */
	enqueueSeqId: number;
	enqueuedAt: number;
	producerVisit: number;
	batchIndex: number;
	input?: unknown;
	status: HyperchartActorMessageStatus;
	/** Concrete durable actor instance that received this message. */
	targetOccurrencePath: string;
	targetLogicalPath: string;
	targetGeneration: number;
}

export interface HyperchartActorMailboxInfo {
	totalCount: number;
	head?: HyperchartActorMessageInfo;
	entries?: HyperchartActorMessageInfo[];
}

export interface HyperchartActorMailboxInstanceInfo {
	occurrencePath: string;
	generation: number;
	status: "idle" | "busy" | "closing" | "draining" | "stopped" | "failed" | "cancelled";
	mailbox: HyperchartActorMailboxInfo;
	messageHistory?: HyperchartActorMessageInfo[];
	currentMessage?: HyperchartActorMessageInfo;
}

export interface HyperchartActorInternalGenerationInfo {
	occurrencePath: string;
	logicalPath: string;
	generation: number;
	actorStatus: "idle" | "busy" | "closing" | "draining" | "stopped" | "failed" | "cancelled";
	stateStatus: HyperchartStateStatus;
	visitHistory?: HyperchartVisitInfo[];
	actorMessageHistory?: HyperchartActorMessageInfo[];
	actorMessages?: HyperchartActorSentMessageInfo[];
}

export interface HyperchartActorPoolWorkerInfo {
	index: number;
	occurrencePath: string;
	currentState: string;
	/** Canonical worker-template state used by Inspector navigation. */
	currentStateId: string;
	status: "idle" | "busy" | "draining" | "stopped" | "failed" | "cancelled";
	currentMessage?: HyperchartActorMessageInfo;
	messageHistory?: HyperchartActorMessageInfo[];
	visits?: number;
	visitHistory?: HyperchartVisitInfo[];
	session?: HyperchartAgentSessionInfo;
	results?: ReadonlyArray<{ state: string; value: unknown }>;
}

export interface HyperchartActorBatchCallInfo {
	callId: string;
	callerState: string;
	status: "enqueued" | "accepted" | "partial";
	messageIds: readonly string[];
	items: ReadonlyArray<
		Pick<HyperchartActorMessageInfo, "messageId" | "batchIndex" | "status" | "workerIndex" | "workerOccurrencePath">
	>;
	settled: number;
	total: number;
}

export interface HyperchartActorOccurrenceInfo {
	kind: "actor" | "actorPool" | "actorMap";
	declarationPath: string;
	ownerPath?: string;
	/** Durable concrete occurrence path for the latest generation. */
	occurrencePath: string;
	/** Stable logical placement path used by Inspector navigation. */
	logicalPath?: string;
	generation: number;
	/** Durable actor generations projected through the standard visit-history model. */
	generationHistory?: HyperchartVisitInfo[];
	input: unknown;
	status: "idle" | "busy" | "closing" | "draining" | "stopped" | "failed" | "cancelled";
	currentState: string;
	concurrency?: number;
	activeCount?: number;
	idleCount?: number;
	workers?: HyperchartActorPoolWorkerInfo[];
	batchCalls?: HyperchartActorBatchCallInfo[];
	mailbox: HyperchartActorMailboxInfo;
	/** Per-generation mailbox and processed-message histories, oldest generation first. */
	mailboxInstances: HyperchartActorMailboxInstanceInfo[];
	/** Settled messages from this logical actor placement across all generations. */
	messageHistory?: HyperchartActorMessageInfo[];
	currentMessage?: HyperchartActorMessageInfo;
	pendingCaller?: { callId: string; state: string; waitReason: "enqueue" | "accept" | "reply" };
	drain?: { queued: number; current: number; settled: number };
}

export interface HyperchartArtifactInfo {
	rollback?: boolean;
	ifMissing?: "empty";
	sourceArtifact?: string;
	name: string;
	path?: string;
	schema?: HyperchartSchemaInfo;
	/** Producer state when presented as a referenced read contract. */
	sourceState?: string;
	readKind?: "artifact" | "join";
}

export interface HyperchartEnvInfo {
	name: string;
	type: string;
	value?: string;
	schema?: HyperchartSchemaInfo;
}

export type HyperchartGuardInfo =
	| {
			kind: "script";
			command: string;
			args?: string[];
			env?: HyperchartEnvInfo[];
			artifacts?: HyperchartArtifactInfo[];
			reply?: HyperchartSchemaInfo;
	  }
	| {
			kind: "tsImport";
			module: string;
			export: string;
			env?: HyperchartEnvInfo[];
	  };

export interface HyperchartInputInfo {
	name: string;
	schema?: HyperchartSchemaInfo;
	required?: boolean;
	defaulted?: boolean;
	preview?: string;
}

export interface HyperchartRefInfo {
	currentVersion?: string[];
	arg?: string[];
	result?: string[];
	artifact?: string[];
	input?: string[];
	event?: string[];
	visit?: string[];
	key?: string[];
	item?: string[];
	actorInput?: string[];
	actorKey?: string[];
	messageInput?: string[];
}

export interface HyperchartOnReenterInfo {
	mode: "restart" | "resume";
	messagePreview?: string;
	refs?: HyperchartRefInfo;
}

export type HyperchartInspectMode = "static" | "run";

export interface HyperchartValidationInfo {
	latestRejectedReason?: string;
}

export interface HyperchartRenderedArtifactInfo {
	name?: string;
	sourceState?: string;
	readKind?: "artifact" | "join";
	path: string;
	select?: string;
	schema?: HyperchartSchemaInfo;
}

export type HyperchartVisitInvocationInfo =
	| {
			kind: "agent";
			/** Agent, model, and thinking resolved for this visit; dynamic agent() templates differ per visit. */
			agent?: string;
			model?: string;
			thinking?: string;
			task?: string;
			resumeMessage?: string;
			reads?: HyperchartRenderedArtifactInfo[];
			artifacts?: HyperchartRenderedArtifactInfo[];
	  }
	| {
			kind: "script";
			command: string;
			args: string[];
			env?: Record<string, unknown>;
			artifacts?: HyperchartRenderedArtifactInfo[];
	  }
	| {
			kind: "tsImport";
			module: string;
			export: string;
			params?: Record<string, unknown>;
			artifacts?: HyperchartRenderedArtifactInfo[];
	  }
	| { kind: "user"; prompt: string }
	| { kind: "gate"; event: string; payload?: unknown }
	| { kind: "waitFor"; endpoint: string; event: string }
	| { kind: "notify"; endpoint: string; event: string; payload?: unknown }
	| { kind: "actor" };

/** Immutable revision of a deliverable accepted with a completion: rendered path plus content pin. */
export interface HyperchartArtifactPinInfo {
	path: string;
	hash: string;
	size: number;
}

export interface HyperchartVisitInfo {
	visit: number;
	invokeSeqId: number;
	/** Durable branch that originally appended this invocation; inherited visits retain their ancestor branch. */
	originBranchId?: string;
	startedAt: number;
	endedAt?: number;
	status: "running" | "done" | "failed" | "cancelled" | "unknown";
	/** Record-only recovery: invocation is recorded, not rendered; runtime derivations are unavailable. */
	replayWarning?: string;
	completedEvent?: string;
	/** Reply payload carried by the completion event that was accepted for this visit. */
	completedOutput?: unknown;
	/** Durable domain facts appended atomically after this visit's accepted completion, in journal order. */
	emits?: Array<{ seqId: number; event: string; payload: unknown }>;
	endedReason?: "timed_out" | "scope_exit";
	validationAttempts?: number;
	/** Resolved visit input. Durable phase provenance is preferred when present; old logs fall back to replay-derived input. */
	inputs?: Record<string, unknown>;
	mapItem?: { key: string; value?: unknown };
	/** Pinned revisions recorded on this visit's accepted completion; absent when unpinned. */
	artifactPins?: HyperchartArtifactPinInfo[];
	invocation: HyperchartVisitInvocationInfo;
	/** Agent session associated with this durable visit, when the action is an agent. */
	session?: HyperchartAgentSessionInfo;
}

export interface HyperchartSessionMessageInfo {
	id: string;
	role: "user" | "assistant" | "reasoning" | "tool" | "system";
	text?: string;
	toolName?: string;
	toolCallId?: string;
	toolInput?: string;
	toolOutput?: string;
	toolStatus?: "running" | "completed" | "error";
	isError?: boolean;
	timestamp?: number;
}

export interface HyperchartAgentSessionInfo {
	actionKey: string;
	agent?: string;
	status: string;
	startedAt?: number;
	lastActivityAt?: number;
	role?: string;
	model?: string;
	thinking?: string;
	toolset?: string;
	tools?: string[];
	turnCount?: number;
	toolCount?: number;
	tokenCount?: number;
	currentTool?: string;
	currentToolArgs?: string;
	currentText?: string;
	currentReasoning?: string;
	lastMessage?: string;
	error?: string;
	messages?: HyperchartSessionMessageInfo[];
}

export interface HyperchartStateRuntimeSummary {
	status: HyperchartStateStatus;
	visitCount: number;
	latestVisit?: Pick<HyperchartVisitInfo, "visit" | "invokeSeqId" | "startedAt" | "endedAt" | "status">;
	activeSession?: Omit<HyperchartAgentSessionInfo, "messages">;
	usage?: HyperchartUsageInfo;
	issueCount: number;
	actorMessageCount: number;
	mapVisitCount?: number;
	hasOlderRuntime: boolean;
}

export interface HyperchartActorGenerationInfo {
	logicalOccurrence: string;
	occurrencePath: string;
	generation: number;
	createdSeqId: number;
	createdAt: number;
}

export interface HyperchartRecordInfo {
	seqId: number;
	parentId: number | null;
	branchId: string;
	type: string;
	timestamp: number;
	record: unknown;
	/** Present for invoke records when readRecords requests batched action-visit hydration. */
	actionVisit?: HyperchartVisitInfo;
}

export interface HyperchartStateInfo {
	id: string;
	/** Inspector-only lexical hierarchy. Unlike id parsing, this also supports synthetic occurrence nodes. */
	scopeParentId?: string;
	/** Durable machine state represented by a synthetic inspector node. */
	runtimeStatePath?: string;
	actorInternal?: {
		declarationPath: string;
		localState: string;
		occurrencePath?: string;
		logicalOccurrencePath?: string;
		generation?: number;
		generations?: HyperchartActorInternalGenerationInfo[];
	};
	type?: HyperchartStateType;
	initial?: boolean;
	agent?: string;
	agentDescription?: string;
	definitionSource?: string;
	status: HyperchartStateStatus;
	/** Bounded overview only; elapsed rows are loaded through HyperchartInspectorDataSource. */
	runtimeSummary?: HyperchartStateRuntimeSummary;
	startedAt?: number;
	endedAt?: number;
	role?: string;
	model?: string;
	resolvedModel?: string;
	thinking?: string;
	toolset?: string;
	resolvedTools?: string[];
	agentDefinitionUnavailable?: boolean;
	usage?: HyperchartUsageInfo;
	reads?: string[];
	readArtifacts?: HyperchartArtifactInfo[];
	completedEvent?: string;
	transitions?: HyperchartTransitionInfo[];
	inputs?: HyperchartInputInfo[];
	onReenter?: HyperchartOnReenterInfo;
	reentry?: HyperchartOnReenterInfo;
	refs?: HyperchartRefInfo;
	join?: "all" | "any";
	final?: boolean;
	taskPreview?: string;
	taskPrompt?: string;
	commandPreview?: string;
	module?: string;
	export?: string;
	artifacts?: HyperchartArtifactInfo[];
	replySchema?: HyperchartSchemaInfo;
	emits?: Array<{ event: string; payload: HyperchartInspectValue; schema?: JsonSchema }>;
	gateEvent?: string;
	gatePayload?: HyperchartInspectValue;
	completion?: { endpoint: string; event: string; schema?: JsonSchema; payload?: HyperchartInspectValue };
	/** Latest accepted notification, projected from its durable completion/notified fact. */
	completionPublication?: { seqId: number; timestamp: number; endpoint: string; event: string; payload: unknown };
	env?: HyperchartEnvInfo[];
	validationPolicy?: { guard: HyperchartGuardInfo; onFail: HyperchartRecoveryPolicyInfo };
	onFail?: HyperchartRecoveryPolicyInfo;
	tools?: string[];
	concurrency?: number;
	mapConfig?: {
		over?: string;
		overSchema?: HyperchartSchemaInfo;
		as?: string;
		items?: HyperchartMapItemInfo[];
		visitHistory?: HyperchartMapVisitInfo[];
	};
	mapKey?: string;
	mapItemLabel?: string;
	parallelConfig?: { branches?: HyperchartBranchInfo[]; count?: number };
	subProgress?: { done: number; total: number; running: number; failed: number; waiting?: number; stale?: number };
	attempts?: number;
	validationAttempts?: number;
	validation?: HyperchartValidationInfo;
	visits?: number;
	visitHistory?: HyperchartVisitInfo[];
	issues?: HyperchartIssueInfo[];
	session?: HyperchartAgentSessionInfo;
	actorDeclaration?: HyperchartActorDeclarationInfo;
	actorOccurrence?: HyperchartActorOccurrenceInfo;
	/** Durable messages accepted or replied through this exact actor-internal state. */
	actorMessageHistory?: HyperchartActorMessageInfo[];
	finalConfig?: {
		outcome: "complete" | "failed";
		notify?: { prompt?: string; artifacts?: HyperchartArtifactInfo[]; scope?: string };
	};
	actorMessageDefinition?: HyperchartActorMessageDefinitionInfo;
	actorMessageLink?: {
		kind: "send" | "sendBatch" | "broadcast" | "call" | "callBatch" | "callAll" | "reply";
		to: string;
		event?: string;
		self?: true;
		/** actorMap member key as authored: a literal key or a template preview. */
		key?: string;
		/** Excluded member for broadcast()/callAll(). */
		exclude?: string;
		pending?: boolean;
		messages?: HyperchartActorSentMessageInfo[];
	};
}

export interface HyperchartRunOverview {
	run: HyperchartRunInfo;
	branchCount: number;
	initialBranches: BranchListChunk;
	snapshot: HistorySnapshot;
}

export interface HyperchartRunInfo {
	runId: string;
	chartName: string;
	/** Non-durable branch selected for this snapshot. */
	branchId?: string;
	/** Immutable history coordinate used by lazy inspector detail requests. */
	historySnapshot?: HistorySnapshot;
	/** Durable named heads and full immutable tree metadata for branch navigation. */
	branches?: Array<{ branchId: string; headSeqId: number | null; name?: string; reason?: string }>;
	branchCount?: number;
	branchListNext?: BranchListCursor;
	recordTree?: Array<{ seqId: number; parentId: number | null; branchId: string; type: string; timestamp: number }>;
	/** Dynamic operational branches of the live runner, which may differ from the selected view. */
	runnerBranchIds?: string[];
	originSessionId?: string;
	mode?: HyperchartInspectMode;
	/** Current definition only: this snapshot cannot be projected with the supplied chart. */
	replayIncompatibility?: { seqId: number; stateId?: string; message: string };
	definitionSource?: string;
	description?: string;
	status: HyperchartRunStatus;
	/** Repository/project directory that owns the run. */
	cwd: string;
	/** Isolated workspace used as the selected branch's action cwd. */
	branchWorkspace?: string;
	createdAt: number;
	updatedAt: number;
	pid?: number;
	detached?: boolean;
	/** Definition-owned launch metadata, when declared by the chart. */
	launchArgs?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
	/** Concrete values used by this run (empty for static inspection). */
	args: Record<string, unknown>;
	states: HyperchartStateInfo[];
	stateCount: number;
	actorDeclarations?: HyperchartActorDeclarationInfo[];
	actorOccurrences?: HyperchartActorOccurrenceInfo[];
	finalOutput?: string;
	totalUsage?: HyperchartUsageInfo;
	issues?: HyperchartIssueInfo[];
}
