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
	type EntryRecord,
	type Extension,
	type Harness,
	type JsonObject,
	type LiveState,
	type ModelRef,
	type RunFailureReason,
	type SettledSubmissionRecord,
	type Tx,
	type UsageState,
} from "@earendil-works/pi-durable";
import { actionUidKey } from "@surprisal/hyperchart/internal/core/action_uid";
import type { AgentEffect, AgentOutcome } from "@surprisal/hyperchart/internal/core/machine";
import type { SchemaRegistryLike as SchemaRegistry } from "@surprisal/hyperchart/internal/core/schema_registry";
import type { ActionUID } from "@surprisal/hyperchart/internal/core/types";
import { errorMessage } from "@surprisal/hyperchart/internal/utils/errors";
import {
	buildFinishSchema,
	buildRecoveryPrompt,
	buildResumePrompt,
	buildSessionPlan,
	buildTaskPrompt,
	checkEffectArtifacts,
	effectInvokeSeqId,
	evaluateAgentTurn,
	loadAgentDefinition,
	previewText,
	resolveReads,
	type AgentDefinition,
	type AgentExecutor,
	type EmitAgentOutcome,
} from "@surprisal/hyperchart/runtime";
import type { SessionProgressPatch, SessionProgressSink } from "@surprisal/hyperchart/sessions";
import {
	FINISH_TOOL_NAME,
	HyperchartExtension,
	HyperchartInvocationDoc,
	readFinishOutcome,
	type FinishReadOutcome,
	type HyperchartInvocationState,
} from "./finish.js";
import {
	durableSessionKey,
	HyperchartSessionsDoc,
	recordDurableConversationIdInTx,
	writeHyperchartInvocationInTx,
} from "./sessions.js";
import {
	ConversationActivityCounter,
	joinContentBlocks,
	lastAssistantErrorFromEntries,
	lastAssistantTextFromEntries,
	readAllConversationEntries,
	totalTokensFromUsage,
} from "./transcript.js";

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

/** The conversation an invocation is about to run in, with the configuration resolved for it. */
export type DurableConversationReadyContext = DurableSessionOverridesContext &
	Readonly<{
		conversationId: ConversationId;
		/** Whether the conversation existed before: a nudge, a retry, a resumed session, or recovery after a host restart. */
		restored: boolean;
		cwd: string;
		model?: ModelRef;
		thinkingLevel?: ModelThinkingLevel;
		/** The tools filter including `finish`; absent when the conversation gets every tool of its extensions. */
		tools?: readonly string[];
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
	/**
	 * Awaited before each prompt is submitted, once the conversation is created and configured, so a host can register it
	 * (its model, its folder) before the first model request. Called again for the same conversation on nudges and
	 * restarts: keep it idempotent. A rejection fails the action; `context` is cancelled with the action.
	 */
	onConversationReady?: (ready: DurableConversationReadyContext, context: Context) => Promise<void> | void;
	sessionProgress?: SessionProgressSink;
	schemaRegistry?: SchemaRegistry;
}>;

type Run = {
	readonly effect: AgentEffect;
	readonly stop: ReturnType<typeof withCancel>;
	promise: Promise<void>;
	conversation?: Conversation;
	abortPromise?: Promise<void>;
	started: boolean;
	promptSubmitted: boolean;
};

type RunResult = Readonly<{ outcome: AgentOutcome; stats: SessionProgressPatch }>;

type InvocationSpec = Readonly<{
	definition: AgentDefinition;
	identity: DurableSessionOverridesContext;
	reads: Awaited<ReturnType<typeof resolveReads>>;
	model: ModelRef | undefined;
	thinkingLevel: ModelThinkingLevel | undefined;
	toolNames: string[] | undefined;
	extensions: DurableSessionOverrides["extensions"];
	instructions: string;
	cwd: string;
	maxTurns: number | undefined;
	invocation: HyperchartInvocationState;
}>;

