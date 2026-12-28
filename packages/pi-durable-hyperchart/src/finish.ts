import type { JsonValue } from "@earendil-works/chord/json";
import {
	validateToolArguments,
	type Message,
	type SystemMessage,
	type Tool,
	type ToolCall,
	type ToolResultMessage,
} from "@earendil-works/pi-ai";
import {
	AssistantEntry,
	defineDoc,
	defineExtension,
	defineTask,
	defineTool,
	GenerationTask,
	hook,
	hookTask,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
	type AfterToolsDecision,
	type EntryId,
	type EntryRecord,
	type Extension,
	type JsonObject,
	type SettledSubmissionRecord,
	type ToolDiagnostic,
	type ToolRegistration,
} from "@earendil-works/pi-durable";
import { type Schema, unsafe } from "@earendil-works/pi-schema";
import type { AgentEffect } from "@surprisal/hyperchart/internal/core/machine";
import type { SchemaRegistryLike as SchemaRegistry } from "@surprisal/hyperchart/internal/core/schema_registry";
import type { ChartEvent } from "@surprisal/hyperchart/internal/core/types";
import { errorMessage } from "@surprisal/hyperchart/internal/utils/errors";
import {
	buildFinishSchema,
	finishableEvents,
	validateFinishParams,
	type FinishParams,
} from "@surprisal/hyperchart/runtime";

export { finishableEvents, validateFinishParams };

export type HyperchartInvocationState = {
	finishSchema?: JsonObject;
	strictFinish?: boolean;
	samplingParams?: Record<string, JsonValue>;
	invocationId?: string;
	actionUid?: {
		chart: string;
		state: string;
		action: string;
	};
};

export const HyperchartInvocationDoc = defineDoc<HyperchartInvocationState>({
	kind: "hyperchart.invocation",
	version: 1,
	scope: "conversation",
	history: "latest",
	fork: "initial",
	initial: () => ({}),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 16,
});

export const FINISH_TOOL_NAME = "finish";

export const HYPERCHART_EXTENSION_NAME = "hyperchart";

export const HYPERCHART_FINISH_TOOL_MARKER: unique symbol = Symbol.for("surprisal.hyperchart.finishTool");

const FINISH_TOOL_DESCRIPTION = "Call exactly once when the task is complete. This ends the assignment.";

const OPEN_FINISH_SCHEMA: Schema<Record<string, unknown>> = unsafe<Record<string, unknown>>({
	type: "object",
	additionalProperties: true,
} as Schema<Record<string, unknown>>);

// Survives object-spread wrappers such as Pi Roam's installedTool.
export function isHyperchartFinishTool(tool: ToolRegistration): boolean {
	return (tool as unknown as Record<symbol, unknown>)[HYPERCHART_FINISH_TOOL_MARKER] === true;
}

const INFRASTRUCTURE_TOOL_DIAGNOSTIC_CODES = new Set([
	"aborted",
	"restart_limit",
	"interrupted",
	"tool_unavailable",
	"blocked",
	"tool_error",
	"faulted",
	"orphaned",
]);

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

export const HyperchartFinishTool: ToolRegistration & {
	readonly direct: true;
	readonly [HYPERCHART_FINISH_TOOL_MARKER]: true;
} = Object.assign(
	defineTool({
		name: FINISH_TOOL_NAME,
		description: FINISH_TOOL_DESCRIPTION,
		parameters: OPEN_FINISH_SCHEMA,
		callers: ["model"],
		replay: "safe",
		async execute(args, api, context) {
			const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
			if (invocation?.finishSchema === undefined) {
				return {
					isError: true,
					output: [{ type: "text", text: "finish tool is not enabled for this conversation" }],
				};
			}
			return {
				output: [{ type: "text", text: "Received." }],
				details: args as JsonValue,
			};
		},
	}),
	{
		direct: true as const,
		[HYPERCHART_FINISH_TOOL_MARKER]: true as const,
	},
) as ToolRegistration & {
	readonly direct: true;
	readonly [HYPERCHART_FINISH_TOOL_MARKER]: true;
};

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

export function withSamplingParams(payload: unknown, params: Readonly<Record<string, unknown>>): unknown {
	return isRecord(payload) ? { ...payload, ...params } : undefined;
}

