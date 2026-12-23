import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	ConversationIdle,
	LiveDoc,
	ResetEntry,
	SessionFailed,
	UsageDoc,
	UserEntry,
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type ConversationWatch,
	type EntryId,
	type EntryRecord,
	type Extension,
	type Harness,
	type LiveState,
	type ModelRef,
	type Registry,
	type RunFailure,
	type RunFailureReason,
	type SettledSubmissionRecord,
	type SubmissionRecord,
	type ToolRegistration,
	type UsageState,
} from "@earendil-works/pi-durable";
import { actionUidKey } from "@surprisal/hyperchart/internal/core/action_uid";
import type { AgentEffect, AgentOutcome } from "@surprisal/hyperchart/internal/core/machine";
import type { SchemaRegistryLike as SchemaRegistry } from "@surprisal/hyperchart/internal/core/schema_registry";
import type { ActionUID } from "@surprisal/hyperchart/internal/core/types";
import { errorMessage } from "@surprisal/hyperchart/internal/utils/errors";
import type { HyperchartSessionMessageInfo } from "@surprisal/hyperchart/host";
import type { SessionTranscriptReadOptions } from "@surprisal/hyperchart/inspect";
import {
	buildRecoveryPrompt,
	buildResumePrompt,
	buildSessionPlan,
	buildTaskPrompt,
	checkEffectArtifacts,
	effectInvokeSeqId,
	evaluateAgentTurn,
	GenerationTracker,
	loadAgentDefinition,
	previewText,
	resolveReads,
	type AgentDefinition,
	type AgentExecutor,
	type EmitAgentOutcome,
	type SessionPlan,
} from "@surprisal/hyperchart/runtime";
import type { SessionProgressPatch, SessionProgressSink } from "@surprisal/hyperchart/sessions";
import {
	createInvocationExtension,
	FINISH_TOOL_NAME,
	findCapturedFinishInEntries,
	HyperchartDurableTasksExtension,
	INVOCATION_EXTENSION_PREFIX,
	isHyperchartInvocationExtension,
	type CompletionSink,
	type InvocationTarget,
} from "./finish.js";
import {
	durableSessionKey,
	isRegisteredDurableConversationId,
	lookupDurableConversationId,
	recordDurableConversationId,
	recordDurableConversationIdInTx,
} from "./sessions.js";
import { readAllConversationEntries, readDurableSessionTranscript, usageFromDurableState } from "./transcript.js";

export { buildSessionPlan, durableSessionKey };
export type { SessionPlan };

export type DurableSessionOverridesContext = Readonly<{
	invocationId: string;
	branchId: string;
	actionUid: ActionUID;
	agentName: string;
	declaredRole?: string;
	declaredToolset?: string;
}>;

export type DurableSessionOverrides = Readonly<{
	/** Concrete model for this invocation (`"provider/modelId"` or `ModelRef`). */
	model?: string | ModelRef;
	thinkingLevel?: ModelThinkingLevel;
	/** Concrete tool allowlist for this invocation; `finish` is always included. */
	tools?: readonly string[];
	/**
	 * Base extension selection for this invocation (replaces Harness default selection when passed
	 * as an array, or edits it when passed as `{ add, remove }`). The per-invocation `finish`
	 * extension is always added automatically.
	 */
	extensions?:
		| readonly (Extension | string)[]
		| Readonly<{ add?: readonly (Extension | string)[]; remove?: readonly (Extension | string)[] }>;
	/** Invocation-scoped context appended to the agent definition's system prompt. */
	appendSystemPrompt?: string;
	/** Custom Pi Durable tools registered only for this invocation. */
	customTools?: readonly ToolRegistration[];
	/** Constrain `finish` arguments using strict tool-call schemas on compatible providers. */
	strictFinish?: boolean;
	/** Top-level sampling parameters applied via `beforeProviderRequest`. */
	samplingParams?: Readonly<Record<string, unknown>>;
	/** Optional cap on tool rounds for this invocation's conversation. */
	maxTurns?: number;
	/** Optional working directory override for this invocation's `ExecutionEnv`. */
	cwd?: string;
}>;

export type DurableExecutorOptions = Readonly<{
	/** Host-owned (e.g. Pi Roam) or standalone Pi Durable Harness. */
	harness: Harness;
	/** Mutable Registry backing `harness`, used to install/uninstall per-invocation extensions. */
	registry: Registry;
	/**
	 * When `true`, `dispose()` closes `harness`. Leave `false` (default) when sharing a host
	 * Harness (such as Pi Roam's session Harness).
	 */
	ownsHarness?: boolean;
	/** Branch-isolated workspace used as the conversation `cwd`. */
	workDir: string;
	/** Repository/project directory that owns the run. */
	projectDir?: string;
	branchId: string;
	/** Directories searched for `<agent>.md` definitions. */
	definitionDirs?: string[];
	/** Optional custom agent definition loader (overrides `definitionDirs` filesystem lookup). */
	loadDefinition?: (name: string) => AgentDefinition | Promise<AgentDefinition>;
	defaultModel?: string | ModelRef;
	modelRoles?: Record<string, string>;
	toolsets?: Record<string, string[]>;
	/** Optional base extensions selected for every Hyperchart conversation. */
	baseExtensions?: readonly (Extension | string)[];
	/** Optional custom parser for `"provider/modelId"` strings. */
	parseModelRef?: (ref: string) => ModelRef;
	resolveSessionOverrides?: (
		context: DurableSessionOverridesContext,
	) => Promise<DurableSessionOverrides | undefined> | DurableSessionOverrides | undefined;
	sessionProgress?: SessionProgressSink;
	schemaRegistry?: SchemaRegistry;
}>;

type RunProgressState = {
	started: boolean;
	terminalWritten: boolean;
	cancelledClaimed: boolean;
};

type LiveInvocation = {
	conversation: Conversation;
	effect: AgentEffect;
	cwd: string;
	sink: CompletionSink;
	generation: number;
	invocationExtension: Extension;
	cancelWait: (reason?: unknown) => void;
	promptSubmitted: boolean;
	progressState: RunProgressState;
	watch?: ConversationWatch;
	detachProgress?: () => Promise<void>;
	abortPromise?: Promise<void>;
};

class AbortCleanupError extends Error {
	constructor(readonly cause: unknown) {
		super("Abort cleanup failed");
	}
}

type RunOptions = {
	sessionAttempt: number;
	resumePrompt?: string;
	resumeConversationId?: ConversationId;
};