const IDLE_ACTIVITY = {
	currentTool: undefined,
	currentToolArgs: undefined,
	currentToolStartedAt: undefined,
	currentText: undefined,
	currentReasoning: undefined,
} satisfies SessionProgressPatch;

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

function isStopped(run: Run): boolean {
	return run.stop.context.abortSignal?.aborted === true;
}

function throwIfStopped(run: Run): void {
	run.stop.context.abortSignal?.throwIfAborted();
}

export class PiDurableAgentExecutor implements AgentExecutor {
	/** Latest run per action; a superseding run awaits the one it replaced, so the latest promise covers the chain. */
	private readonly runs = new Map<string, Run>();
	private disposal: Promise<void> | undefined;

	constructor(private readonly options: DurableExecutorOptions) {
		// Fail fast on an already-closed/failed Harness without holding a listener.
		options.harness.subscribeClose(() => {})();
	}

	start(effect: AgentEffect, emit: EmitAgentOutcome): void {
		if (this.disposal !== undefined) {
			emit({
				kind: "failed",
				failure: { kind: "runtime", retryable: false, message: "Pi Durable agent executor is disposed" },
			});
			return;
		}
		const key = actionUidKey(effect.actionUid);
		const previous = this.runs.get(key);
		previous?.stop.cancel(new Error("Superseded"));
		const run: Run = {
			effect,
			stop: withCancel(BACKGROUND_CONTEXT),
			promise: Promise.resolve(),
			started: false,
			promptSubmitted: false,
		};
		this.runs.set(key, run);
		run.promise = this.run(run, emit, previous?.promise).finally(() => {
			if (this.runs.get(key) === run) {
				this.runs.delete(key);
			}
		});
		void run.promise.catch(() => undefined);
	}

