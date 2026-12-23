import { BACKGROUND_CONTEXT, withCancel } from "@earendil-works/chord/context";
import type { ModelThinkingLevel } from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	LiveDoc,
	UsageDoc,
	type AgentChange,
	type Conversation,
	type ConversationId,
	type ConversationView,
	type ConversationWatch,
	type EntryRecord,
	type Extension,
	type Harness,
	type LiveState,
	type ModelRef,
	type Registry,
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
	shouldRecoverRestoredFinish,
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
	type CompletionSink,
} from "./finish.js";
import { lookupDurableConversationId, recordDurableConversationId, sessionIdForAttempt } from "./sessions.js";
import { readAllConversationEntries, readDurableSessionTranscript, usageFromDurableState } from "./transcript.js";

export { buildSessionPlan, sessionIdForAttempt };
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

const INVOCATION_EXTENSION_PREFIX = "hyperchart-invocation:";
type LiveInvocation = {
	conversation: Conversation;
	effect: AgentEffect;
	sink: CompletionSink;
	generation: number;
	invocationExtension: Extension;
	cancelWait: (reason?: unknown) => void;
	watch?: ConversationWatch;
	detachProgress?: () => Promise<void>;
};

type RunOptions = {
	forceNewSession: boolean;
	sessionAttempt: number;
	resumePrompt?: string;
	resumeConversationId?: ConversationId;
};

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
	private invocationCounter = 0;

	constructor(private readonly options: DurableExecutorOptions) {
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
					forceNewSession: effect.recovery?.mode === "restart",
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
			).catch((error: unknown) => this.handleRunFailure(key, generation, effect, emit, error)),
		);
	}

	async steer(actionKey: string, message: string): Promise<{ actionName: string; invokeSeqId: number } | undefined> {
		if (this.disposed) {
			return undefined;
		}
		const live = this.live.get(actionKey);
		const invokeSeqId = live === undefined ? undefined : effectInvokeSeqId(live.effect.id);
		if (live === undefined || invokeSeqId === undefined) {
			return undefined;
		}
		await live.conversation.submit({ type: "input", content: message, whenBusy: "steer" }, BACKGROUND_CONTEXT);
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
			const liveEntries = [...this.live.values()];
			const activeRuns = [...this.runs.values()].flatMap((byGeneration) => [...byGeneration.values()]);
			this.live.clear();
			await Promise.allSettled(
				liveEntries.map(async (entry) => {
					entry.cancelWait(new Error("Executor disposed"));
					await entry.detachProgress?.();
					await entry.conversation.abort(BACKGROUND_CONTEXT);
				}),
			);
			await Promise.allSettled(activeRuns);
			for (const extension of this.activeExtensions) {
				this.options.registry.uninstall(extension);
			}
			this.activeExtensions.clear();
			if (this.options.ownsHarness === true) {
				await this.options.harness.close(BACKGROUND_CONTEXT);
			}
		})();
		return this.disposal;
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
			this.updateProgress(live.effect, { status: "cancelled", completedAt: Date.now() });
		}
		const run = this.runs.get(key)?.get(generation);
		const cancellation = (async () => {
			await Promise.allSettled([live?.detachProgress?.(), live?.conversation.abort(BACKGROUND_CONTEXT), run]);
		})().finally(() => {
			if (this.cancellations.get(key)?.generation === generation) {
				this.cancellations.delete(key);
			}
		});
		this.cancellations.set(key, { generation, promise: cancellation });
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
		await previous;
		if (this.isStopped(key, generation)) {
			return;
		}
		this.updateProgress(effect, {
			actionName: effect.action.name,
			status: "starting",
			sessionAttempt: runOptions.sessionAttempt,
			turnCount: 0,
			toolCount: 0,
		});

		const definition = await this.resolveDefinition(effect.action.name);
		if (this.isStopped(key, generation)) {
			return;
		}
		const reads = await resolveReads(effect, this.options.schemaRegistry);
		if (this.isStopped(key, generation)) {
			return;
		}

		const plan = buildSessionPlan(definition, effect, {
			...(this.options.defaultModel === undefined ? {} : { defaultModel: formatModelRef(this.options.defaultModel) }),
			...(this.options.modelRoles === undefined ? {} : { modelRoles: this.options.modelRoles }),
			...(this.options.toolsets === undefined ? {} : { toolsets: this.options.toolsets }),
		});
		const overrides = await this.options.resolveSessionOverrides?.({
			invocationId: effect.sessionId,
			branchId: this.options.branchId,
			actionUid: effect.actionUid,
			agentName: definition.name,
			...(definition.role === undefined ? {} : { declaredRole: definition.role }),
			...(definition.toolset === undefined ? {} : { declaredToolset: definition.toolset }),
		});
		if (this.isStopped(key, generation)) {
			return;
		}

		const modelInput = overrides?.model ?? plan.modelRef;
		const model = modelInput === undefined ? undefined : this.parseModel(modelInput);
		const modelDisplay = modelInput === undefined ? undefined : formatModelRef(modelInput);
		const thinkingLevel = (overrides?.thinkingLevel ?? plan.thinkingLevel) as ModelThinkingLevel | undefined;
		const requestedTools = overrides?.tools ?? plan.tools;
		const toolNames = requestedTools === undefined ? undefined : [...new Set([...requestedTools, FINISH_TOOL_NAME])];
		const cwd = overrides?.cwd ?? this.options.workDir;
		const instructions = [
			definition.systemPrompt,
			overrides?.appendSystemPrompt,
			workspaceContextNote(this.options.projectDir ?? this.options.workDir, cwd),
		]
			.filter((part): part is string => part !== undefined && part.trim().length > 0)
			.join("\n\n");

		const sink: CompletionSink = { captured: undefined };
		const invocationExtName = `${INVOCATION_EXTENSION_PREFIX}${++this.invocationCounter}`;
		const invocationExtension = createInvocationExtension({
			name: invocationExtName,
			effect,
			sink,
			...(this.options.schemaRegistry === undefined ? {} : { schemaRegistry: this.options.schemaRegistry }),
			...(overrides?.customTools === undefined ? {} : { customTools: overrides.customTools }),
			...(overrides?.strictFinish === undefined ? {} : { strictFinish: overrides.strictFinish }),
			...(overrides?.samplingParams === undefined ? {} : { samplingParams: overrides.samplingParams }),
		});

		this.options.registry.install(invocationExtension);
		this.activeExtensions.add(invocationExtension);

		const waitCancel = withCancel(BACKGROUND_CONTEXT);
		let live: LiveInvocation | undefined;

		try {
			const agentChange = this.buildAgentChange(invocationExtension, {
				...(model === undefined ? {} : { model }),
				...(thinkingLevel === undefined ? {} : { thinkingLevel }),
				instructions,
				cwd,
				...(overrides?.maxTurns === undefined ? {} : { maxTurns: overrides.maxTurns }),
				...(overrides?.extensions === undefined ? {} : { extensions: overrides.extensions }),
				...(toolNames === undefined ? {} : { toolNames }),
			});
			const opened = await this.openOrCreateConversation(effect, runOptions, agentChange);
			if (this.isStopped(key, generation)) {
				return;
			}
			const { conversation, restored } = opened;

			live = {
				conversation,
				effect,
				sink,
				generation,
				invocationExtension,
				cancelWait: waitCancel.cancel,
			};
			this.live.set(key, live);

			this.updateProgress(effect, {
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

			live.detachProgress = await this.attachProgress(live, definition);
			if (this.isStopped(key, generation)) {
				return;
			}

			if (restored && shouldRecoverRestoredFinish(runOptions)) {
				const entries = await readAllConversationEntries(conversation, waitCancel.context);
				if (this.isStopped(key, generation)) {
					return;
				}
				const captured = await findCapturedFinishInEntries(entries, effect, this.options.schemaRegistry);
				if (this.isStopped(key, generation)) {
					return;
				}
				if (captured !== undefined) {
					sink.captured = captured;
					await this.finishTurn(key, generation, emit, live);
					return;
				}
			}

			const prompt = restored
				? (runOptions.resumePrompt ?? buildResumePrompt(effect))
				: [runOptions.resumePrompt, buildTaskPrompt(effect, reads)]
						.filter((part): part is string => part !== undefined)
						.join("\n\n");

			const submission = await conversation.submit({ type: "input", content: prompt }, waitCancel.context);
			await submission.wait(waitCancel.context);
			await conversation.waitForIdle(waitCancel.context);
			if (this.isStopped(key, generation)) {
				return;
			}
			await this.finishTurn(key, generation, emit, live);
		} finally {
			waitCancel.cancel();
			if (live !== undefined) {
				if (this.live.get(key) === live) {
					this.live.delete(key);
				}
				await live.detachProgress?.().catch(() => undefined);
			}
			if (this.activeExtensions.delete(invocationExtension)) {
				this.options.registry.uninstall(invocationExtension);
			}
		}
	}

	private async openOrCreateConversation(
		effect: AgentEffect,
		runOptions: RunOptions,
		agentChange: AgentChange,
	): Promise<{ conversation: Conversation; restored: boolean }> {
		const durableKey = sessionIdForAttempt(effect.sessionId, runOptions.sessionAttempt);

		// Explicit resume/reentry targeting a specific existing conversation ID.
		if (!runOptions.forceNewSession && runOptions.resumeConversationId !== undefined) {
			const existing = await this.options.harness.conversation(runOptions.resumeConversationId, BACKGROUND_CONTEXT);
			if (existing !== undefined) {
				await existing.configure(agentChange, BACKGROUND_CONTEXT);
				return { conversation: existing, restored: true };
			}
		}

		// Crash/nudge recovery on the same durable attempt key.
		if (!runOptions.forceNewSession) {
			const mappedId = await lookupDurableConversationId(this.options.harness, durableKey, BACKGROUND_CONTEXT);
			if (mappedId !== undefined) {
				const existing = await this.options.harness.conversation(mappedId, BACKGROUND_CONTEXT);
				if (existing !== undefined) {
					await existing.configure(agentChange, BACKGROUND_CONTEXT);
					return { conversation: existing, restored: true };
				}
			}
		}

		const conversation = await this.options.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: agentChange,
			},
			BACKGROUND_CONTEXT,
		);
		await recordDurableConversationId(this.options.harness, durableKey, conversation.id, BACKGROUND_CONTEXT);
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
					.filter((ext) => !ext.name.startsWith(INVOCATION_EXTENSION_PREFIX) && !removeSet.has(ext.name));
				rawExtensions = [...base, ...(spec.add ?? []).map(resolveExt), invocationExtension];
			}
		} else if (this.options.baseExtensions !== undefined) {
			rawExtensions = [...this.options.baseExtensions.map(resolveExt), invocationExtension];
		} else {
			// Select an explicit array excluding sibling concurrent `hyperchart-invocation:*` extensions
			// so concurrent invocations sharing one Harness never see each other's `finish` schema.
			const base = snapshot.installed().filter((ext) => !ext.name.startsWith(INVOCATION_EXTENSION_PREFIX));
			rawExtensions = [...base, invocationExtension];
		}
		// Always ensure Hyperchart's durable tasks extension is active on the conversation.
		if (!rawExtensions.some((ext) => ext.name === HyperchartDurableTasksExtension.name)) {
			rawExtensions.push(HyperchartDurableTasksExtension);
		}
		const extensions: AgentChange["extensions"] = rawExtensions;

		let tools: ToolRegistration[] | undefined;
		if (config.toolNames !== undefined) {
			const wanted = new Set(config.toolNames);
			const matched: ToolRegistration[] = [];
			const seen = new Set<string>();
			// Prefer invocationExtension's own tools (e.g. `finish` and customTools) first.
			for (const tool of invocationExtension.tools ?? []) {
				if (wanted.has(tool.name) && !seen.has(tool.name)) {
					matched.push(tool);
					seen.add(tool.name);
				}
			}
			for (const entry of snapshot.tools()) {
				if (wanted.has(entry.tool.name) && !seen.has(entry.tool.name)) {
					matched.push(entry.tool);
					seen.add(entry.tool.name);
				}
			}
			tools = matched;
		}

		return {
			...(config.model === undefined ? {} : { model: config.model }),
			...(config.thinkingLevel === undefined ? {} : { thinkingLevel: config.thinkingLevel }),
			instructions: config.instructions,
			cwd: config.cwd,
			extensions,
			...(tools === undefined ? {} : { tools }),
			...(config.maxTurns === undefined ? {} : { maxTurns: config.maxTurns }),
		};
	}

	private async finishTurn(
		key: string,
		generation: number,
		emit: EmitAgentOutcome,
		live: LiveInvocation,
	): Promise<void> {
		const [entries, liveDoc, usageDoc] = await Promise.all([
			readAllConversationEntries(live.conversation, BACKGROUND_CONTEXT),
			this.options.harness.snapshot(LiveDoc, live.conversation.id, BACKGROUND_CONTEXT),
			this.options.harness.snapshot(UsageDoc, live.conversation.id, BACKGROUND_CONTEXT),
		]);
		const usage = usageFromDurableState(usageDoc);
		if (usage.totalTokens > 0) {
			this.updateProgress(live.effect, { tokenCount: usage.totalTokens });
		}
		const outcome = await evaluateAgentTurn({
			effect: live.effect,
			sink: live.sink,
			isCancelled: () => this.isStopped(key, generation),
			lastAssistantText: () => lastAssistantTextFromEntries(entries),
			lastAssistantError: () => lastErrorFromDurableState(entries, liveDoc),
			checkArtifacts: () => checkEffectArtifacts(live.effect, this.options.workDir, this.options.schemaRegistry),
		});
		if (outcome !== undefined) {
			this.safeEmit(key, generation, emit, outcome);
		}
	}

	private async attachProgress(live: LiveInvocation, definition: AgentDefinition): Promise<() => Promise<void>> {
		if (this.options.sessionProgress === undefined) {
			return async () => {};
		}
		const watchCancel = withCancel(BACKGROUND_CONTEXT);
		const watch = await live.conversation.watch(watchCancel.context);
		live.watch = watch;

		const publishView = (view: ConversationView) => {
			if (this.isStopped(actionUidKey(live.effect.actionUid), live.generation)) {
				return;
			}
			const liveState = view.docs["pi.live"] as LiveState | undefined;
			const usageState = view.docs["pi.usage"] as UsageState | undefined;
			const usage = usageFromDurableState(usageState);
			const assistantEntries = view.entries.filter((entry) => AssistantEntry.is(entry));
			const toolCalls = assistantEntries.reduce((sum, entry) => {
				const msg = entry.model?.[0];
				if (msg?.role !== "assistant" || !Array.isArray(msg.content)) {
					return sum;
				}
				return sum + msg.content.filter((block) => block.type === "toolCall").length;
			}, 0);
			const activeTool = liveState?.tools?.find((slot) => slot.status === "running" || slot.status === "pending");
			const partial = liveState?.generation?.message;
			const partialText = partial === undefined ? undefined : extractAssistantText(partial.content);
			const partialReasoning = partial === undefined ? undefined : extractAssistantThinking(partial.content);
			const lastText = lastAssistantTextFromEntries(view.entries);
			const patch: SessionProgressPatch = {
				actionName: definition.name,
				status: "running",
				turnCount: assistantEntries.length,
				toolCount: toolCalls,
				...(usage.totalTokens > 0 ? { tokenCount: usage.totalTokens } : {}),
				currentTool: activeTool?.name,
				currentText: partialText === undefined ? undefined : previewText(partialText, 240),
				currentReasoning: partialReasoning === undefined ? undefined : previewText(partialReasoning, 240),
				...(lastText === undefined ? {} : { lastMessage: previewText(lastText, 240) }),
			};
			this.updateProgress(live.effect, patch);
		};

		publishView(watch.value);
		watch.start(async (call) => {
			if (call.kind === "value") {
				publishView(call.value);
			}
		});

		let detached = false;
		return async () => {
			if (detached) {
				return;
			}
			detached = true;
			watchCancel.cancel();
			await watch.stop().catch(() => undefined);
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

	private safeEmit(key: string, generation: number, emit: EmitAgentOutcome, outcome: AgentOutcome): void {
		if (this.isStopped(key, generation)) {
			return;
		}
		const live = this.live.get(key);
		if (live !== undefined) {
			if (outcome.kind === "completed") {
				this.updateProgress(live.effect, {
					status: outcome.event.type === "FAILED" ? "failed" : "completed",
					completedAt: Date.now(),
					currentTool: undefined,
					currentToolArgs: undefined,
					currentToolStartedAt: undefined,
					currentText: undefined,
					currentReasoning: undefined,
				});
			} else {
				this.updateProgress(live.effect, {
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
		}
		emit(outcome);
	}

	private handleRunFailure(
		key: string,
		generation: number,
		effect: AgentEffect,
		emit: EmitAgentOutcome,
		error: unknown,
	): void {
		if (this.isStopped(key, generation)) {
			return;
		}
		const message = errorMessage(error);
		this.updateProgress(effect, {
			status: "failed",
			completedAt: Date.now(),
			error: message,
			currentTool: undefined,
			currentToolArgs: undefined,
			currentToolStartedAt: undefined,
			currentText: undefined,
			currentReasoning: undefined,
		});
		emit({
			kind: "failed",
			failure: { kind: "runtime", retryable: false, message },
		});
	}

	private updateProgress(effect: AgentEffect, patch: SessionProgressPatch): void {
		if (this.options.sessionProgress === undefined) {
			return;
		}
		void this.options.sessionProgress
			.patchSessionProgress(effect.actionUid, effect.id, patch, this.options.branchId)
			.catch(() => {});
	}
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

function lastErrorFromDurableState(
	entries: readonly EntryRecord[],
	liveState: LiveState | undefined,
): string | undefined {
	const runFailure = liveState?.runFailure;
	if (runFailure !== undefined && runFailure.reason !== "aborted" && runFailure.reason !== "reset") {
		return runFailure.detail ?? `Durable run ended with ${runFailure.reason}`;
	}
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