type RunExecutionResult = Readonly<{
	outcome: AgentOutcome;
	progressStats?: SessionProgressPatch;
}>;

/** Parses `"provider/modelId"` into a Pi Durable `ModelRef`. */
export function parseModelRef(ref: string | ModelRef): ModelRef {
	if (typeof ref !== "string") {
		return ref;
	}
	const slash = ref.indexOf("/");
	if (slash <= 0 || slash === ref.length - 1) {
		throw new Error(`Invalid model reference '${ref}'; expected 'provider/modelId'`);
	}
	return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

function parseConversationId(value: string): ConversationId | undefined {
	const parsed = Number(value);
	return Number.isSafeInteger(parsed) && parsed > 0 ? (parsed as ConversationId) : undefined;
}

function formatModelRef(ref: string | ModelRef): string {
	return typeof ref === "string" ? ref : `${ref.provider}/${ref.modelId}`;
}

function workspaceContextNote(projectDir: string, branchWorkspace: string): string {
	if (projectDir === branchWorkspace) {
		return [
			`Project/repository directory: ${projectDir}`,
			`Branch workspace (current working directory): ${branchWorkspace}`,
			`Working directory: ${branchWorkspace}`,
		].join("\n");
	}
	return [
		`Project/repository directory: ${projectDir}`,
		`Branch workspace (current working directory): ${branchWorkspace}`,
		`Working directory: ${branchWorkspace}`,
		"The branch workspace is an isolated Hyperchart artifact workspace, not a checkout of the project repository. Do not assume project files are present in it. If the task requires project files, use the project/repository path explicitly; edits there are outside branch-workspace isolation.",
	].join("\n");
}

/**
 * Hyperchart `AgentExecutor` backed by `@earendil-works/pi-durable`.
 *
 * Each Hyperchart action invocation maps to a Pi Durable `Conversation` inside the supplied
 * `Harness` (either a shared Pi Roam Harness or a standalone Harness), keeping Hyperchart's
 * durable journal authoritative for workflow state while reusing Pi Durable's conversations,
 * tools, hooks, abort semantics, usage accounting, and persistence.
 */
export class PiDurableAgentExecutor implements AgentExecutor {
	private readonly live = new Map<string, LiveInvocation>();
	private readonly runs = new Map<string, Map<number, Promise<void>>>();
	private readonly cancellations = new Map<string, { generation: number; promise: Promise<void> }>();
	private readonly generations = new GenerationTracker();
	private readonly activeExtensions = new Set<Extension>();
	private disposed = false;
	private disposal: Promise<void> | undefined;

	constructor(private readonly options: DurableExecutorOptions) {
		// Fail fast if constructed on an already-closed or failed Harness without holding a listener.
		options.harness.subscribeClose(() => {})();
		// Ensure Hyperchart's durable afterTools task is registered on the Harness registry.
		if (options.registry.snapshot().extension(HyperchartDurableTasksExtension.name) === undefined) {
			options.registry.install(HyperchartDurableTasksExtension);
		}
	}

	start(effect: AgentEffect, emit: EmitAgentOutcome): void {
		if (this.disposed) {
			emit({
				kind: "failed",
				failure: { kind: "runtime", retryable: false, message: "Pi Durable agent executor is disposed" },
			});
			return;
		}
		const key = actionUidKey(effect.actionUid);
		const previous = this.cancelAction(effect.actionUid, true);
		const generation = this.generations.next(key);
		this.launch(
			key,
			generation,
			this.run(
				effect,
				emit,
				{
					sessionAttempt: effect.recovery?.restartAttempt ?? 0,
					...(effect.recovery !== undefined
						? { resumePrompt: buildRecoveryPrompt(effect) }
						: effect.resume === undefined
							? {}
							: {
									resumePrompt: effect.resume.message,
									...(effect.resume.session === undefined
										? {}
										: (() => {
												const parsed = parseConversationId(effect.resume.session);
												return parsed === undefined ? {} : { resumeConversationId: parsed };
											})()),
								}),
				},
				generation,
				previous,
			),
		);
	}

	async steer(actionKey: string, message: string): Promise<{ actionName: string; invokeSeqId: number } | undefined> {
		if (this.disposed) {
			return undefined;
		}
		const live = this.live.get(actionKey);
		const invokeSeqId = live === undefined ? undefined : effectInvokeSeqId(live.effect.id);
		if (live === undefined || !live.promptSubmitted || live.sink.captured !== undefined || invokeSeqId === undefined) {
			return undefined;
		}
		if (this.isStopped(actionKey, live.generation)) {
			return undefined;
		}
		try {
			await live.conversation.submit(
				{ type: "input", content: message, whenBusy: "steer", whenIdle: "reject" },
				BACKGROUND_CONTEXT,
			);
		} catch (error: unknown) {
			if (error instanceof ConversationIdle) {
				return undefined;
			}
			throw error;
		}
		return { actionName: live.effect.action.name, invokeSeqId };
	}

	async readTranscript(
		conversationId: ConversationId,
		options?: SessionTranscriptReadOptions,
	): Promise<HyperchartSessionMessageInfo[] | undefined> {
		return readDurableSessionTranscript(this.options.harness, conversationId, options, BACKGROUND_CONTEXT);
	}

	cancel(actionUid: ActionUID): Promise<void> {
		return this.cancelAction(actionUid, false);
	}

	async dispose(): Promise<void> {
		if (this.disposal !== undefined) {
			return this.disposal;
		}
		this.disposed = true;
		this.disposal = (async () => {
			for (const [key, runs] of this.runs) {
				for (const generation of runs.keys()) {
					this.generations.markCancelled(key, generation);
				}
			}
			const liveEntries = [...this.live.entries()];
			for (const [, entry] of liveEntries) {
				entry.progressState.cancelledClaimed = true;
			}
			const activeRuns = [...this.runs.values()].flatMap((byGeneration) => [...byGeneration.values()]);
			const activeCancellations = [...this.cancellations.values()].map((cancellation) => cancellation.promise);
			this.live.clear();

			const failures: unknown[] = [];
			const liveCleanups = liveEntries.map(async ([key, entry]) => {
				this.generations.markCancelled(key, entry.generation);
				entry.cancelWait(new Error("Executor disposed"));
				try {
					await entry.detachProgress?.();
				} catch (error) {
					failures.push(error);
				}
				await this.patchProgress(entry.effect, {
					status: "cancelled",
					completedAt: Date.now(),
					currentTool: undefined,
					currentToolArgs: undefined,
					currentToolStartedAt: undefined,
					currentText: undefined,
					currentReasoning: undefined,
				});
				entry.abortPromise ??= this.abortConversation(entry.conversation);
				await entry.abortPromise;
			});

			const results = await Promise.allSettled([...liveCleanups, ...activeRuns, ...activeCancellations]);
			for (const result of results) {
				if (result.status === "rejected") {
					failures.push(result.reason);
				}
			}
			for (const extension of this.activeExtensions) {
				this.uninstallIfCurrent(extension);
			}
			this.activeExtensions.clear();
			this.runs.clear();
			this.cancellations.clear();
			if (this.options.ownsHarness === true) {
				try {
					await this.options.harness.close(BACKGROUND_CONTEXT);
				} catch (error) {
					if (error instanceof SessionFailed || !isHarnessClosedError(error)) {
						failures.push(error);
					}
				}
				const end = await this.options.harness.closed;
				if (end.kind === "failed" && !failures.some((item) => item instanceof SessionFailed || item === end.error)) {
					failures.push(end.error);
				}
			}
			if (failures.length > 0) {
				throw new AggregateError(failures, "Failed to dispose Pi Durable agent executor cleanly");
			}
		})();
		return this.disposal;
	}

	private isCleanHarnessClose(error: unknown): boolean {
		if (error instanceof SessionFailed) {
			return false;
		}
		try {
			this.options.harness.subscribeClose(() => {})();
			return false;
		} catch (probe) {
			return !(probe instanceof SessionFailed);
		}
	}

	private async abortConversation(conversation: Conversation): Promise<void> {
		try {
			await conversation.abort(BACKGROUND_CONTEXT);
		} catch (error) {
			if (this.isCleanHarnessClose(error)) {
				return;
			}
			throw error;
		}
	}

	private async abortStoredConversation(durableKey: string, target?: InvocationTarget): Promise<void> {
		let mappedId: ConversationId | undefined;
		try {
			mappedId = await lookupDurableConversationId(this.options.harness, durableKey, BACKGROUND_CONTEXT);
		} catch (error) {
			if (this.isCleanHarnessClose(error)) {
				return;
			}
			throw error;
		}
		if (mappedId === undefined) {
			return;
		}
		let existing: Conversation | undefined;
		try {
			existing = await this.options.harness.conversation(mappedId, BACKGROUND_CONTEXT);
		} catch (error) {
			if (this.isCleanHarnessClose(error)) {
				return;
			}
			throw error;
		}
		if (existing === undefined) {
			return;
		}
		if (target !== undefined) {
			target.conversationId = existing.id;
		}
		await this.abortConversation(existing);
	}

	private uninstallIfCurrent(extension: Extension): void {
		if (this.options.registry.snapshot().extension(extension.name) === extension) {
			this.options.registry.uninstall(extension);
		}
	}

	private cancelAction(actionUid: ActionUID, superseded: boolean): Promise<void> {
		if (this.disposed) {
			return this.disposal ?? Promise.resolve();
		}
		const key = actionUidKey(actionUid);
		const generation = this.generations.current(key);
		if (generation === undefined) {
			return Promise.resolve();
		}
		const existing = this.cancellations.get(key);
		if (existing?.generation === generation) {
			return existing.promise;
		}
		if (!superseded) {
			this.generations.markCancelled(key, generation);
		}
		const live = this.live.get(key);
		if (live !== undefined) {
			this.live.delete(key);
			live.progressState.cancelledClaimed = true;
			live.cancelWait(new Error(superseded ? "Superseded" : "Cancelled"));
		}
		const run = this.runs.get(key)?.get(generation);
		const cancellation = (async () => {
			const failures: unknown[] = [];
			if (live !== undefined) {
				try {
					await live.detachProgress?.();
				} catch (error) {
					failures.push(error);
				}
				await this.patchProgress(live.effect, {
					status: "cancelled",
					completedAt: Date.now(),
					currentTool: undefined,
					currentToolArgs: undefined,
					currentToolStartedAt: undefined,
					currentText: undefined,
					currentReasoning: undefined,
				});
			}
			const abortWork: Promise<void>[] = [];
			if (live !== undefined) {
				if (live.abortPromise === undefined) {
					live.abortPromise = this.abortConversation(live.conversation);
				}
				abortWork.push(live.abortPromise);
			}
			const results = await Promise.allSettled([...abortWork, ...(run === undefined ? [] : [run])]);
			for (const result of results) {
				if (result.status === "rejected") {
					failures.push(result.reason);
				}
			}
			if (failures.length > 0) {
				throw new AggregateError(failures, "Failed to cancel Pi Durable agent action");
			}
		})();
		this.cancellations.set(key, { generation, promise: cancellation });
		const clearCancellation = () => {
			if (this.cancellations.get(key)?.promise === cancellation) {
				this.cancellations.delete(key);
			}
		};
		void cancellation.then(clearCancellation, clearCancellation);
		return cancellation;
	}

	private launch(key: string, generation: number, run: Promise<void>): void {
		const byGeneration = this.runs.get(key) ?? new Map<number, Promise<void>>();
		this.runs.set(key, byGeneration);
		const tracked = run.finally(() => {
			if (byGeneration.get(generation) === tracked) {
				byGeneration.delete(generation);
				if (byGeneration.size === 0 && this.runs.get(key) === byGeneration) {
					this.runs.delete(key);
				}
			}
		});
		byGeneration.set(generation, tracked);
		void tracked.catch(() => undefined);
	}

	private isStopped(key: string, generation: number): boolean {
		return this.disposed || this.generations.isCancelled(key, generation);
	}

	private async run(
		effect: AgentEffect,
		emit: EmitAgentOutcome,
		runOptions: RunOptions,
		generation: number,
		previous: Promise<void>,
	): Promise<void> {
		const key = actionUidKey(effect.actionUid);
		const progressState: RunProgressState = { started: false, terminalWritten: false, cancelledClaimed: false };
		let outcomeToEmit: AgentOutcome | undefined;
		try {
			try {
				const result = await this.executeRun(key, effect, runOptions, generation, previous, progressState);
				if (result === undefined || this.isStopped(key, generation)) {
					return;
				}
				await this.publishFinalProgress(effect, result.outcome, result.progressStats);
				if (this.isStopped(key, generation)) {
					return;
				}
				progressState.terminalWritten = true;
				outcomeToEmit = result.outcome;
			} catch (error: unknown) {
				if (error instanceof AbortCleanupError) {
					throw error.cause;
				}
				outcomeToEmit = await this.prepareRunFailure(key, generation, effect, error);
				if (outcomeToEmit !== undefined || !this.isStopped(key, generation)) {
					progressState.terminalWritten = true;
				}
			}
		} finally {
			if (
				progressState.started &&
				!progressState.terminalWritten &&
				!progressState.cancelledClaimed &&
				this.isStopped(key, generation)
			) {
				await this.patchProgress(effect, {
					status: "cancelled",
					completedAt: Date.now(),
					currentTool: undefined,
					currentToolArgs: undefined,
					currentToolStartedAt: undefined,
					currentText: undefined,
					currentReasoning: undefined,
				});
			}
		}
		if (outcomeToEmit === undefined || this.isStopped(key, generation)) {
			return;
		}
		try {
			emit(outcomeToEmit);
		} catch (error: unknown) {
			console.error("[PiDurableAgentExecutor] Unhandled error in emit callback:", error);
		}
	}

	private async executeRun(
		key: string,
		effect: AgentEffect,
		runOptions: RunOptions,
		generation: number,
		previous: Promise<void>,
		progressState: RunProgressState,
	): Promise<RunExecutionResult | undefined> {
		const durableKey = durableSessionKey(this.options.branchId, effect.sessionId);
		const sink: CompletionSink = { captured: undefined };
		const target: InvocationTarget = {};
		const waitCancel = withCancel(BACKGROUND_CONTEXT);
		let invocationExtension: Extension | undefined;
		let live: LiveInvocation | undefined;

		const installInvocationExtension = (overrides?: DurableSessionOverrides): Extension => {
			if (invocationExtension !== undefined) {
				return invocationExtension;
			}
			const created = createInvocationExtension({
				name: `${INVOCATION_EXTENSION_PREFIX}${durableKey}`,
				effect,
				sink,
				target,
				...(this.options.schemaRegistry === undefined ? {} : { schemaRegistry: this.options.schemaRegistry }),
				...(overrides?.customTools === undefined ? {} : { customTools: overrides.customTools }),
				...(overrides?.strictFinish === undefined ? {} : { strictFinish: overrides.strictFinish }),
				...(overrides?.samplingParams === undefined ? {} : { samplingParams: overrides.samplingParams }),
			});
			this.options.registry.install(created);
			this.activeExtensions.add(created);
			invocationExtension = created;
			return created;
		};

		const abortBeforeLive = async (openedConversation?: Conversation): Promise<void> => {
			try {
				if (openedConversation !== undefined) {
					await this.abortConversation(openedConversation);
				} else {
					await this.abortStoredConversation(durableKey, target);
				}
			} catch (error) {
				throw new AbortCleanupError(error);
			}
		};

		const abortStoredBestEffort = async (): Promise<void> => {
			try {
				await this.abortStoredConversation(durableKey, target);
			} catch (abortError) {
				console.error("[PiDurableAgentExecutor] Failed to abort stored conversation during setup failure:", abortError);
			}
		};

		try {
			try {
				await previous;
			} catch (error) {
				if (this.isStopped(key, generation)) {
					throw new AbortCleanupError(error);
				}
				throw error;
			}
			if (this.isStopped(key, generation)) {
				await abortBeforeLive();
				return undefined;
			}
			await this.patchProgress(effect, {
				actionName: effect.action.name,
				status: "starting",
				sessionAttempt: runOptions.sessionAttempt,
				turnCount: 0,
				toolCount: 0,
				completedAt: undefined,
				error: undefined,
				role: undefined,
				model: undefined,
				thinking: undefined,
				toolset: undefined,
				tools: undefined,
				currentTool: undefined,
				currentToolArgs: undefined,
				currentToolStartedAt: undefined,
				currentText: undefined,
				currentReasoning: undefined,
			});
			progressState.started = true;
			if (this.isStopped(key, generation)) {
				await abortBeforeLive();
				return undefined;
			}

			let definition: AgentDefinition;
			let reads: Awaited<ReturnType<typeof resolveReads>>;
			let plan: SessionPlan;
			let overrides: DurableSessionOverrides | undefined;
			let modelDisplay: string | undefined;
			let thinkingLevel: ModelThinkingLevel | undefined;
			let toolNames: string[] | undefined;
			let cwd: string;
			let agentChange: AgentChange;
			let opened: { conversation: Conversation; restored: boolean };
			let activeExtension: Extension;
			try {
				definition = await this.resolveDefinition(effect.action.name);
				if (this.isStopped(key, generation)) {
					await abortBeforeLive();
					return undefined;
				}
				reads = await resolveReads(effect, this.options.schemaRegistry);
				if (this.isStopped(key, generation)) {
					await abortBeforeLive();
					return undefined;
				}

				plan = buildSessionPlan(definition, effect, {
					...(this.options.defaultModel === undefined
						? {}
						: { defaultModel: formatModelRef(this.options.defaultModel) }),
					...(this.options.modelRoles === undefined ? {} : { modelRoles: this.options.modelRoles }),
					...(this.options.toolsets === undefined ? {} : { toolsets: this.options.toolsets }),
				});
				overrides = await this.options.resolveSessionOverrides?.({
					invocationId: effect.sessionId,
					branchId: this.options.branchId,
					actionUid: effect.actionUid,
					agentName: definition.name,
					...(definition.role === undefined ? {} : { declaredRole: definition.role }),
					...(definition.toolset === undefined ? {} : { declaredToolset: definition.toolset }),
				});
				if (this.isStopped(key, generation)) {
					if (overrides?.customTools !== undefined && overrides.customTools.length > 0) {
						try {
							installInvocationExtension(overrides);
						} catch (extError) {
							console.error(
								"[PiDurableAgentExecutor] Failed to install custom tools before aborting stopped invocation:",
								extError,
							);
						}
					}
					await abortBeforeLive();
					return undefined;
				}

				// Install invocationExtension right after overrides so any subsequent setup error
				// (parseModel, buildAgentChange, openOrCreateConversation) still allows parked custom
				// tools to run cancel() when aborting a restored conversation.
				activeExtension = installInvocationExtension(overrides);

				const modelInput = overrides?.model ?? plan.modelRef;
				const model = modelInput === undefined ? undefined : this.parseModel(modelInput);
				modelDisplay = modelInput === undefined ? undefined : formatModelRef(modelInput);
				thinkingLevel = (overrides?.thinkingLevel ?? plan.thinkingLevel) as ModelThinkingLevel | undefined;
				const requestedTools = overrides?.tools ?? plan.tools;
				toolNames = requestedTools === undefined ? undefined : [...new Set([...requestedTools, FINISH_TOOL_NAME])];
				cwd = overrides?.cwd ?? this.options.workDir;
				const instructions = [
					definition.systemPrompt,
					overrides?.appendSystemPrompt,
					workspaceContextNote(this.options.projectDir ?? this.options.workDir, cwd),
				]
					.filter((part): part is string => part !== undefined && part.trim().length > 0)
					.join("\n\n");

				agentChange = this.buildAgentChange(activeExtension, {
					...(model === undefined ? {} : { model }),
					...(thinkingLevel === undefined ? {} : { thinkingLevel }),
					instructions,
					cwd,
					...(overrides?.maxTurns === undefined ? {} : { maxTurns: overrides.maxTurns }),
					...(overrides?.extensions === undefined ? {} : { extensions: overrides.extensions }),
					...(toolNames === undefined ? {} : { toolNames }),
				});
				opened = await this.openOrCreateConversation(runOptions, durableKey, agentChange, target);
			} catch (error) {
				if (error instanceof AbortCleanupError) {
					throw error;
				}
				if (this.isStopped(key, generation)) {
					await abortBeforeLive();
					return undefined;
				}
				await abortStoredBestEffort();
				throw error;
			}
			if (this.isStopped(key, generation)) {
				await abortBeforeLive(opened.restored ? opened.conversation : undefined);
				return undefined;
			}
			const { conversation, restored } = opened;

			live = {
				conversation,
				effect,
				cwd,
				sink,
				generation,
				invocationExtension: activeExtension,
				cancelWait: waitCancel.cancel,
				promptSubmitted: false,
				progressState,
			};
			this.live.set(key, live);

			await this.patchProgress(effect, {
				actionName: definition.name,
				status: "running",
				sessionId: String(conversation.id),
				sessionAttempt: runOptions.sessionAttempt,
				...(definition.role === undefined ? {} : { role: definition.role }),
				...(modelDisplay === undefined ? {} : { model: modelDisplay }),
				...(thinkingLevel === undefined ? {} : { thinking: thinkingLevel }),
				...(definition.toolset === undefined ? {} : { toolset: definition.toolset }),
				...(toolNames === undefined ? {} : { tools: toolNames }),
			});
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			let existingSubmission: SubmissionRecord | undefined;
			let hasPriorInput = false;
			if (restored) {
				// 1. Abort any in-flight run on the restored conversation (abort() also awaits idle).
				// `target.conversationId` is already bound in openOrCreateConversation so custom tool
				// cancel() handlers run during abort().
				await conversation.abort(waitCancel.context);
				if (this.isStopped(key, generation)) {
					return undefined;
				}
				sink.captured = undefined;
				delete sink.rejection;

				// 2. Check whether this exact effect.id was already submitted and placed in the
				// transcript before a crash, and inspect transcript history to see whether any
				// initial prompt was actually delivered before the crash.
				existingSubmission = await this.options.harness.commit(
					(tx) => tx.submissionByRequest(conversation.id, effect.id),
					waitCancel.context,
				);
				if (this.isStopped(key, generation)) {
					return undefined;
				}
				const entries = await readAllConversationEntries(conversation, waitCancel.context);
				if (this.isStopped(key, generation)) {
					return undefined;
				}
				let lastReset = -1;
				for (let index = 0; index < entries.length; index += 1) {
					const entry = entries[index];
					if (entry !== undefined && ResetEntry.is(entry)) {
						lastReset = index;
					}
				}
				hasPriorInput = entries.slice(lastReset + 1).some((entry) => UserEntry.is(entry));

				if (
					existingSubmission !== undefined &&
					existingSubmission.type === "input" &&
					existingSubmission.entry !== undefined
				) {
					const captured = await findCapturedFinishInEntries(entries, effect, this.options.schemaRegistry);
					if (this.isStopped(key, generation)) {
						return undefined;
					}
					if (captured !== undefined) {
						sink.captured = captured;
						return await this.finishTurn(key, generation, live);
					}
				}

				// 3. Reconfigure the restored conversation for the new turn.
				await conversation.configure(agentChange, waitCancel.context);
				if (this.isStopped(key, generation)) {
					return undefined;
				}
			}

			live.detachProgress = await this.attachProgress(live, definition);
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			const prompt = hasPriorInput
				? (runOptions.resumePrompt ?? buildResumePrompt(effect))
				: [runOptions.resumePrompt, buildTaskPrompt(effect, reads)]
						.filter((part): part is string => part !== undefined)
						.join("\n\n");

			// Stamp requestId: effect.id on the first submission for this effect.id so crash
			// recovery can distinguish an already-submitted effect from a new nudge. If a prior
			// submission for effect.id already exists (crashed before finish committed), omit
			// requestId so Pi Durable admits a fresh retry turn instead of deduplicating against
			// the aborted submission.
			const submission = await conversation.submit(
				{
					type: "input",
					content: prompt,
					...(existingSubmission === undefined ? { requestId: effect.id } : {}),
				},
				waitCancel.context,
			);
			live.promptSubmitted = true;
			const settled = await submission.wait(waitCancel.context);
			live.promptSubmitted = false;
			await conversation.waitForIdle(waitCancel.context);
			if (this.isStopped(key, generation)) {
				return undefined;
			}
			return await this.finishTurn(key, generation, live, settled);
		} finally {
			waitCancel.cancel();
			if (live !== undefined) {
				live.promptSubmitted = false;
				if (this.live.get(key) === live) {
					this.live.delete(key);
				}
				await live.detachProgress?.().catch(() => undefined);
				if (this.isStopped(key, generation)) {
					// Keep the invocation extension installed until abort finishes so Pi Durable can
					// invoke cancel() on any parked custom tools before uninstalling.
					live.abortPromise ??= this.abortConversation(live.conversation);
					await live.abortPromise.catch(() => undefined);
				}
			}
			if (invocationExtension !== undefined && this.activeExtensions.delete(invocationExtension)) {
				this.uninstallIfCurrent(invocationExtension);
			}
		}
	}

	private async openOrCreateConversation(
		runOptions: RunOptions,
		durableKey: string,
		agentChange: AgentChange,
		target: InvocationTarget,
	): Promise<{ conversation: Conversation; restored: boolean }> {
		// 1. Always look up durableKey in HyperchartSessionsDoc first. Core mints a fresh sessionId
		// for every restart while preserving sessionId across nudges (including across mixed
		// general/validation scopes), so restarts naturally get a fresh durableKey while nudges and
		// crash/reopen replays find and restore the existing conversation.
		const mappedId = await lookupDurableConversationId(this.options.harness, durableKey, BACKGROUND_CONTEXT);
		if (mappedId !== undefined) {
			const existing = await this.options.harness.conversation(mappedId, BACKGROUND_CONTEXT);
			if (existing !== undefined) {
				target.conversationId = existing.id;
				return { conversation: existing, restored: true };
			}
		}

		// 2. Explicit resume/reentry targeting a specific existing conversation ID.
		// Only permit conversations registered in HyperchartSessionsDoc so a shared Harness
		// (e.g. Pi Roam) cannot have an unrelated user conversation hijacked and reconfigured.
		if (runOptions.resumeConversationId !== undefined) {
			const owned = await isRegisteredDurableConversationId(
				this.options.harness,
				runOptions.resumeConversationId,
				BACKGROUND_CONTEXT,
			);
			if (!owned) {
				throw new Error(
					`Refusing to resume Pi Durable conversation ${runOptions.resumeConversationId}: not registered in HyperchartSessionsDoc`,
				);
			}
			const existing = await this.options.harness.conversation(runOptions.resumeConversationId, BACKGROUND_CONTEXT);
			if (existing !== undefined) {
				target.conversationId = existing.id;
				await recordDurableConversationId(this.options.harness, durableKey, existing.id, BACKGROUND_CONTEXT);
				return { conversation: existing, restored: true };
			}
		}

		const conversation = await this.options.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: agentChange,
				init: async (tx, conversationId) => {
					target.conversationId = conversationId;
					await recordDurableConversationIdInTx(tx, durableKey, conversationId);
				},
			},
			BACKGROUND_CONTEXT,
		);
		return { conversation, restored: false };
	}

	private buildAgentChange(
		invocationExtension: Extension,
		config: {
			model?: ModelRef;
			thinkingLevel?: ModelThinkingLevel;
			instructions: string;
			cwd: string;
			maxTurns?: number;
			extensions?: DurableSessionOverrides["extensions"];
			toolNames?: readonly string[];
		},
	): AgentChange {
		const snapshot = this.options.registry.snapshot();
		const resolveExt = (item: Extension | string): Extension => {
			if (typeof item !== "string") {
				const found = snapshot.extension(item.name);
				if (found !== item) {
					throw new Error(
						found === undefined
							? `Pi Durable extension '${item.name}' is not installed in the Harness registry`
							: `Pi Durable extension '${item.name}' does not match the instance installed in the Harness registry`,
					);
				}
				return item;
			}
			const found = snapshot.extension(item);
			if (found === undefined) {
				throw new Error(`Pi Durable extension '${item}' is not installed in the Harness registry`);
			}
			return found;
		};

		let rawExtensions: Extension[];
		if (config.extensions !== undefined) {
			if (Array.isArray(config.extensions)) {
				rawExtensions = [...config.extensions.map(resolveExt), invocationExtension];
			} else {
				const spec = config.extensions as Readonly<{
					add?: readonly (Extension | string)[];
					remove?: readonly (Extension | string)[];
				}>;
				const removeSet = new Set((spec.remove ?? []).map((item) => resolveExt(item).name));
				const base = snapshot
					.installed()
					.filter((ext) => !isHyperchartInvocationExtension(ext) && !removeSet.has(ext.name));
				rawExtensions = [...base, ...(spec.add ?? []).map(resolveExt), invocationExtension];
			}
		} else if (this.options.baseExtensions !== undefined) {
			rawExtensions = [...this.options.baseExtensions.map(resolveExt), invocationExtension];
		} else {
			// Select an explicit array excluding sibling concurrent `hyperchart-invocation:*` extensions
			// so concurrent invocations sharing one Harness never see each other's `finish` schema.
			const base = snapshot.installed().filter((ext) => !isHyperchartInvocationExtension(ext));
			rawExtensions = [...base, invocationExtension];
		}
		// Always ensure Hyperchart's durable tasks extension is active on the conversation.
		if (!rawExtensions.some((ext) => ext.name === HyperchartDurableTasksExtension.name)) {
			rawExtensions.push(HyperchartDurableTasksExtension);
		}
		const extensions: AgentChange["extensions"] = rawExtensions;

		let tools: ToolRegistration[] | undefined;
		if (config.toolNames !== undefined) {
			const availableByName = new Map<string, ToolRegistration>();
			// Prefer invocationExtension's own tools (e.g. `finish` and customTools) first.
			for (const tool of invocationExtension.tools ?? []) {
				if (!availableByName.has(tool.name)) {
					availableByName.set(tool.name, tool);
				}
			}
			for (const ext of rawExtensions) {
				if (ext === invocationExtension) {
					continue;
				}
				for (const tool of ext.tools ?? []) {
					if (!availableByName.has(tool.name)) {
						availableByName.set(tool.name, tool);
					}
				}
			}
			const matched: ToolRegistration[] = [];
			const missing: string[] = [];
			const seen = new Set<string>();
			for (const name of config.toolNames) {
				if (seen.has(name)) {
					continue;
				}
				seen.add(name);
				const tool = availableByName.get(name);
				if (tool === undefined) {
					missing.push(name);
				} else {
					matched.push(tool);
				}
			}
			if (missing.length > 0) {
				throw new Error(`Unknown Pi Durable tool(s) in allowlist: ${missing.join(", ")}`);
			}
			tools = matched;
		}

		return {
			model: config.model ?? null,
			thinkingLevel: config.thinkingLevel ?? null,
			instructions: config.instructions,
			cwd: config.cwd,
			extensions,
			tools: tools ?? null,
			maxTurns: config.maxTurns ?? null,
		};
	}

	private async finishTurn(
		key: string,
		generation: number,
		live: LiveInvocation,
		settled?: SettledSubmissionRecord,
	): Promise<RunExecutionResult | undefined> {
		live.promptSubmitted = false;
		const [entries, liveDoc, usageDoc] = await Promise.all([
			readAllConversationEntries(live.conversation, BACKGROUND_CONTEXT),
			this.options.harness.snapshot(LiveDoc, live.conversation.id, BACKGROUND_CONTEXT),
			this.options.harness.snapshot(UsageDoc, live.conversation.id, BACKGROUND_CONTEXT),
		]);
		const activity = new ConversationActivityCounter();
		activity.record(entries);
		const usage = usageFromDurableState(usageDoc);
		const progressStats: SessionProgressPatch = {
			turnCount: activity.turnCount,
			toolCount: activity.toolCount,
			...(usage.totalTokens > 0 ? { tokenCount: usage.totalTokens } : {}),
		};
		if (this.isStopped(key, generation)) {
			return undefined;
		}
		let providerError: string | undefined;
		if (live.sink.captured === undefined) {
			if (settled?.status === "unanswered") {
				const classified = classifyUnansweredSubmission(settled, liveDoc, entries);
				if (classified.kind === "runtime") {
					return {
						outcome: {
							kind: "failed",
							failure: {
								kind: "runtime",
								retryable: classified.retryable,
								message: classified.message,
							},
						},
						progressStats,
					};
				}
				providerError = classified.message;
			} else if (live.sink.rejection === undefined) {
				providerError = lastAssistantErrorFromEntries(entries);
			}
		}
		const outcome = await evaluateAgentTurn({
			effect: live.effect,
			sink: live.sink,
			isCancelled: () => this.isStopped(key, generation),
			lastAssistantText: () => lastAssistantTextFromEntries(entries),
			lastAssistantError: () => providerError,
			checkArtifacts: () => checkEffectArtifacts(live.effect, live.cwd, this.options.schemaRegistry),
		});
		if (outcome === undefined) {
			return undefined;
		}
		return { outcome, progressStats };
	}

	private async attachProgress(live: LiveInvocation, definition: AgentDefinition): Promise<() => Promise<void>> {
		if (this.options.sessionProgress === undefined) {
			return async () => {};
		}
		const watchCancel = withCancel(BACKGROUND_CONTEXT);
		const initialEntries = await readAllConversationEntries(live.conversation, watchCancel.context);
		const watch = await live.conversation.watch(watchCancel.context);
		live.watch = watch;

		// Seed from the full transcript so counters stay exact even when a resumed/nudged
		// conversation already exceeds watch()'s sliding window (50 initial / 100 max entries).
		const activity = new ConversationActivityCounter();
		activity.record(initialEntries);

		let detached = false;
		let pendingPatch: Promise<void> = Promise.resolve();
		const publishView = (view: ConversationView) => {
			if (detached || this.isStopped(actionUidKey(live.effect.actionUid), live.generation)) {
				return;
			}
			const liveState = view.docs["pi.live"] as LiveState | undefined;
			const usageState = view.docs["pi.usage"] as UsageState | undefined;
			const usage = usageFromDurableState(usageState);
			activity.record(view.entries);
			const activeTool = liveState?.tools?.find((slot) => slot.status === "running" || slot.status === "pending");
			const partial = liveState?.generation?.message;
			const partialText = partial === undefined ? undefined : extractAssistantText(partial.content);
			const partialReasoning = partial === undefined ? undefined : extractAssistantThinking(partial.content);
			const lastText = lastAssistantTextFromEntries(view.entries);
			const patch: SessionProgressPatch = {
				actionName: definition.name,
				status: "running",
				turnCount: activity.turnCount,
				toolCount: activity.toolCount,
				...(usage.totalTokens > 0 ? { tokenCount: usage.totalTokens } : {}),
				currentTool: activeTool?.name,
				currentText: partialText === undefined ? undefined : previewText(partialText, 240),
				currentReasoning: partialReasoning === undefined ? undefined : previewText(partialReasoning, 240),
				...(lastText === undefined ? {} : { lastMessage: previewText(lastText, 240) }),
			};
			pendingPatch = pendingPatch.then(() => this.patchProgress(live.effect, patch));
		};

		publishView(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") {
				publishView(call.value);
			}
		});

		let detachPromise: Promise<void> | undefined;
		return () => {
			if (detachPromise === undefined) {
				detached = true;
				detachPromise = (async () => {
					watchCancel.cancel();
					await watch.stop().catch(() => undefined);
					await pendingPatch.catch(() => undefined);
				})();
			}
			return detachPromise;
		};
	}

	private async resolveDefinition(name: string): Promise<AgentDefinition> {
		if (this.options.loadDefinition !== undefined) {
			return this.options.loadDefinition(name);
		}
		if (this.options.definitionDirs !== undefined && this.options.definitionDirs.length > 0) {
			return loadAgentDefinition(name, this.options.definitionDirs);
		}
		return {
			name,
			systemPrompt: `You are the '${name}' Hyperchart agent.`,
		};
	}

	private parseModel(ref: string | ModelRef): ModelRef {
		if (typeof ref !== "string") {
			return ref;
		}
		return this.options.parseModelRef !== undefined ? this.options.parseModelRef(ref) : parseModelRef(ref);
	}

	private async publishFinalProgress(
		effect: AgentEffect,
		outcome: AgentOutcome,
		progressStats?: SessionProgressPatch,
	): Promise<void> {
		if (outcome.kind === "completed") {
			await this.patchProgress(effect, {
				...progressStats,
				status: outcome.event.type === "FAILED" ? "failed" : "completed",
				completedAt: Date.now(),
				currentTool: undefined,
				currentToolArgs: undefined,
				currentToolStartedAt: undefined,
				currentText: undefined,
				currentReasoning: undefined,
			});
			return;
		}
		await this.patchProgress(effect, {
			...progressStats,
			status: "failed",
			completedAt: Date.now(),
			error: outcome.failure.message,
			currentTool: undefined,
			currentToolArgs: undefined,
			currentToolStartedAt: undefined,
			currentText: undefined,
			currentReasoning: undefined,
		});
	}

	private async prepareRunFailure(
		key: string,
		generation: number,
		effect: AgentEffect,
		error: unknown,
	): Promise<AgentOutcome | undefined> {
		if (this.isStopped(key, generation)) {
			return undefined;
		}
		if (this.isCleanHarnessClose(error)) {
			await this.patchProgress(effect, {
				status: "cancelled",
				completedAt: Date.now(),
				currentTool: undefined,
				currentToolArgs: undefined,
				currentToolStartedAt: undefined,
				currentText: undefined,
				currentReasoning: undefined,
			});
			return undefined;
		}
		const message = errorMessage(error);
		await this.patchProgress(effect, {
			status: "failed",
			completedAt: Date.now(),
			error: message,
			currentTool: undefined,
			currentToolArgs: undefined,
			currentToolStartedAt: undefined,
			currentText: undefined,
			currentReasoning: undefined,
		});
		if (this.isStopped(key, generation)) {
			return undefined;
		}
		return {
			kind: "failed",
			failure: { kind: "runtime", retryable: false, message },
		};
	}

	private async patchProgress(effect: AgentEffect, patch: SessionProgressPatch): Promise<void> {
		if (this.options.sessionProgress === undefined) {
			return;
		}
		await this.options.sessionProgress
			.patchSessionProgress(effect.actionUid, effect.id, patch, this.options.branchId)
			.catch(() => {});
	}
}

