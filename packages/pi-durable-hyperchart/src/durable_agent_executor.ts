import { BACKGROUND_CONTEXT, withCancel, type Context } from "@earendil-works/chord/context";
import type { JsonValue } from "@earendil-works/chord/json";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	AgentDoc,
	configure,
	ConversationIdle,
	LiveDoc,
	ResetEntry,
	SessionFailed,
	UsageDoc,
	UserEntry,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type EntryId,
	type EntryRecord,
	type Extension,
	type Harness,
	type JsonObject,
	type LiveState,
	type ModelRef,
	type RunFailure,
	type RunFailureReason,
	type SettledSubmissionRecord,
	type SubmissionRecord,
	type Tx,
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
	buildFinishSchema,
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
	FINISH_TOOL_NAME,
	HyperchartExtension,
	HyperchartInvocationDoc,
	isHyperchartFinishTool,
	readFinishOutcome,
	type FinishReadOutcome,
	type HyperchartInvocationState,
} from "./finish.js";
import {
	durableSessionKey,
	isRegisteredDurableConversationId,
	lookupDurableConversationId,
	recordDurableConversationIdInTx,
	writeHyperchartInvocationInTx,
} from "./sessions.js";
import {
	ConversationActivityCounter,
	extractAssistantThinking,
	extractModelText,
	lastAssistantErrorFromEntries,
	lastAssistantTextFromEntries,
	readAllConversationEntries,
	readDurableSessionTranscript,
	usageFromDurableState,
} from "./transcript.js";

export { buildSessionPlan };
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
	model?: string | ModelRef;
	thinkingLevel?: ModelThinkingLevel;
	tools?: readonly string[];
	extensions?:
		| readonly (Extension | string)[]
		| Readonly<{ add?: readonly (Extension | string)[]; remove?: readonly (Extension | string)[] }>;
	cwd?: string;
	appendSystemPrompt?: string;
	maxTurns?: number;
	strictFinish?: boolean;
	samplingParams?: Readonly<Record<string, JsonValue>>;
}>;

export type DurableExecutorOptions = Readonly<{
	harness: Harness;
	ownsHarness?: boolean;
	workDir: string;
	projectDir?: string;
	branchId: string;
	definitionDirs?: readonly string[];
	loadDefinition?: (name: string) => Promise<AgentDefinition> | AgentDefinition;
	defaultModel?: string | ModelRef;
	modelRoles?: Readonly<Record<string, string>>;
	toolsets?: Readonly<Record<string, readonly string[]>>;
	baseExtensions?: readonly (Extension | string)[];
	resolveSessionOverrides?: (
		context: DurableSessionOverridesContext,
	) => Promise<DurableSessionOverrides | undefined> | DurableSessionOverrides | undefined;
	sessionProgress?: SessionProgressSink;
	schemaRegistry?: SchemaRegistry;
}>;

type RunProgressState = {
	started: boolean;
	terminalWritten: boolean;
};

type LiveInvocation = {
	conversation: Conversation;
	effect: AgentEffect;
	cwd: string;
	strictFinish: boolean;
	generation: number;
	cancelWait: (reason?: unknown) => void;
	promptSubmitted: boolean;
	detachProgress?: () => Promise<void>;
	abortPromise?: Promise<void>;
};

type RunOptions = {
	sessionAttempt: number;
	resumePrompt?: string;
	resumeConversationId?: ConversationId;
};

type RunExecutionResult = Readonly<{
	outcome: AgentOutcome;
	progressStats?: SessionProgressPatch;
}>;

type ConversationAgentConfig = Readonly<{
	model?: ModelRef;
	thinkingLevel?: ModelThinkingLevel;
	instructions: string;
	cwd: string;
	maxTurns?: number;
	extensions?: DurableSessionOverrides["extensions"];
	toolNames?: readonly string[];
}>;

type InvocationSpec = Readonly<{
	definition: AgentDefinition;
	reads: Awaited<ReturnType<typeof resolveReads>>;
	modelDisplay?: string;
	thinkingLevel?: ModelThinkingLevel;
	toolNames?: readonly string[];
	cwd: string;
	strictFinish: boolean;
	agentConfig: ConversationAgentConfig;
	invocationState: HyperchartInvocationState;
}>;

