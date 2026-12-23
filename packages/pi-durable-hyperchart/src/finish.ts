import type { JsonValue } from "@earendil-works/chord/json";
import {
	AssistantEntry,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	hook,
	hookTask,
	ResetEntry,
	ToolResultEntry,
	ToolTask,
	UserEntry,
	type AfterToolsDecision,
	type ConversationId,
	type EntryRecord,
	type Extension,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { type Schema, unsafe } from "@earendil-works/pi-schema";
import type { AgentEffect } from "@surprisal/hyperchart/internal/core/machine";
import type { SchemaRegistryLike as SchemaRegistry } from "@surprisal/hyperchart/internal/core/schema_registry";
import type { ChartEvent } from "@surprisal/hyperchart/internal/core/types";
import {
	buildFinishSchema,
	finishableEvents,
	validateFinishParams,
	type CompletionSink,
	type FinishParams,
} from "@surprisal/hyperchart/runtime";
import { HyperchartSessionsDoc } from "./sessions_doc.js";

export { finishableEvents, validateFinishParams };
export type { CompletionSink };

export const FINISH_TOOL_NAME = "finish";

export const INVOCATION_EXTENSION_PREFIX = "hyperchart-invocation:";

/**
 * Returns `true` when `extension` is a transient per-invocation Hyperchart extension
 * (`hyperchart-invocation:*`). Shared `Harness` hosts (such as Pi Roam) should filter these out of
 * default `settings.extensions` so non-Hyperchart conversations do not inherit them.
 */
export function isHyperchartInvocationExtension(extension: Extension | string): boolean {
	const name = typeof extension === "string" ? extension : extension.name;
	return name.startsWith(INVOCATION_EXTENSION_PREFIX);
}

/** Mutable cell binding a per-invocation extension's tools and hooks to one Pi Durable conversation. */
export type InvocationTarget = {
	conversationId?: ConversationId;
};

function matchesTargetConversation(target: InvocationTarget | undefined, conversationId: ConversationId): boolean {
	if (target === undefined) {
		return true;
	}
	return target.conversationId !== undefined && conversationId === target.conversationId;
}

/**
 * Durable `afterTools` task that terminates a generation round whenever the round contained a
 * `finish` call (accepted or rejected), even if the model called other tools in parallel.
 */
export const TerminateRoundTask = defineTask<null, { phase: "run" }, AfterToolsDecision>({
	name: "hyperchart.terminateRound",
	version: 1,
	initial: () => ({ phase: "run" }),
	phases: {
		run: async (_task, runtime, context) => {
			await runtime.commit(
				() => ({ status: "terminal", outcome: { status: "completed", result: { terminate: true } } }),
				context,
			);
		},
	},
	abort: async (_task, runtime, context) => {
		await runtime.commit(() => ({ status: "terminal", outcome: { status: "aborted" } }), context);
	},
});

export function createDurableFinishTool(
	effect: AgentEffect,
	sink: CompletionSink,
	registry?: SchemaRegistry,
	options: { strict?: boolean; target?: InvocationTarget } = {},
): ToolRegistration {
	return defineTool({
		name: FINISH_TOOL_NAME,
		description: "Call exactly once when the task is complete. This ends the assignment.",
		parameters: unsafe<Record<string, unknown>>(buildFinishSchema(effect, options) as Schema<Record<string, unknown>>),
		async execute(args, api) {
			if (!matchesTargetConversation(options.target, api.conversationId)) {
				return {
					isError: true,
					output: [{ type: "text", text: "finish tool is not bound to this conversation" }],
				};
			}
			const result = await validateFinishParams(effect, args as FinishParams, registry);
			if (!result.ok) {
				const text = result.errors.join("\n");
				sink.rejection = text;
				return {
					isError: true,
					output: [{ type: "text", text }],
					control: { terminate: true },
				};
			}
			if (sink.captured !== undefined) {
				const text = "finish has already been called for this assignment";
				sink.rejection = text;
				return {
					isError: true,
					output: [{ type: "text", text }],
					control: { terminate: true },
				};
			}
			sink.captured = result.event;
			return {
				output: [{ type: "text", text: "Recorded. You may stop now." }],
				details: result.event as JsonValue,
				control: { terminate: true },
			};
		},
	}) as ToolRegistration;
}

/**
 * Marks the `finish` function strict in the provider request payload so providers with strict
 * tool calls constrain arguments during decoding. Leaves non-OpenAI shapes unchanged.
 */
export function markFinishStrict(payload: unknown): unknown {
	if (!isRecord(payload) || !Array.isArray(payload.tools)) {
		return undefined;
	}
	let marked = false;
	const tools = payload.tools.map((tool: unknown) => {
		if (!isRecord(tool) || tool.type !== "function") {
			return tool;
		}
		if (isRecord(tool.function) && tool.function.name === FINISH_TOOL_NAME) {
			marked = true;
			return { ...tool, function: { ...tool.function, strict: true } };
		}
		if (tool.name === FINISH_TOOL_NAME) {
			marked = true;
			return { ...tool, strict: true };
		}
		return tool;
	});
	return marked ? { ...payload, tools } : undefined;
}

/** Writes sampling parameters (temperature, top_p, ...) onto the top-level provider payload. */
export function withSamplingParams(payload: unknown, params: Readonly<Record<string, unknown>>): unknown {
	if (!isRecord(payload)) {
		return undefined;
	}
	return { ...payload, ...params };
}

export type InvocationExtensionOptions = Readonly<{
	name: string;
	effect: AgentEffect;
	sink: CompletionSink;
	target: InvocationTarget;
	schemaRegistry?: SchemaRegistry;
	customTools?: readonly ToolRegistration[];
	strictFinish?: boolean;
	samplingParams?: Readonly<Record<string, unknown>>;
}>;

export const HYPERCHART_TASKS_EXTENSION_NAME = "hyperchart-durable-tasks";

/**
 * Shared extension registering Hyperchart's durable hook tasks and `afterTools` round termination
 * once per Harness registry. Keeping `afterTools` on this permanent extension ensures that even if
 * a crashed Hyperchart conversation wakes up on a reopened shared `Harness` before an executor
 * reinstalls its per-invocation extension, any `finish` tool call still terminates the round
 * immediately instead of looping. Non-Hyperchart conversations are ignored via `HyperchartSessionsDoc`.
 */
export const HyperchartDurableTasksExtension: Extension = defineExtension({
	name: HYPERCHART_TASKS_EXTENSION_NAME,
	tasks: [TerminateRoundTask],
	hooks: [
		hook(GenerationTask, {
			afterTools: async (_assistant, results, api, context) => {
				const sessions = await api.snapshot(HyperchartSessionsDoc, context);
				if (sessions === undefined || !Object.values(sessions.conversations).includes(api.conversationId)) {
					return undefined;
				}
				for (const entryId of results) {
					const entry = await api.entry(ToolResultEntry, entryId, context);
					const message = entry?.model?.[0];
					if (message?.role === "toolResult" && message.toolName === FINISH_TOOL_NAME) {
						return { tasks: [hookTask(TerminateRoundTask, null)] };
					}
				}
				return undefined;
			},
		}),
	],
});

function bindToolToConversation(tool: ToolRegistration, target: InvocationTarget): ToolRegistration {
	const originalCancel = tool.cancel;
	return {
		...tool,
		async execute(args, api, context) {
			if (!matchesTargetConversation(target, api.conversationId)) {
				return {
					isError: true,
					output: [{ type: "text", text: `Tool '${tool.name}' is not bound to this conversation` }],
				};
			}
			return tool.execute(args, api, context);
		},
		...(originalCancel === undefined
			? {}
			: {
					async cancel(args, api, context) {
						if (!matchesTargetConversation(target, api.conversationId)) {
							return;
						}
						return originalCancel.call(tool, args, api, context);
					},
				}),
	};
}

/**
 * Builds the per-invocation Pi Durable extension that provides the typed `finish` tool, custom
 * invocation tools, rejected-finish turn termination, and optional provider payload transforms.
 */
export function createInvocationExtension(options: InvocationExtensionOptions): Extension {
	const finishTool = createDurableFinishTool(options.effect, options.sink, options.schemaRegistry, {
		strict: options.strictFinish === true,
		target: options.target,
	});
	const boundCustomTools = (options.customTools ?? []).map((tool) => bindToolToConversation(tool, options.target));
	return defineExtension({
		name: options.name,
		tools: [...boundCustomTools, finishTool],
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result, api) => {
					if (!matchesTargetConversation(options.target, api.conversationId)) {
						return undefined;
					}
					if (call.name !== FINISH_TOOL_NAME || !result.isError) {
						return undefined;
					}
					if (options.sink.rejection === undefined) {
						options.sink.rejection = extractErrorText(result.output, result.diagnostics);
					}
					return {
						...result,
						control: { ...result.control, terminate: true },
					};
				},
			}),
			hook(GenerationTask, {
				beforeProviderRequest: (request, api) => {
					if (!matchesTargetConversation(options.target, api.conversationId)) {
						return undefined;
					}
					let payload = request.payload;
					let changed = false;
					if (options.strictFinish === true) {
						const strictPayload = markFinishStrict(payload);
						if (strictPayload !== undefined) {
							payload = strictPayload;
							changed = true;
						}
					}
					if (options.samplingParams !== undefined) {
						const sampledPayload = withSamplingParams(payload, options.samplingParams);
						if (sampledPayload !== undefined) {
							payload = sampledPayload;
							changed = true;
						}
					}
					return changed ? { payload } : undefined;
				},
			}),
		],
	});
}