function isHarnessClosedError(error: unknown): boolean {
	if (error instanceof SessionFailed) {
		return false;
	}
	return error instanceof Error && (error.message === "Harness is closed" || error.message === "Session is closed");
}

function lastAssistantTextFromEntries(entries: readonly EntryRecord[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry === undefined || !AssistantEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "assistant") {
			continue;
		}
		const text = extractAssistantText(message.content);
		if (text !== undefined) {
			return text;
		}
	}
	return undefined;
}

export type DurableRunFailureClassification =
	| Readonly<{ kind: "provider"; message: string }>
	| Readonly<{ kind: "runtime"; retryable: boolean; message: string }>;

const RUN_FAILURE_REASONS: ReadonlySet<string> = new Set<RunFailureReason>([
	"model_error",
	"no_model",
	"aborted",
	"reset",
	"faulted",
	"orphaned",
	"interrupted",
	"restart_limit",
	"nothing_to_answer",
	"turn_limit",
]);

function isRunFailureReason(reason: string): reason is RunFailureReason {
	return RUN_FAILURE_REASONS.has(reason);
}

/**
 * Classifies a Pi Durable `RunFailure` into a Hyperchart failure category using an exhaustive
 * switch over `RunFailureReason`.
 */
export function classifyDurableRunFailure(
	runFailure: Pick<RunFailure, "reason" | "detail">,
	fallbackModelError?: string,
): DurableRunFailureClassification {
	const detail = runFailure.detail;
	switch (runFailure.reason) {
		case "model_error":
			return {
				kind: "provider",
				message: detail ?? fallbackModelError ?? "Model request failed",
			};
		case "aborted":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run was aborted: ${detail}` : "Durable run was aborted",
			};
		case "reset":
			return {
				kind: "runtime",
				retryable: false,
				message: detail
					? `Durable conversation was reset before answering: ${detail}`
					: "Durable conversation was reset before answering",
			};
		case "turn_limit":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run reached turn limit (${detail})` : "Durable run reached turn limit",
			};
		case "no_model":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `No model available: ${detail}` : "No model is configured or available",
			};
		case "faulted":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run faulted: ${detail}` : "Durable run faulted",
			};
		case "orphaned":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run was orphaned (${detail})` : "Durable run was orphaned",
			};
		case "interrupted":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run was interrupted: ${detail}` : "Durable run was interrupted",
			};
		case "restart_limit":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run exceeded restart limit: ${detail}` : "Durable run exceeded restart limit",
			};
		case "nothing_to_answer":
			return {
				kind: "runtime",
				retryable: false,
				message: detail ? `Durable run had nothing to answer: ${detail}` : "Durable run had nothing to answer",
			};
		default: {
			const exhaustive: never = runFailure.reason;
			return {
				kind: "runtime",
				retryable: false,
				message: `Durable run ended with ${String(exhaustive)}`,
			};
		}
	}
}