export function parseModelRef(ref: string): ModelRef {
	const slash = ref.indexOf("/");
	if (slash <= 0 || slash === ref.length - 1) {
		throw new Error(`Invalid model reference '${ref}': expected 'provider/modelId'`);
	}
	return { provider: ref.slice(0, slash), modelId: ref.slice(slash + 1) };
}

function formatModelRef(ref: string | ModelRef): string {
	return typeof ref === "string" ? ref : `${ref.provider}/${ref.modelId}`;
}

function parseConversationId(session: string): ConversationId | undefined {
	if (!/^[1-9]\d*$/.test(session)) {
		return undefined;
	}
	const parsed = Number(session);
	if (!Number.isSafeInteger(parsed) || parsed <= 0) {
		return undefined;
	}
	return parsed as ConversationId;
}

function extensionName(item: Extension | string): string {
	return typeof item === "string" ? item : item.name;
}

function workspaceContextNote(projectDir: string, workDir: string): string {
	if (workDir === projectDir) {
		return `Workspace directory: ${workDir}\nAll relative read and artifact paths resolve against this directory.`;
	}
	return [
		`Workspace directory: ${workDir}`,
		`Project directory: ${projectDir}`,
		"Relative read and artifact paths resolve against the workspace directory.",
	].join("\n");
}

export class PiDurableAgentExecutor implements AgentExecutor {
	private readonly live = new Map<string, LiveInvocation>();
	private readonly runs = new Map<string, Map<number, Promise<void>>>();
	private readonly cancellations = new Map<string, { generation: number; promise: Promise<void> }>();
	private readonly generations = new GenerationTracker();
	private disposed = false;
	private disposal: Promise<void> | undefined;

	constructor(private readonly options: DurableExecutorOptions) {
		// Fail fast on an already-closed/failed Harness without holding a listener.
		options.harness.subscribeClose(() => {})();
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

	async steer(target: string, message: string): Promise<{ actionName: string; invokeSeqId?: number } | undefined> {
		const live = this.live.get(target);
		if (live === undefined || !live.promptSubmitted) {
			return undefined;
		}
		let admitted = false;
		try {
			admitted = await live.conversation.commit(async (tx) => {
				const liveState = await tx.doc(LiveDoc, live.conversation.id);
				const hasFinishInTools = liveState.tools?.some((slot) => slot.name === FINISH_TOOL_NAME) === true;
				const hasFinishInGeneration =
					liveState.generation?.message?.content?.some(
						(block) => block.type === "toolCall" && block.name === FINISH_TOOL_NAME,
					) === true;
				if (hasFinishInTools || hasFinishInGeneration) {
					return false;
				}
				await live.conversation.admit(tx, {
					type: "input",
					content: message,
					whenBusy: "steer",
					whenIdle: "reject",
				});
				return true;
			}, BACKGROUND_CONTEXT);
		} catch (error) {
			if (error instanceof ConversationIdle) {
				return undefined;
			}
			throw error;
		}
		if (!admitted) {
			return undefined;
		}
		const invokeSeqId = effectInvokeSeqId(live.effect.id);
		return {
			actionName: live.effect.action.name,
			...(invokeSeqId === undefined ? {} : { invokeSeqId }),
		};
	}

	readTranscript(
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
				entry.abortPromise ??= this.abortConversation(entry.conversation);
				await entry.abortPromise;
			});