/**
 * Recovers a valid `finish` completion already recorded after the latest user input in a restored
 * Pi Durable conversation so a crash right after `finish` committed does not trigger another model
 * turn, while stale `finish` calls from earlier user turns are ignored.
 */
export async function findCapturedFinishInEntries(
	entries: readonly EntryRecord[],
	effect: AgentEffect,
	registry?: SchemaRegistry,
): Promise<ChartEvent | undefined> {
	let lastUser = -1;
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (entry !== undefined && (UserEntry.is(entry) || ResetEntry.is(entry))) {
			lastUser = index;
		}
	}
	const tail = entries.slice(lastUser + 1);

	const callsById = new Map<string, Record<string, unknown>>();
	for (const entry of tail) {
		if (!AssistantEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "assistant" || !Array.isArray(message.content)) {
			continue;
		}
		for (const block of message.content) {
			if (block.type === "toolCall" && block.name === FINISH_TOOL_NAME && isRecord(block.arguments)) {
				callsById.set(block.id, block.arguments);
			}
		}
	}

	for (let index = tail.length - 1; index >= 0; index -= 1) {
		const entry = tail[index];
		if (entry === undefined || !ToolResultEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || message.toolName !== FINISH_TOOL_NAME || message.isError) {
			continue;
		}
		const fromDetails = isRecord(message.details) ? message.details : undefined;
		if (fromDetails !== undefined && typeof fromDetails.type === "string") {
			const params: FinishParams = {
				event: fromDetails.type,
				...(Object.hasOwn(fromDetails, "output") ? { output: fromDetails.output } : {}),
			};
			const checked = await validateFinishParams(effect, params, registry);
			if (checked.ok) {
				return checked.event;
			}
		}
		const callArgs = callsById.get(message.toolCallId);
		if (callArgs !== undefined) {
			const checked = await validateFinishParams(effect, callArgs as FinishParams, registry);
			if (checked.ok) {
				return checked.event;
			}
		}
	}
	return undefined;
}

function extractErrorText(
	output: readonly { type: string; text?: string }[] | undefined,
	diagnostics: readonly { message: string }[] | undefined,
): string {
	const text = (output ?? [])
		.filter((part): part is { type: "text"; text: string } => part.type === "text" && typeof part.text === "string")
		.map((part) => part.text)
		.join("\n")
		.trim();
	if (text.length > 0) {
		return text;
	}
	const diag = (diagnostics ?? [])
		.map((item) => item.message)
		.join("\n")
		.trim();
	return diag.length > 0 ? diag : "finish call was rejected";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}
