import type { JsonValue } from "@earendil-works/chord/json";
import {
	AssistantEntry,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	hook,
	hookTask,
	ToolResultEntry,
	ToolTask,
	type AfterToolsDecision,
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

export { finishableEvents, validateFinishParams };
export type { CompletionSink };

export const FINISH_TOOL_NAME = "finish";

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
	options: { strict?: boolean } = {},
): ToolRegistration {
	return defineTool({
		name: FINISH_TOOL_NAME,
		description: "Call exactly once when the task is complete. This ends the assignment.",
		parameters: unsafe<Record<string, unknown>>(buildFinishSchema(effect, options) as Schema<Record<string, unknown>>),
		async execute(args) {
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
	schemaRegistry?: SchemaRegistry;
	customTools?: readonly ToolRegistration[];
	strictFinish?: boolean;
	samplingParams?: Readonly<Record<string, unknown>>;
}>;

export const HYPERCHART_TASKS_EXTENSION_NAME = "hyperchart-durable-tasks";

/** Shared extension registering Hyperchart's durable hook tasks once per Harness registry. */
export const HyperchartDurableTasksExtension: Extension = defineExtension({
	name: HYPERCHART_TASKS_EXTENSION_NAME,
	tasks: [TerminateRoundTask],
});

/**
 * Builds the per-invocation Pi Durable extension that provides the typed `finish` tool, custom
 * invocation tools, rejected-finish turn termination, and optional provider payload transforms.
 */
export function createInvocationExtension(options: InvocationExtensionOptions): Extension {
	const finishTool = createDurableFinishTool(options.effect, options.sink, options.schemaRegistry, {
		strict: options.strictFinish === true,
	});
	return defineExtension({
		name: options.name,
		tools: [...(options.customTools ?? []), finishTool],
		hooks: [
			hook(ToolTask, {
				afterTool: (call, result) => {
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
				beforeProviderRequest: (request) => {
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
				afterTools: async (_assistant, results, api, context) => {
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
}

/**
 * Recovers a valid `finish` completion already recorded in a restored Pi Durable conversation so
 * a crash right after `finish` committed does not trigger another model turn.
 */
export async function findCapturedFinishInEntries(
	entries: readonly EntryRecord[],
	effect: AgentEffect,
	registry?: SchemaRegistry,
): Promise<ChartEvent | undefined> {
	const callsById = new Map<string, Record<string, unknown>>();
	for (const entry of entries) {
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

	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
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