			const results = await Promise.allSettled([...liveCleanups, ...activeRuns, ...activeCancellations]);
			for (const result of results) {
				if (result.status === "rejected") {
					failures.push(result.reason);
				}
			}
			this.runs.clear();
			this.cancellations.clear();
			if (this.options.ownsHarness === true) {
				try {
					await this.options.harness.close(BACKGROUND_CONTEXT);
				} catch (error) {
					if (!this.isCleanHarnessClose(error)) {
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
			live.cancelWait(new Error(superseded ? "Superseded" : "Cancelled"));
		}
		const run = this.runs.get(key)?.get(generation);
		const cancellation = (async () => {
			const failures: unknown[] = [];
			const abortWork: Promise<void>[] = [];
			if (live !== undefined) {
				try {
					await live.detachProgress?.();
				} catch (error) {
					failures.push(error);
				}
				live.abortPromise ??= this.abortConversation(live.conversation);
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
		const progressState: RunProgressState = { started: false, terminalWritten: false };
		let outcomeToEmit: AgentOutcome | undefined;
		try {
			let previousFailed = false;
			try {
				await previous;
			} catch (error: unknown) {
				if (this.isStopped(key, generation)) {
					throw error;
				}
				previousFailed = true;
				outcomeToEmit = await this.prepareRunFailure(key, generation, effect, error);
				if (outcomeToEmit !== undefined || !this.isStopped(key, generation)) {
					progressState.terminalWritten = true;
				}
			}
			if (!previousFailed && !this.isStopped(key, generation)) {
				try {
					const result = await this.executeRun(key, effect, runOptions, generation, progressState);
					if (result !== undefined && !this.isStopped(key, generation)) {
						await this.publishFinalProgress(effect, result.outcome, result.progressStats);
						if (!this.isStopped(key, generation)) {
							progressState.terminalWritten = true;
							outcomeToEmit = result.outcome;
						}
					}
				} catch (error: unknown) {
					outcomeToEmit = await this.prepareRunFailure(key, generation, effect, error);
					if (outcomeToEmit !== undefined || !this.isStopped(key, generation)) {
						progressState.terminalWritten = true;
					}
				}
			}
		} finally {
			if (progressState.started && !progressState.terminalWritten && this.isStopped(key, generation)) {
				await this.patchTerminalProgress(effect, "cancelled");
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

	private async buildInvocationSpec(effect: AgentEffect): Promise<InvocationSpec> {
		const definition = await this.resolveDefinition(effect.action.name);
		const reads = await resolveReads(effect, this.options.schemaRegistry);
		const plan = buildSessionPlan(definition, effect, {
			...(this.options.defaultModel === undefined ? {} : { defaultModel: formatModelRef(this.options.defaultModel) }),
			...(this.options.modelRoles === undefined ? {} : { modelRoles: { ...this.options.modelRoles } }),
			...(this.options.toolsets === undefined
				? {}
				: {
						toolsets: Object.fromEntries(
							Object.entries(this.options.toolsets).map(([name, list]) => [name, [...list]]),
						),
					}),
		});
		const overrides = await this.options.resolveSessionOverrides?.({
			invocationId: effect.sessionId,
			branchId: this.options.branchId,
			actionUid: effect.actionUid,
			agentName: definition.name,
			...(definition.role === undefined ? {} : { declaredRole: definition.role }),
			...(definition.toolset === undefined ? {} : { declaredToolset: definition.toolset }),
		});

		const modelInput = overrides?.model ?? plan.modelRef;
		const model =
			modelInput === undefined ? undefined : typeof modelInput === "string" ? parseModelRef(modelInput) : modelInput;
		const modelDisplay = modelInput === undefined ? undefined : formatModelRef(modelInput);
		const thinkingLevel = (overrides?.thinkingLevel ?? plan.thinkingLevel) as ModelThinkingLevel | undefined;
		const requestedTools = overrides?.tools ?? plan.tools;
		const toolNames = requestedTools === undefined ? undefined : [...new Set([...requestedTools, FINISH_TOOL_NAME])];
		const cwd = overrides?.cwd ?? this.options.workDir;
		const strictFinish = overrides?.strictFinish === true;
		const instructions = [
			definition.systemPrompt,
			overrides?.appendSystemPrompt,
			workspaceContextNote(this.options.projectDir ?? this.options.workDir, cwd),
		]
			.filter((part): part is string => part !== undefined && part.trim().length > 0)
			.join("\n\n");

		return {
			definition,
			reads,
			...(modelDisplay === undefined ? {} : { modelDisplay }),
			...(thinkingLevel === undefined ? {} : { thinkingLevel }),
			...(toolNames === undefined ? {} : { toolNames }),
			cwd,
			strictFinish,
			agentConfig: {
				...(model === undefined ? {} : { model }),
				...(thinkingLevel === undefined ? {} : { thinkingLevel }),
				instructions,
				cwd,
				...(overrides?.maxTurns === undefined ? {} : { maxTurns: overrides.maxTurns }),
				...(overrides?.extensions === undefined ? {} : { extensions: overrides.extensions }),
				...(toolNames === undefined ? {} : { toolNames }),
			},
			invocationState: {
				finishSchema: buildFinishSchema(effect, { strict: strictFinish }) as JsonObject,
				...(strictFinish ? { strictFinish: true } : {}),
				...(overrides?.samplingParams === undefined ? {} : { samplingParams: { ...overrides.samplingParams } }),
				invocationId: effect.sessionId,
				actionUid: {
					chart: effect.actionUid.chart,
					state: effect.actionUid.state,
					action: effect.actionUid.action,
				},
			},
		};
	}

	private async recoverOrReconfigureConversation(
		key: string,
		generation: number,
		live: LiveInvocation,
		spec: InvocationSpec,
		waitContext: Context,
	): Promise<{
		earlyResult?: RunExecutionResult;
		existingSubmission?: SubmissionRecord;
		hasPriorInput: boolean;
	}> {
		await live.conversation.abort(waitContext);
		if (this.isStopped(key, generation)) {
			return { hasPriorInput: false };
		}

		const [existingSubmission, entries, priorInvocation] = await Promise.all([
			this.options.harness.commit((tx) => tx.submissionByRequest(live.conversation.id, live.effect.id), waitContext),
			readAllConversationEntries(live.conversation, waitContext),
			this.options.harness.snapshot(HyperchartInvocationDoc, live.conversation.id, waitContext),
		]);
		if (this.isStopped(key, generation)) {
			return { hasPriorInput: false };
		}

		let lastReset = -1;
		for (let index = 0; index < entries.length; index += 1) {
			const entry = entries[index];
			if (entry !== undefined && ResetEntry.is(entry)) {
				lastReset = index;
			}
		}
		const hasPriorInput = entries.slice(lastReset + 1).some((entry) => UserEntry.is(entry));

		const recoveredStrictFinish = priorInvocation?.strictFinish === true;
		if (
			existingSubmission !== undefined &&
			existingSubmission.type === "input" &&
			existingSubmission.entry !== undefined
		) {
			const settled = existingSubmission.status === "done" ? existingSubmission : undefined;
			const fromEntryId = settled === undefined ? existingSubmission.entry : undefined;
			const recovered = await readFinishOutcome(entries, live.effect, {
				...(settled === undefined ? { fromEntryId: existingSubmission.entry } : { settled }),
				...(this.options.schemaRegistry === undefined ? {} : { schemaRegistry: this.options.schemaRegistry }),
				strictFinish: recoveredStrictFinish,
			});
			if (this.isStopped(key, generation)) {
				return { hasPriorInput };
			}
			if (recovered.captured !== undefined) {
				const earlyResult = await this.finishTurn(
					key,
					generation,
					live,
					settled,
					entries,
					recoveredStrictFinish,
					fromEntryId,
				);
				return {
					...(earlyResult === undefined ? {} : { earlyResult }),
					existingSubmission,
					hasPriorInput,
				};
			}
		}

		await live.conversation.commit(async (tx) => {
			await this.applyConversationConfigInTx(tx, live.conversation.id, spec.agentConfig, spec.invocationState);
		}, waitContext);

		return {
			...(existingSubmission === undefined ? {} : { existingSubmission }),
			hasPriorInput,
		};
	}

	private async executeRun(
		key: string,
		effect: AgentEffect,
		runOptions: RunOptions,
		generation: number,
		progressState: RunProgressState,
	): Promise<RunExecutionResult | undefined> {
		const durableKey = durableSessionKey(this.options.branchId, effect.sessionId);
		const waitCancel = withCancel(BACKGROUND_CONTEXT);
		let live: LiveInvocation | undefined;

		try {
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
				return undefined;
			}

			const spec = await this.buildInvocationSpec(effect);
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			const opened = await this.openOrCreateConversation(
				runOptions,
				durableKey,
				spec.agentConfig,
				spec.invocationState,
			);
			if (this.isStopped(key, generation)) {
				if (opened.restored) {
					await this.abortConversation(opened.conversation).catch(() => undefined);
				}
				return undefined;
			}

			const { conversation, restored } = opened;
			live = {
				conversation,
				effect,
				cwd: spec.cwd,
				strictFinish: spec.strictFinish,
				generation,
				cancelWait: waitCancel.cancel,
				promptSubmitted: false,
			};
			this.live.set(key, live);

			await this.patchProgress(effect, {
				actionName: spec.definition.name,
				status: "running",
				sessionId: String(conversation.id),
				sessionAttempt: runOptions.sessionAttempt,
				...(spec.definition.role === undefined ? {} : { role: spec.definition.role }),
				...(spec.modelDisplay === undefined ? {} : { model: spec.modelDisplay }),
				...(spec.thinkingLevel === undefined ? {} : { thinking: spec.thinkingLevel }),
				...(spec.definition.toolset === undefined ? {} : { toolset: spec.definition.toolset }),
				...(spec.toolNames === undefined ? {} : { tools: [...spec.toolNames] }),
			});
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			let existingSubmission: SubmissionRecord | undefined;
			let hasPriorInput = false;
			if (restored) {
				const recovery = await this.recoverOrReconfigureConversation(key, generation, live, spec, waitCancel.context);
				if (recovery.earlyResult !== undefined) {
					return recovery.earlyResult;
				}
				if (this.isStopped(key, generation)) {
					return undefined;
				}
				existingSubmission = recovery.existingSubmission;
				hasPriorInput = recovery.hasPriorInput;
			}

			await this.validateResolvedAgent(conversation, waitCancel.context);
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			live.detachProgress = await this.attachProgress(live, spec.definition);
			if (this.isStopped(key, generation)) {
				return undefined;
			}

			const prompt = hasPriorInput
				? (runOptions.resumePrompt ?? buildResumePrompt(effect))
				: [runOptions.resumePrompt, buildTaskPrompt(effect, spec.reads)]
						.filter((part): part is string => part !== undefined)
						.join("\n\n");

			// Set requestId only on first submit; omit on retry after crash so Pi Durable admits a fresh turn.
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
					if (progressState.started && !progressState.terminalWritten) {
						progressState.terminalWritten = true;
						await this.patchTerminalProgress(effect, "cancelled");
					}
					live.abortPromise ??= this.abortConversation(live.conversation);
					await live.abortPromise.catch(() => undefined);
				}
			}
		}
	}

	private async openOrCreateConversation(
		runOptions: RunOptions,
		durableKey: string,
		agentConfig: ConversationAgentConfig,
		invocationState: HyperchartInvocationState,
	): Promise<{ conversation: Conversation; restored: boolean }> {
		const mappedId = await lookupDurableConversationId(this.options.harness, durableKey, BACKGROUND_CONTEXT);
		if (mappedId !== undefined) {
			const existing = await this.options.harness.conversation(mappedId, BACKGROUND_CONTEXT);
			if (existing !== undefined) {
				return { conversation: existing, restored: true };
			}
		}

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
				await this.options.harness.commit(
					(tx) => recordDurableConversationIdInTx(tx, durableKey, existing.id),
					BACKGROUND_CONTEXT,
				);
				return { conversation: existing, restored: true };
			}
		}

		const conversation = await this.options.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				init: async (tx, conversationId) => {
					await this.applyConversationConfigInTx(tx, conversationId, agentConfig, invocationState);
					await recordDurableConversationIdInTx(tx, durableKey, conversationId);
				},
			},
			BACKGROUND_CONTEXT,
		);
		return { conversation, restored: false };
	}