function classifyUnansweredSubmission(
	settled: Extract<SettledSubmissionRecord, { status: "unanswered" }>,
	liveState: LiveState | undefined,
	entries: readonly EntryRecord[],
): DurableRunFailureClassification {
	const fallbackModelError = lastAssistantErrorFromEntries(entries);
	const runFailure = liveState?.runFailure;
	if (runFailure?.inputs.includes(settled.id)) {
		return classifyDurableRunFailure(runFailure, fallbackModelError);
	}
	const detail = typeof settled.detail === "string" ? settled.detail : undefined;
	if (isRunFailureReason(settled.reason)) {
		return classifyDurableRunFailure(
			detail === undefined ? { reason: settled.reason } : { reason: settled.reason, detail },
			fallbackModelError,
		);
	}
	return {
		kind: "runtime",
		retryable: false,
		message:
			detail === undefined
				? `Submission ended unanswered (${settled.reason})`
				: `Submission ended unanswered (${settled.reason}): ${detail}`,
	};
}

function lastAssistantErrorFromEntries(entries: readonly EntryRecord[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry === undefined || !AssistantEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "assistant") {
			continue;
		}
		if (message.stopReason === "error") {
			return message.errorMessage ?? "Model returned an error";
		}
		return undefined;
	}
	return undefined;
}