export const HyperchartExtension: Extension = defineExtension({
	name: HYPERCHART_EXTENSION_NAME,
	tools: [HyperchartFinishTool],
	tasks: [TerminateRoundTask],
	hooks: [
		hook(GenerationTask, {
			beforeRequest: async (request, api, context) => {
				const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				const finishSchema = invocation?.finishSchema;
				const nextMessages: Message[] = [];
				let changed = false;

				for (const message of request.messages) {
					if (message.role !== "system") {
						nextMessages.push(message);
						continue;
					}
					const next = transformSystemMessageForFinish(message, finishSchema);
					if (next !== message) {
						changed = true;
					}
					if (next !== undefined) {
						nextMessages.push(next);
					}
				}

				return changed ? { messages: nextMessages } : undefined;
			},
			beforeProviderRequest: async (request, api, context) => {
				const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				if (invocation === undefined) {
					return undefined;
				}
				let payload = request.payload;
				let changed = false;
				if (invocation.strictFinish === true) {
					const marked = markFinishStrict(payload);
					if (marked !== undefined) {
						payload = marked;
						changed = true;
					}
				}
				if (invocation.samplingParams !== undefined) {
					const withSampling = withSamplingParams(payload, invocation.samplingParams);
					if (withSampling !== undefined) {
						payload = withSampling;
						changed = true;
					}
				}
				return changed ? { payload } : undefined;
			},
			afterTools: async (assistantEntryId, _results, api, context) => {
				const assistant = await api.entry(AssistantEntry, assistantEntryId, context);
				const message = assistant?.model?.[0];
				if (message?.role !== "assistant") {
					return undefined;
				}
				const calledFinish = message.content.some(
					(block): block is ToolCall => block.type === "toolCall" && block.name === FINISH_TOOL_NAME,
				);
				if (!calledFinish) {
					return undefined;
				}
				const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				if (invocation?.finishSchema === undefined) {
					return undefined;
				}
				return { tasks: [hookTask(TerminateRoundTask, null)] };
			},
		}),
	],
});

function transformSystemMessageForFinish(
	message: SystemMessage,
	finishSchema: Record<string, unknown> | undefined,
): SystemMessage | undefined {
	const hasFinishAdded = message.toolsAdded?.some((tool) => tool.name === FINISH_TOOL_NAME) === true;
	const hasFinishRemoved = message.toolsRemoved?.some((tool) => tool.name === FINISH_TOOL_NAME) === true;
	if (!hasFinishAdded && !hasFinishRemoved) {
		return message;
	}

	if (finishSchema !== undefined) {
		if (!hasFinishAdded || message.toolsAdded === undefined) {
			return message;
		}
		return {
			...message,
			toolsAdded: message.toolsAdded.map((tool) =>
				tool.name === FINISH_TOOL_NAME ? { ...tool, parameters: finishSchema as unknown as Tool["parameters"] } : tool,
			),
		};
	}

	const filteredAdded = message.toolsAdded?.filter((tool) => tool.name !== FINISH_TOOL_NAME);
	const filteredRemoved = message.toolsRemoved?.filter((tool) => tool.name !== FINISH_TOOL_NAME);
	const next: SystemMessage = { ...message };
	if (filteredAdded === undefined || filteredAdded.length === 0) {
		delete next.toolsAdded;
	} else {
		next.toolsAdded = filteredAdded;
	}
	if (filteredRemoved === undefined || filteredRemoved.length === 0) {
		delete next.toolsRemoved;
	} else {
		next.toolsRemoved = filteredRemoved;
	}
	return isEmptySystemMessage(next) ? undefined : next;
}

function isEmptySystemMessage(message: SystemMessage): boolean {
	const hasText = typeof message.content === "string" ? message.content.trim().length > 0 : message.content.length > 0;
	const hasSections = message.sections !== undefined && Object.keys(message.sections).length > 0;
	const hasToolsAdded = message.toolsAdded !== undefined && message.toolsAdded.length > 0;
	const hasToolsRemoved = message.toolsRemoved !== undefined && message.toolsRemoved.length > 0;
	return !hasText && !hasSections && !hasToolsAdded && !hasToolsRemoved;
}

export type FinishReadOutcome = Readonly<{
	captured?: ChartEvent;
	rejection?: string;
	infrastructureError?: Readonly<{ code: string; message: string }>;
}>;

export type ReadFinishOutcomeOptions = Readonly<{
	settled?: SettledSubmissionRecord;
	fromEntryId?: EntryId;
	schemaRegistry?: SchemaRegistry;
	strictFinish?: boolean;
}>;

type StoredToolResult = Readonly<{
	message: ToolResultMessage;
	diagnostics: readonly ToolDiagnostic[];
}>;