	private async applyConversationConfigInTx(
		tx: Tx,
		conversationId: ConversationId,
		config: ConversationAgentConfig,
		invocationState: HyperchartInvocationState,
	): Promise<void> {
		await configure(tx, conversationId, {
			model: config.model ?? null,
			thinkingLevel: config.thinkingLevel ?? null,
			instructions: config.instructions,
			cwd: config.cwd,
			maxTurns: config.maxTurns ?? null,
		});

		const agentState = await tx.doc(AgentDoc, conversationId);
		if (config.extensions !== undefined) {
			if (Array.isArray(config.extensions)) {
				const names = config.extensions.map(extensionName);
				if (!names.includes(HyperchartExtension.name)) {
					names.push(HyperchartExtension.name);
				}
				agentState.extensions = [...new Set(names)];
			} else {
				const spec = config.extensions as Readonly<{
					add?: readonly (Extension | string)[];
					remove?: readonly (Extension | string)[];
				}>;
				const addNames = [...new Set([...(spec.add ?? []).map(extensionName), HyperchartExtension.name])];
				const removeNames = [...new Set((spec.remove ?? []).map(extensionName))].filter(
					(name) => name !== HyperchartExtension.name,
				);
				agentState.extensions = {
					add: addNames,
					...(removeNames.length === 0 ? {} : { remove: removeNames }),
				};
			}
		} else if (this.options.baseExtensions !== undefined) {
			const names = this.options.baseExtensions.map(extensionName);
			if (!names.includes(HyperchartExtension.name)) {
				names.push(HyperchartExtension.name);
			}
			agentState.extensions = [...new Set(names)];
		} else {
			agentState.extensions = { add: [HyperchartExtension.name] };
		}

		if (config.toolNames !== undefined) {
			agentState.tools = [...new Set(config.toolNames)];
		} else {
			delete agentState.tools;
		}

		await writeHyperchartInvocationInTx(tx, conversationId, invocationState);
	}