function countEntryToolCalls(entry: EntryRecord): number {
	const msg = entry.model?.[0];
	if (msg?.role !== "assistant" || !Array.isArray(msg.content)) {
		return 0;
	}
	return msg.content.filter((block) => block.type === "toolCall").length;
}

class ConversationActivityCounter {
	private readonly toolCallsByAssistantEntry = new Map<EntryId, number>();
	private toolCalls = 0;

	record(entries: readonly EntryRecord[]): void {
		for (const entry of entries) {
			if (!AssistantEntry.is(entry) || this.toolCallsByAssistantEntry.has(entry.id)) {
				continue;
			}
			const count = countEntryToolCalls(entry);
			this.toolCallsByAssistantEntry.set(entry.id, count);
			this.toolCalls += count;
		}
	}

	get turnCount(): number {
		return this.toolCallsByAssistantEntry.size;
	}

	get toolCount(): number {
		return this.toolCalls;
	}
}

function extractAssistantText(content: readonly { type: string; text?: string }[]): string | undefined {
	const text = content
		.filter((block): block is { type: "text"; text: string } => block.type === "text" && typeof block.text === "string")
		.map((block) => block.text)
		.join("\n")
		.trim();
	return text.length > 0 ? text : undefined;
}

function extractAssistantThinking(content: readonly { type: string; thinking?: string }[]): string | undefined {
	const text = content
		.filter(
			(block): block is { type: "thinking"; thinking: string } =>
				block.type === "thinking" && typeof block.thinking === "string",
		)
		.map((block) => block.thinking)
		.join("\n")
		.trim();
	return text.length > 0 ? text : undefined;
}