export async function readFinishOutcome(
	entries: readonly EntryRecord[],
	effect: AgentEffect,
	options: ReadFinishOutcomeOptions = {},
): Promise<FinishReadOutcome> {
	const window = selectFinishScanWindow(entries, options.settled, options.fromEntryId);
	if (window.length === 0) {
		return {};
	}

	const resultsByCallId = new Map<string, StoredToolResult>();
	for (const entry of window) {
		if (!ToolResultEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "toolResult" || message.toolName !== FINISH_TOOL_NAME) {
			continue;
		}
		const diagnostics = Array.isArray(entry.data?.diagnostics) ? entry.data.diagnostics : [];
		resultsByCallId.set(message.toolCallId, { message, diagnostics });
	}

	const exactFinishTool: Tool = {
		name: FINISH_TOOL_NAME,
		description: FINISH_TOOL_DESCRIPTION,
		parameters: buildFinishSchema(effect, { strict: options.strictFinish === true }) as unknown as Tool["parameters"],
	};

	let firstRejection: string | undefined;
	let firstInfraError: Readonly<{ code: string; message: string }> | undefined;

	for (const entry of window) {
		if (!AssistantEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "assistant") {
			continue;
		}
		const finishCalls = message.content.filter(
			(block): block is ToolCall => block.type === "toolCall" && block.name === FINISH_TOOL_NAME,
		);
		if (finishCalls.length === 0) {
			continue;
		}
		if (finishCalls.length > 1) {
			for (const call of finishCalls) {
				const result = resultsByCallId.get(call.id);
				if (result?.message.isError) {
					const infra = result.diagnostics.find(
						(diag) => diag.code !== undefined && INFRASTRUCTURE_TOOL_DIAGNOSTIC_CODES.has(diag.code),
					);
					if (infra !== undefined) {
						firstInfraError ??= { code: infra.code ?? "tool_error", message: infra.message };
					}
				}
			}
			if (firstInfraError === undefined) {
				firstRejection ??= `finish must be called at most once per turn (received ${finishCalls.length} calls)`;
			}
			continue;
		}

		const block = finishCalls[0];
		if (block === undefined) {
			continue;
		}
		const result = resultsByCallId.get(block.id);
		if (result === undefined) {
			continue;
		}
		if (result.message.isError) {
			const infra = result.diagnostics.find(
				(diag) => diag.code !== undefined && INFRASTRUCTURE_TOOL_DIAGNOSTIC_CODES.has(diag.code),
			);
			if (infra !== undefined) {
				firstInfraError ??= { code: infra.code ?? "tool_error", message: infra.message };
			} else {
				firstRejection ??= extractToolResultErrorText(result);
			}
			continue;
		}

		const rawArgs = isRecord(result.message.details) ? result.message.details : block.arguments;
		let coercedArgs: unknown;
		try {
			coercedArgs = validateToolArguments(exactFinishTool, {
				type: "toolCall",
				id: block.id,
				name: FINISH_TOOL_NAME,
				arguments: isRecord(rawArgs) ? rawArgs : {},
			});
		} catch (error) {
			firstRejection ??= errorMessage(error);
			continue;
		}

		const validated = await validateFinishParams(effect, coercedArgs as FinishParams, options.schemaRegistry);
		if (validated.ok) {
			return { captured: validated.event };
		}
		firstRejection ??= validated.errors.join("\n");
	}

	if (firstRejection !== undefined) {
		return { rejection: firstRejection };
	}
	if (firstInfraError !== undefined) {
		return { infrastructureError: firstInfraError };
	}
	return {};
}

function selectFinishScanWindow(
	entries: readonly EntryRecord[],
	settled: SettledSubmissionRecord | undefined,
	fromEntryId?: EntryId,
): readonly EntryRecord[] {
	if (settled?.status === "done" && settled.answer !== undefined) {
		const answerIndex = entries.findIndex((entry) => entry.id === settled.answer);
		if (answerIndex >= 0) {
			// Scan forward from settled.answer so a steer follow-up or post-crash retry turn is still picked up.
			return entries.slice(answerIndex);
		}
	}

	if (fromEntryId !== undefined) {
		const fromIndex = entries.findIndex((entry) => entry.id === fromEntryId);
		if (fromIndex >= 0) {
			return entries.slice(fromIndex + 1);
		}
	}

	let lastBoundary = -1;
	for (let index = 0; index < entries.length; index += 1) {
		const entry = entries[index];
		if (entry !== undefined && (UserEntry.is(entry) || ResetEntry.is(entry))) {
			lastBoundary = index;
		}
	}
	return entries.slice(lastBoundary + 1);
}

function extractToolResultErrorText(result: StoredToolResult): string {
	const fromContent = result.message.content
		.flatMap((block) => (block.type === "text" ? [block.text] : []))
		.join("\n")
		.trim();
	if (fromContent.length > 0) {
		return fromContent;
	}
	const fromDiagnostics = result.diagnostics
		.map((diag) => diag.message.trim())
		.filter(Boolean)
		.join("\n");
	return fromDiagnostics.length > 0 ? fromDiagnostics : "finish tool call failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