	private async validateResolvedAgent(conversation: Conversation, context: Context): Promise<void> {
		const resolved = await conversation.agent(context);
		if (!resolved.extensions.some((ext) => ext.name === HyperchartExtension.name)) {
			throw new Error(
				`Pi Durable extension '${HyperchartExtension.name}' (HyperchartExtension) is not installed in the Harness registry`,
			);
		}
		const finishTool = resolved.tools.find((tool) => tool.name === FINISH_TOOL_NAME);
		if (finishTool === undefined) {
			throw new Error(
				`Hyperchart '${FINISH_TOOL_NAME}' tool is not directly callable by the model in resolved.tools (ensure HyperchartExtension is installed with direct: true and not filtered out)`,
			);
		}
		if (!isHyperchartFinishTool(finishTool)) {
			const ownerExt = [...resolved.extensions]
				.reverse()
				.find((ext) =>
					ext.tools?.some(
						(tool) => tool === finishTool || (tool.name === FINISH_TOOL_NAME && !isHyperchartFinishTool(tool)),
					),
				);
			const ownerSuffix = ownerExt === undefined ? "" : ` ('${ownerExt.name}')`;
			throw new Error(
				`Tool '${FINISH_TOOL_NAME}' is shadowed by another extension${ownerSuffix}; Hyperchart requires its own '${FINISH_TOOL_NAME}' tool`,
			);
		}
	}

