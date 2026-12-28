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
	markFinishStrict,
	validateFinishParams,
	withSamplingParams,
	type FinishParams,
} from "@surprisal/hyperchart/runtime";

export { markFinishStrict, withSamplingParams };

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

const FINISH_TOOL_DESCRIPTION = "Call exactly once when the task is complete. This ends the assignment.";

const OPEN_FINISH_SCHEMA: Schema<Record<string, unknown>> = unsafe<Record<string, unknown>>({
	type: "object",
	additionalProperties: true,
} as Schema<Record<string, unknown>>);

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

// `direct` makes Pi Roam offer the tool to the model instead of deferring it to code mode.
export const HyperchartFinishTool: ToolRegistration & { readonly direct: true } = {
	...defineTool({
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
	direct: true,
};

export const HyperchartExtension: Extension = defineExtension({
	name: HYPERCHART_EXTENSION_NAME,
	tools: [HyperchartFinishTool],
	tasks: [TerminateRoundTask],
	hooks: [
		hook(GenerationTask, {
			beforeRequest: async (request, api, context) => {
				const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				return {
					messages: request.messages.flatMap((message): Message[] =>
						message.role === "system" ? transformSystemMessageForFinish(message, invocation?.finishSchema) : [message],
					),
				};
			},
			beforeProviderRequest: async (request, api, context) => {
				const invocation = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				let payload: unknown = request.payload;
				if (invocation?.strictFinish === true) {
					payload = markFinishStrict(payload) ?? payload;
				}
				if (invocation?.samplingParams !== undefined) {
					payload = withSamplingParams(payload, invocation.samplingParams) ?? payload;
				}
				return payload === request.payload ? undefined : { payload };
			},
			afterTools: async (assistantEntryId, _results, api, context) => {
				const assistant = await api.entry(AssistantEntry, assistantEntryId, context);
				if (assistant === undefined || finishCallsOf(assistant).length === 0) {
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

function finishCallsOf(entry: EntryRecord): ToolCall[] {
	const message = entry.model?.[0];
	return message?.role === "assistant"
		? message.content.filter((block): block is ToolCall => block.type === "toolCall" && block.name === FINISH_TOOL_NAME)
		: [];
}

/** Injects the invocation's schema into `finish`, or without one drops `finish` and a message left empty by that. */
function transformSystemMessageForFinish(
	message: SystemMessage,
	finishSchema: JsonObject | undefined,
): SystemMessage[] {
	const { toolsAdded, toolsRemoved, ...rest } = message;
	const isFinish = (tool: { name: string }) => tool.name === FINISH_TOOL_NAME;
	if (toolsAdded?.some(isFinish) !== true && toolsRemoved?.some(isFinish) !== true) {
		return [message];
	}
	if (finishSchema !== undefined) {
		const parameters = finishSchema as unknown as Tool["parameters"];
		return toolsAdded === undefined
			? [message]
			: [{ ...message, toolsAdded: toolsAdded.map((tool) => (isFinish(tool) ? { ...tool, parameters } : tool)) }];
	}
	const added = toolsAdded?.filter((tool) => !isFinish(tool)) ?? [];
	const removed = toolsRemoved?.filter((tool) => !isFinish(tool)) ?? [];
	const hasText = typeof rest.content === "string" ? rest.content.trim().length > 0 : rest.content.length > 0;
	if (!hasText && Object.keys(rest.sections ?? {}).length === 0 && added.length === 0 && removed.length === 0) {
		return [];
	}
	return [
		{
			...rest,
			...(added.length === 0 ? {} : { toolsAdded: added }),
			...(removed.length === 0 ? {} : { toolsRemoved: removed }),
		},
	];
}

export type FinishReadOutcome = Readonly<{
	captured?: ChartEvent;
	rejection?: string;
	infrastructureError?: Readonly<{ code: string; message: string }>;
}>;

export type ReadFinishOutcomeOptions = Readonly<{
	/** The input whose answer is read; without it, the latest user input or reset. */
	fromEntryId?: EntryId | undefined;
	schemaRegistry?: SchemaRegistry | undefined;
	strictFinish?: boolean | undefined;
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
	const from = options.fromEntryId ?? entries.filter((entry) => UserEntry.is(entry) || ResetEntry.is(entry)).at(-1)?.id;
	const window = entries.slice(entries.findIndex((entry) => entry.id === from) + 1);

	const exactFinishTool: Tool = {
		name: FINISH_TOOL_NAME,
		description: FINISH_TOOL_DESCRIPTION,
		parameters: buildFinishSchema(effect, { strict: options.strictFinish === true }) as unknown as Tool["parameters"],
	};

	let firstRejection: string | undefined;
	let firstInfraError: Readonly<{ code: string; message: string }> | undefined;

	for (let index = 0; index < window.length; index += 1) {
		const entry = window[index];
		if (entry === undefined || !AssistantEntry.is(entry)) {
			continue;
		}
		const finishCalls = finishCallsOf(entry);
		if (finishCalls.length === 0) {
			continue;
		}

		// Match ToolResultEntry records strictly within this assistant turn so reused toolCallIds
		// in a later steer follow-up turn cannot overwrite an earlier turn's result.
		const roundResults = new Map<string, StoredToolResult>();
		for (let next = index + 1; next < window.length; next += 1) {
			const candidate = window[next];
			if (candidate === undefined) {
				continue;
			}
			if (AssistantEntry.is(candidate)) {
				break;
			}
			if (!ToolResultEntry.is(candidate)) {
				continue;
			}
			const message = candidate.model?.[0];
			if (message?.role !== "toolResult" || message.toolName !== FINISH_TOOL_NAME) {
				continue;
			}
			const diagnostics = Array.isArray(candidate.data?.diagnostics) ? candidate.data.diagnostics : [];
			roundResults.set(message.toolCallId, { message, diagnostics });
		}

		const infra = finishCalls.map((call) => infrastructureErrorOf(roundResults.get(call.id))).find(Boolean);
		if (infra !== undefined) {
			firstInfraError ??= infra;
			continue;
		}
		if (finishCalls.length > 1) {
			firstRejection ??= `finish must be called at most once per turn (received ${finishCalls.length} calls)`;
			continue;
		}
		const block = finishCalls[0];
		const result = block === undefined ? undefined : roundResults.get(block.id);
		if (block === undefined || result === undefined) {
			continue;
		}
		if (result.message.isError) {
			firstRejection ??= extractToolResultErrorText(result);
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

function infrastructureErrorOf(result: StoredToolResult | undefined): FinishReadOutcome["infrastructureError"] {
	const diagnostic = result?.message.isError
		? result.diagnostics.find((diag) => INFRASTRUCTURE_TOOL_DIAGNOSTIC_CODES.has(diag.code ?? ""))
		: undefined;
	return diagnostic === undefined ? undefined : { code: diagnostic.code ?? "tool_error", message: diagnostic.message };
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