	async steer(target: string, message: string): Promise<{ actionName: string; invokeSeqId?: number } | undefined> {
		const run = this.runs.get(target);
		const conversation = run?.conversation;
		if (run === undefined || conversation === undefined || !run.promptSubmitted || isStopped(run)) {
			return undefined;
		}
		let admitted = false;
		try {
			admitted = await conversation.commit(async (tx) => {
				const liveState = await tx.doc(LiveDoc, conversation.id);
				const hasFinishInTools = liveState.tools?.some((slot) => slot.name === FINISH_TOOL_NAME) === true;
				const hasFinishInGeneration =
					liveState.generation?.message?.content?.some(
						(block) => block.type === "toolCall" && block.name === FINISH_TOOL_NAME,
					) === true;
				if (hasFinishInTools || hasFinishInGeneration) {
					return false;
				}
				await conversation.admit(tx, {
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
		const invokeSeqId = effectInvokeSeqId(run.effect.id);
		return {
			actionName: run.effect.action.name,
			...(invokeSeqId === undefined ? {} : { invokeSeqId }),
		};
	}

	async cancel(actionUid: ActionUID): Promise<void> {
		if (this.disposal !== undefined) {
			return this.disposal;
		}
		const run = this.runs.get(actionUidKey(actionUid));
		run?.stop.cancel(new Error("Cancelled"));
		try {
			await run?.promise;
		} catch (error) {
			throw new AggregateError([error], "Failed to cancel Pi Durable agent action");
		}
	}

	dispose(): Promise<void> {
		this.disposal ??= this.disposeRuns([...this.runs.values()]);
		return this.disposal;
	}

	private async disposeRuns(runs: readonly Run[]): Promise<void> {
		for (const run of runs) {
			run.stop.cancel(new Error("Executor disposed"));
		}
		const results = await Promise.allSettled(runs.map((run) => run.promise));
		const failures: unknown[] = results.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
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

	private ensureAbort(run: Run): Promise<void> | undefined {
		if (run.conversation === undefined) {
			return undefined;
		}
		if (run.abortPromise === undefined) {
			run.abortPromise = this.abortConversation(run.conversation);
			void run.abortPromise.catch(() => undefined);
		}
		return run.abortPromise;
	}

	private async run(run: Run, emit: EmitAgentOutcome, previous: Promise<void> | undefined): Promise<void> {
		const { effect } = run;
		let outcome: AgentOutcome | undefined;
		let previousFailure: { error: unknown } | undefined;
		try {
			await previous?.catch((error: unknown) => {
				previousFailure = { error };
				throw error;
			});
			throwIfStopped(run);
			const result = await this.executeRun(run);
			throwIfStopped(run);
			await this.publishFinalProgress(effect, result);
			outcome = result.outcome;
		} catch (error: unknown) {
			if (!isStopped(run)) {
				outcome = await this.prepareRunFailure(effect, error);
			}
		}
		if (isStopped(run)) {
			// Start abort and write cancelled progress in parallel so neither blocks the other.
			const abortPromise = this.ensureAbort(run);
			if (run.started) {
				await this.patchTerminalProgress(effect, "cancelled");
			}
			await abortPromise;
			if (previousFailure !== undefined) {
				throw previousFailure.error;
			}
			return;
		}
		if (outcome === undefined) {
			return;
		}
		try {
			emit(outcome);
		} catch (error: unknown) {
			console.error("[PiDurableAgentExecutor] Unhandled error in emit callback:", error);
		}
	}

	private async buildInvocationSpec(effect: AgentEffect): Promise<InvocationSpec> {
		const { defaultModel, modelRoles, toolsets, branchId, workDir, projectDir } = this.options;
		const definition = await this.resolveDefinition(effect.action.name);
		const reads = await resolveReads(effect, this.options.schemaRegistry);
		const plan = buildSessionPlan(definition, effect, {
			defaultModel: defaultModel === undefined ? undefined : formatModelRef(defaultModel),
			modelRoles,
			toolsets,
		});
		const identity: DurableSessionOverridesContext = {
			invocationId: effect.sessionId,
			branchId,
			actionUid: effect.actionUid,
			agentName: definition.name,
			...(definition.role === undefined ? {} : { declaredRole: definition.role }),
			...(definition.toolset === undefined ? {} : { declaredToolset: definition.toolset }),
		};
		const overrides = await this.options.resolveSessionOverrides?.(identity);
		const model = overrides?.model ?? plan.modelRef;
		const tools = overrides?.tools ?? plan.tools;
		const cwd = overrides?.cwd ?? workDir;
		const strictFinish = overrides?.strictFinish === true;
		return {
			definition,
			identity,
			reads,
			model: typeof model === "string" ? parseModelRef(model) : model,
			thinkingLevel: (overrides?.thinkingLevel ?? plan.thinkingLevel) as ModelThinkingLevel | undefined,
			toolNames: tools === undefined ? undefined : [...new Set([...tools, FINISH_TOOL_NAME])],
			extensions: overrides?.extensions ?? this.options.baseExtensions,
			instructions: [
				definition.systemPrompt,
				overrides?.appendSystemPrompt,
				workspaceContextNote(projectDir ?? workDir, cwd),
			]
				.filter((part): part is string => part !== undefined && part.trim().length > 0)
				.join("\n\n"),
			cwd,
			maxTurns: overrides?.maxTurns,
			invocation: {
				finishSchema: buildFinishSchema(effect, { strict: strictFinish }) as JsonObject,
				...(strictFinish ? { strictFinish } : {}),
				...(overrides?.samplingParams === undefined ? {} : { samplingParams: { ...overrides.samplingParams } }),
				invocationId: effect.sessionId,
				actionUid: { ...effect.actionUid },
			},
		};
	}

	private async executeRun(run: Run): Promise<RunResult> {
		const { effect } = run;
		const { context } = run.stop;
		const sessionAttempt = effect.recovery?.restartAttempt ?? 0;
		const resumePrompt = effect.recovery === undefined ? effect.resume?.message : buildRecoveryPrompt(effect);

		run.started = true;
		await this.patchProgress(effect, {
			...IDLE_ACTIVITY,
			actionName: effect.action.name,
			status: "starting",
			sessionAttempt,
			turnCount: 0,
			toolCount: 0,
			completedAt: undefined,
			error: undefined,
			role: undefined,
			model: undefined,
			thinking: undefined,
			toolset: undefined,
			tools: undefined,
		});
		throwIfStopped(run);
		const spec = await this.buildInvocationSpec(effect);
		throwIfStopped(run);
		const { conversation, restored } = await this.openOrCreateConversation(effect, spec);
		run.conversation = conversation;
		throwIfStopped(run);
		await this.patchProgress(effect, {
			actionName: spec.definition.name,
			status: "running",
			sessionId: String(conversation.id),
			sessionAttempt,
			role: spec.definition.role,
			model: spec.model === undefined ? undefined : formatModelRef(spec.model),
			thinking: spec.thinkingLevel,
			toolset: spec.definition.toolset,
			tools: spec.toolNames,
		});
		throwIfStopped(run);

		let alreadySubmitted = false;
		let hasPriorInput = false;
		if (restored) {
			await conversation.abort(context);
			const [submission, entries, priorInvocation] = await Promise.all([
				this.options.harness.commit((tx) => tx.submissionByRequest(conversation.id, effect.id), context),
				readAllConversationEntries(conversation, context),
				this.options.harness.snapshot(HyperchartInvocationDoc, conversation.id, context),
			]);
			if (submission?.type === "input" && submission.entry !== undefined) {
				const finish = await readFinishOutcome(entries, effect, {
					fromEntryId: submission.entry,
					schemaRegistry: this.options.schemaRegistry,
					strictFinish: priorInvocation?.strictFinish,
				});
				if (finish.captured !== undefined) {
					return this.evaluateTurn(run, conversation, spec.cwd, entries, finish);
				}
			}
			await conversation.commit((tx) => this.applyConversationConfigInTx(tx, conversation.id, spec), context);
			alreadySubmitted = submission !== undefined;
			hasPriorInput = entries
				.slice(entries.map((entry) => ResetEntry.is(entry)).lastIndexOf(true) + 1)
				.some((entry) => UserEntry.is(entry));
		}
		await this.options.onConversationReady?.(
			{
				...spec.identity,
				conversationId: conversation.id,
				restored,
				cwd: spec.cwd,
				...(spec.model === undefined ? {} : { model: spec.model }),
				...(spec.thinkingLevel === undefined ? {} : { thinkingLevel: spec.thinkingLevel }),
				...(spec.toolNames === undefined ? {} : { tools: spec.toolNames }),
			},
			context,
		);
		throwIfStopped(run);
		await this.validateResolvedAgent(conversation, context);

		const detachProgress = await this.attachProgress(run, conversation, spec.definition);
		try {
			const prompt = hasPriorInput
				? (resumePrompt ?? buildResumePrompt(effect))
				: [resumePrompt, buildTaskPrompt(effect, spec.reads)].filter((part) => part !== undefined).join("\n\n");
			// Set requestId only on first submit; omit on retry after crash so Pi Durable admits a fresh turn.
			const submission = await conversation.submit(
				{ type: "input", content: prompt, ...(alreadySubmitted ? {} : { requestId: effect.id }) },
				context,
			);
			run.promptSubmitted = true;
			const settled = await submission.wait(context);
			run.promptSubmitted = false;
			await conversation.waitForIdle(context);
			return await this.finishTurn(run, conversation, spec, settled);
		} finally {
			run.promptSubmitted = false;
			if (isStopped(run)) {
				this.ensureAbort(run);
			}
			await detachProgress();
		}
	}

	private async openOrCreateConversation(
		effect: AgentEffect,
		spec: InvocationSpec,
	): Promise<{ conversation: Conversation; restored: boolean }> {
		const { harness, branchId } = this.options;
		const durableKey = durableSessionKey(branchId, effect.sessionId);
		const registered = (await harness.snapshot(HyperchartSessionsDoc, BACKGROUND_CONTEXT))?.conversations ?? {};
		const mappedId = registered[durableKey];
		const mapped = mappedId === undefined ? undefined : await harness.conversation(mappedId, BACKGROUND_CONTEXT);
		if (mapped !== undefined) {
			return { conversation: mapped, restored: true };
		}

		const session = effect.recovery === undefined ? effect.resume?.session : undefined;
		if (session !== undefined && /^[1-9]\d*$/.test(session)) {
			const resumeId = Object.values(registered).find((id) => String(id) === session);
			if (resumeId === undefined) {
				throw new Error(
					`Refusing to resume Pi Durable conversation ${session}: not registered in HyperchartSessionsDoc`,
				);
			}
			const resumed = await harness.conversation(resumeId, BACKGROUND_CONTEXT);
			if (resumed !== undefined) {
				await harness.commit((tx) => recordDurableConversationIdInTx(tx, durableKey, resumeId), BACKGROUND_CONTEXT);
				return { conversation: resumed, restored: true };
			}
		}

		const conversation = await harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				init: async (tx, conversationId) => {
					await this.applyConversationConfigInTx(tx, conversationId, spec);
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
		spec: InvocationSpec,
	): Promise<void> {
		const named = (items: readonly (Extension | string)[] = []) => items.map((item) => ({ name: extensionName(item) }));
		const requested = spec.extensions ?? {};
		const edit = "add" in requested || "remove" in requested ? requested : {};
		const withHyperchart = (items: readonly (Extension | string)[] = []) => [
			...new Map([...named(items), { name: HyperchartExtension.name }].map((item) => [item.name, item])).values(),
		];
		const remove = named(edit.remove).filter((item) => item.name !== HyperchartExtension.name);
		await configure(tx, conversationId, {
			model: spec.model ?? null,
			thinkingLevel: spec.thinkingLevel ?? null,
			instructions: spec.instructions,
			cwd: spec.cwd,
			maxTurns: spec.maxTurns ?? null,
			extensions: Array.isArray(requested)
				? withHyperchart(requested)
				: { add: withHyperchart(edit.add), ...(remove.length === 0 ? {} : { remove }) },
			...(spec.toolNames === undefined ? { tools: null } : {}),
		});
		if (spec.toolNames !== undefined) {
			(await tx.doc(AgentDoc, conversationId)).tools = [...spec.toolNames];
		}
		await writeHyperchartInvocationInTx(tx, conversationId, spec.invocation);
	}

	private async validateResolvedAgent(conversation: Conversation, context: Context): Promise<void> {
		const { extensions, tools } = await conversation.agent(context);
		if (!extensions.some((ext) => ext.name === HyperchartExtension.name)) {
			throw new Error(
				`Pi Durable extension '${HyperchartExtension.name}' (HyperchartExtension) is not installed in the Harness registry`,
			);
		}
		if (!tools.some((tool) => tool.name === FINISH_TOOL_NAME)) {
			throw new Error(
				`Hyperchart '${FINISH_TOOL_NAME}' tool is not directly callable by the model in resolved.tools (ensure HyperchartExtension is installed with direct: true and not filtered out)`,
			);
		}
		// Pi Durable resolves duplicate tool names to the last selected extension.
		const owner = extensions.filter((ext) => ext.tools?.some((tool) => tool.name === FINISH_TOOL_NAME)).at(-1);
		if (owner?.name !== HyperchartExtension.name) {
			throw new Error(
				`Tool '${FINISH_TOOL_NAME}' is shadowed by another extension ('${owner?.name}'); Hyperchart requires its own '${FINISH_TOOL_NAME}' tool`,
			);
		}
	}

	private async finishTurn(
		run: Run,
		conversation: Conversation,
		spec: InvocationSpec,
		settled: SettledSubmissionRecord,
	): Promise<RunResult> {
		const entries = await readAllConversationEntries(conversation, run.stop.context);
		if (settled.status === "unanswered") {
			const live = await this.options.harness.snapshot(LiveDoc, conversation.id, run.stop.context);
			// pi.live carries details a submission record may lack (the missing model of no_model).
			const { reason, detail } = live?.runFailure?.inputs.includes(settled.id) ? live.runFailure : settled;
			const text = typeof detail === "string" ? detail : undefined;
			if (reason !== "model_error") {
				return this.failTurn(conversation, entries, describeRunFailure(reason, text));
			}
			const providerError = text ?? lastAssistantErrorFromEntries(entries) ?? "Model request failed";
			return this.evaluateTurn(run, conversation, spec.cwd, entries, {}, providerError);
		}
		const finish = await readFinishOutcome(entries, run.effect, {
			fromEntryId: settled.entry,
			schemaRegistry: this.options.schemaRegistry,
			strictFinish: spec.invocation.strictFinish,
		});
		if (finish.infrastructureError !== undefined) {
			const { code, message } = finish.infrastructureError;
			return this.failTurn(conversation, entries, `finish tool failed (${code}): ${message}`);
		}
		const providerError =
			finish.captured === undefined && finish.rejection === undefined
				? lastAssistantErrorFromEntries(entries)
				: undefined;
		return this.evaluateTurn(run, conversation, spec.cwd, entries, finish, providerError);
	}

	private async failTurn(
		conversation: Conversation,
		entries: readonly EntryRecord[],
		message: string,
	): Promise<RunResult> {
		return {
			outcome: { kind: "failed", failure: { kind: "runtime", retryable: false, message } },
			stats: await this.turnStats(conversation, entries),
		};
	}

	private async evaluateTurn(
		run: Run,
		conversation: Conversation,
		cwd: string,
		entries: readonly EntryRecord[],
		finish: FinishReadOutcome,
		providerError?: string,
	): Promise<RunResult> {
		const outcome = await evaluateAgentTurn({
			effect: run.effect,
			sink: {
				captured: finish.captured,
				...(finish.rejection === undefined ? {} : { rejection: finish.rejection }),
			},
			isCancelled: () => isStopped(run),
			lastAssistantText: () => lastAssistantTextFromEntries(entries),
			lastAssistantError: () => providerError,
			checkArtifacts: () => checkEffectArtifacts(run.effect, cwd, this.options.schemaRegistry),
		});
		if (outcome === undefined) {
			throw new Error("Run stopped");
		}
		return { outcome, stats: await this.turnStats(conversation, entries) };
	}

	private async turnStats(conversation: Conversation, entries: readonly EntryRecord[]): Promise<SessionProgressPatch> {
		const activity = new ConversationActivityCounter();
		activity.record(entries);
		const usage = await this.options.harness.snapshot(UsageDoc, conversation.id, BACKGROUND_CONTEXT);
		const lastText = lastAssistantTextFromEntries(entries);
		return {
			...activityStats(activity, usage),
			...(lastText === undefined ? {} : { lastMessage: previewText(lastText) }),
		};
	}

	private async attachProgress(
		run: Run,
		conversation: Conversation,
		definition: AgentDefinition,
	): Promise<() => Promise<void>> {
		if (this.options.sessionProgress === undefined) {
			return async () => {};
		}
		// Seed counters from full transcript because watch() keeps a sliding window.
		const activity = new ConversationActivityCounter();
		activity.record(await readAllConversationEntries(conversation, run.stop.context));
		const watch = await conversation.watch(run.stop.context);

		let detached = false;
		let latestPatch: SessionProgressPatch | undefined;
		let inFlight: Promise<void> = Promise.resolve();
		let scheduled = false;
		const scheduleFlush = () => {
			if (scheduled) {
				return;
			}
			scheduled = true;
			inFlight = inFlight.then(async () => {
				try {
					while (!detached && !isStopped(run) && latestPatch !== undefined) {
						const next = latestPatch;
						latestPatch = undefined;
						await this.patchProgress(run.effect, next);
					}
				} finally {
					scheduled = false;
					if (!detached && !isStopped(run) && latestPatch !== undefined) {
						scheduleFlush();
					}
				}
			});
		};
		const publishView = (view: ConversationView) => {
			if (detached || isStopped(run)) {
				return;
			}
			const live = view.docs["pi.live"] as LiveState | undefined;
			activity.record(view.entries);
			const partial = live?.generation?.message?.content;
			const partialText = joinContentBlocks(partial, "text", "\n");
			const partialReasoning = joinContentBlocks(partial, "thinking", "\n");
			const lastText = lastAssistantTextFromEntries(view.entries);
			latestPatch = {
				actionName: definition.name,
				status: "running",
				...activityStats(activity, view.docs["pi.usage"] as UsageState | undefined),
				currentTool: live?.tools?.find((slot) => slot.status === "running" || slot.status === "pending")?.name,
				currentText: partialText === undefined ? undefined : previewText(partialText),
				currentReasoning: partialReasoning === undefined ? undefined : previewText(partialReasoning),
				...(lastText === undefined ? {} : { lastMessage: previewText(lastText) }),
			};
			scheduleFlush();
		};

		publishView(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") {
				publishView(call.value);
			}
		});
		return async () => {
			detached = true;
			latestPatch = undefined;
			await watch.stop().catch(() => undefined);
			await inFlight;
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

	private publishFinalProgress(effect: AgentEffect, { outcome, stats }: RunResult): Promise<void> {
		return outcome.kind === "completed"
			? this.patchTerminalProgress(effect, outcome.event.type === "FAILED" ? "failed" : "completed", stats)
			: this.patchTerminalProgress(effect, "failed", { ...stats, error: outcome.failure.message });
	}

	private async prepareRunFailure(effect: AgentEffect, error: unknown): Promise<AgentOutcome | undefined> {
		if (this.isCleanHarnessClose(error)) {
			await this.patchTerminalProgress(effect, "cancelled");
			return undefined;
		}
		const message = errorMessage(error);
		await this.patchTerminalProgress(effect, "failed", { error: message });
		return { kind: "failed", failure: { kind: "runtime", retryable: false, message } };
	}

	private patchTerminalProgress(
		effect: AgentEffect,
		status: "completed" | "failed" | "cancelled",
		extra?: SessionProgressPatch,
	): Promise<void> {
		return this.patchProgress(effect, { ...extra, ...IDLE_ACTIVITY, status, completedAt: Date.now() });
	}

	private async patchProgress(effect: AgentEffect, patch: SessionProgressPatch): Promise<void> {
		if (this.options.sessionProgress === undefined) {
			return;
		}
		try {
			await this.options.sessionProgress.patchSessionProgress(
				effect.actionUid,
				effect.id,
				patch,
				this.options.branchId,
			);
		} catch {}
	}
}

function activityStats(activity: ConversationActivityCounter, usage: UsageState | undefined): SessionProgressPatch {
	const tokenCount = totalTokensFromUsage(usage);
	return {
		turnCount: activity.turnCount,
		toolCount: activity.toolCount,
		...(tokenCount > 0 ? { tokenCount } : {}),
	};
}

const RUN_FAILURE_MESSAGES: Record<Exclude<RunFailureReason, "model_error">, string> = {
	aborted: "Durable run was aborted",
	reset: "Durable conversation was reset before answering",
	turn_limit: "Durable run reached turn limit",
	no_model: "No model is configured or available",
	faulted: "Durable run faulted",
	orphaned: "Durable run was orphaned",
	interrupted: "Durable run was interrupted",
	restart_limit: "Durable run exceeded restart limit",
	nothing_to_answer: "Durable run had nothing to answer",
};

export function describeRunFailure(reason: string, detail?: string): string {
	const message =
		RUN_FAILURE_MESSAGES[reason as keyof typeof RUN_FAILURE_MESSAGES] ?? `Submission ended unanswered (${reason})`;
	return detail === undefined ? message : `${message}: ${detail}`;
}