	private async finishTurn(
		key: string,
		generation: number,
		live: LiveInvocation,
		settled?: SettledSubmissionRecord,
		preloadedEntries?: readonly EntryRecord[],
		strictFinishOverride?: boolean,
		fromEntryId?: EntryId,
	): Promise<RunExecutionResult | undefined> {
		live.promptSubmitted = false;
		const [entries, liveDoc, usageDoc] = await Promise.all([
			preloadedEntries === undefined
				? readAllConversationEntries(live.conversation, BACKGROUND_CONTEXT)
				: Promise.resolve(preloadedEntries),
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

		let captured: FinishReadOutcome["captured"];
		let rejection: string | undefined;
		let providerError: string | undefined;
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
		} else {
			const finishResult = await readFinishOutcome(entries, live.effect, {
				...(settled === undefined ? {} : { settled }),
				...(fromEntryId === undefined ? {} : { fromEntryId }),
				...(this.options.schemaRegistry === undefined ? {} : { schemaRegistry: this.options.schemaRegistry }),
				strictFinish: strictFinishOverride ?? live.strictFinish,
			});
			if (this.isStopped(key, generation)) {
				return undefined;
			}
			if (
				finishResult.captured === undefined &&
				finishResult.rejection === undefined &&
				finishResult.infrastructureError !== undefined
			) {
				return {
					outcome: {
						kind: "failed",
						failure: {
							kind: "runtime",
							retryable: false,
							message: `finish tool failed (${finishResult.infrastructureError.code}): ${finishResult.infrastructureError.message}`,
						},
					},
					progressStats,
				};
			}
			captured = finishResult.captured;
			rejection = finishResult.rejection;
			if (captured === undefined && rejection === undefined) {
				providerError = lastAssistantErrorFromEntries(entries);
			}
		}

		const outcome = await evaluateAgentTurn({
			effect: live.effect,
			sink: {
				captured,
				...(rejection === undefined ? {} : { rejection }),
			},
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

		// Seed counters from full transcript because watch() keeps a sliding window.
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
			const partialText =
				partial === undefined ? undefined : extractModelText(partial.content, "\n")?.trim() || undefined;
			const partialReasoning = partial === undefined ? undefined : extractAssistantThinking(partial.content, "\n");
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
			return loadAgentDefinition(name, [...this.options.definitionDirs]);
		}
		return {
			name,
			systemPrompt: `You are the '${name}' Hyperchart agent.`,
		};
	}

	private async publishFinalProgress(
		effect: AgentEffect,
		outcome: AgentOutcome,
		progressStats?: SessionProgressPatch,
	): Promise<void> {
		if (outcome.kind === "completed") {
			await this.patchTerminalProgress(effect, outcome.event.type === "FAILED" ? "failed" : "completed", progressStats);
			return;
		}
		await this.patchTerminalProgress(effect, "failed", {
			...progressStats,
			error: outcome.failure.message,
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
			await this.patchTerminalProgress(effect, "cancelled");
			return undefined;
		}
		const message = errorMessage(error);
		await this.patchTerminalProgress(effect, "failed", { error: message });
		if (this.isStopped(key, generation)) {
			return undefined;
		}
		return {
			kind: "failed",
			failure: { kind: "runtime", retryable: false, message },
		};
	}

	private patchTerminalProgress(
		effect: AgentEffect,
		status: "completed" | "failed" | "cancelled",
		extra?: SessionProgressPatch,
	): Promise<void> {
		return this.patchProgress(effect, {
			...extra,
			status,
			completedAt: Date.now(),
			currentTool: undefined,
			currentToolArgs: undefined,
			currentToolStartedAt: undefined,
			currentText: undefined,
			currentReasoning: undefined,
		});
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

export type DurableRunFailureClassification =
	| Readonly<{ kind: "provider"; message: string }>
	| Readonly<{ kind: "runtime"; retryable: boolean; message: string }>;

const RUNTIME_RUN_FAILURE_MESSAGES: Record<
	Exclude<RunFailureReason, "model_error">,
	(detail: string | undefined) => string
> = {
	aborted: (detail) => (detail ? `Durable run was aborted: ${detail}` : "Durable run was aborted"),
	reset: (detail) =>
		detail
			? `Durable conversation was reset before answering: ${detail}`
			: "Durable conversation was reset before answering",
	turn_limit: (detail) => (detail ? `Durable run reached turn limit (${detail})` : "Durable run reached turn limit"),
	no_model: (detail) => (detail ? `No model available: ${detail}` : "No model is configured or available"),
	faulted: (detail) => (detail ? `Durable run faulted: ${detail}` : "Durable run faulted"),
	orphaned: (detail) => (detail ? `Durable run was orphaned (${detail})` : "Durable run was orphaned"),
	interrupted: (detail) => (detail ? `Durable run was interrupted: ${detail}` : "Durable run was interrupted"),
	restart_limit: (detail) =>
		detail ? `Durable run exceeded restart limit: ${detail}` : "Durable run exceeded restart limit",
	nothing_to_answer: (detail) =>
		detail ? `Durable run had nothing to answer: ${detail}` : "Durable run had nothing to answer",
};

const RUN_FAILURE_REASONS: ReadonlySet<string> = new Set<RunFailureReason>([
	"model_error",
	...(Object.keys(RUNTIME_RUN_FAILURE_MESSAGES) as Exclude<RunFailureReason, "model_error">[]),
]);

function isRunFailureReason(reason: string): reason is RunFailureReason {
	return RUN_FAILURE_REASONS.has(reason);
}

export function classifyDurableRunFailure(
	runFailure: Pick<RunFailure, "reason" | "detail">,
	fallbackModelError?: string,
): DurableRunFailureClassification {
	const { reason, detail } = runFailure;
	if (reason === "model_error") {
		return {
			kind: "provider",
			message: detail ?? fallbackModelError ?? "Model request failed",
		};
	}
	const formatMessage = RUNTIME_RUN_FAILURE_MESSAGES[reason];
	return {
		kind: "runtime",
		retryable: false,
		message: formatMessage !== undefined ? formatMessage(detail) : `Durable run ended with ${String(reason)}`,
	};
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
