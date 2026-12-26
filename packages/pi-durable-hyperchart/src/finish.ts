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
	/** Exact JSON Schema injected into the static `finish` tool for this invocation via `beforeRequest`. */
	finishSchema?: JsonObject;
	/** Marks the `finish` function `strict: true` in `beforeProviderRequest`. */
	strictFinish?: boolean;
	/** Provider sampling parameters merged onto the request body in `beforeProviderRequest`. */
	samplingParams?: Record<string, JsonValue>;
	/** Active Hyperchart invocation session ID (`effect.sessionId`), readable by static stage tools. */
	invocationId?: string;
	/** Active Hyperchart action UID, readable by static stage tools. */
	actionUid?: {
		chart: string;
		state: string;
		action: string;
	};
};

/**
 * Conversation-scoped Pi Durable document carrying the active Hyperchart invocation's JSON config.
 *
 * Uses `fork: "initial"` so forked or child conversations start empty (`finishSchema === undefined`)
 * and never inherit `finish` or Hyperchart provider hooks.
 */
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

/** Returns `true` when `tool` is Hyperchart's own static `finish` tool (survives object spread wrappers such as Pi Roam's `installedTool`). */
export function isHyperchartFinishTool(tool: ToolRegistration): boolean {
	return (tool as unknown as Record<symbol, unknown>)[HYPERCHART_FINISH_TOOL_MARKER] === true;
}

/**
 * Diagnostic codes produced by Pi Durable's tool runner for non-validation infrastructure failures
 * (aborted call, restart limit exceeded, interrupted non-replayable tool, unavailable/blocked tool).
 */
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

/**
 * Durable `afterTools` task that terminates a generation round whenever the round contained a
 * `finish` call (accepted, rejected, or in parallel with other tools).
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

/**
 * Static `finish` tool registered once on `HyperchartExtension`.
 *
 * Uses an open JSON Schema in the registry; `HyperchartExtension`'s `beforeRequest` hook swaps in
 * the active invocation's exact `finishSchema` from `HyperchartInvocationDoc` for Hyperchart
 * conversations and strips `finish` entirely for non-Hyperchart conversations. `execute()` is pure
 * and replay-safe: it verifies the conversation has an active `HyperchartInvocationDoc`, records
 * raw arguments in `details`, and leaves full schema/Zod/artifact validation to `readFinishOutcome`.
 */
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

/**
 * Single static Pi Durable extension for Hyperchart, installed once per `Harness` registry
 * (before `Harness.open()` or via Pi Roam `HarnessPlugins`).
 *
 * Isolates Hyperchart conversations from ordinary user chats and forked conversations through
 * `HyperchartInvocationDoc`:
 * - `beforeRequest`: injects the active `finishSchema` on Hyperchart conversations, or strips
 *   `finish` (and any resulting empty system message) when no invocation doc is active.
 * - `beforeProviderRequest`: applies `strictFinish` and `samplingParams` from `HyperchartInvocationDoc`.
 * - `afterTools`: inspects the round's `AssistantEntry` tool calls and schedules `TerminateRoundTask`
 *   whenever a Hyperchart conversation calls `finish` (covering single, parallel, rejected, and
 *   post-crash orphaned rounds in one place).
 */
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
				let strippedOurFinish = false;

				for (const message of request.messages) {
					if (message.role !== "system") {
						nextMessages.push(message);
						continue;
					}
					const result = transformSystemMessageForFinish(message, finishSchema, strippedOurFinish);
					strippedOurFinish = result.nextStrippedOurFinish;
					if (result.message !== message) {
						changed = true;
					}
					if (result.message !== undefined) {
						nextMessages.push(result.message);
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

function isHyperchartOpenFinishTool(tool: Tool): boolean {
	if (tool.name !== FINISH_TOOL_NAME || tool.description !== FINISH_TOOL_DESCRIPTION) {
		return false;
	}
	const params = tool.parameters as unknown;
	if (!isRecord(params)) {
		return false;
	}
	const keys = Object.keys(params);
	return (
		params.type === "object" &&
		params.additionalProperties === true &&
		keys.every((key) => key === "type" || key === "additionalProperties")
	);
}

function transformSystemMessageForFinish(
	message: SystemMessage,
	finishSchema: Record<string, unknown> | undefined,
	previouslyStrippedOurFinish: boolean,
): { message: SystemMessage | undefined; nextStrippedOurFinish: boolean } {
	const hasOurFinishAdded = message.toolsAdded?.some(isHyperchartOpenFinishTool) === true;
	const hasForeignFinishAdded =
		message.toolsAdded?.some((tool) => tool.name === FINISH_TOOL_NAME && !isHyperchartOpenFinishTool(tool)) === true;
	const hasFinishRemoved =
		previouslyStrippedOurFinish && message.toolsRemoved?.some((tool) => tool.name === FINISH_TOOL_NAME) === true;

	let nextStrippedOurFinish = previouslyStrippedOurFinish;
	if (finishSchema === undefined) {
		if (hasFinishRemoved) {
			nextStrippedOurFinish = false;
		}
		if (hasOurFinishAdded) {
			nextStrippedOurFinish = true;
		} else if (hasForeignFinishAdded) {
			nextStrippedOurFinish = false;
		}
	}

	if (!hasOurFinishAdded && !hasFinishRemoved) {
		return { message, nextStrippedOurFinish };
	}

	if (finishSchema !== undefined) {
		if (!hasOurFinishAdded || message.toolsAdded === undefined) {
			return { message, nextStrippedOurFinish };
		}
		const toolsAdded: Tool[] = message.toolsAdded.map((tool) =>
			isHyperchartOpenFinishTool(tool) ? { ...tool, parameters: finishSchema as unknown as Tool["parameters"] } : tool,
		);
		return { message: { ...message, toolsAdded }, nextStrippedOurFinish };
	}

	// Non-Hyperchart conversation: strip ONLY Hyperchart's own `finish` tool (preserving any
	// foreign extension's `finish` tool), and drop the system message if nothing remains.
	const filteredAdded = message.toolsAdded?.filter((tool) => !isHyperchartOpenFinishTool(tool));
	const filteredRemoved = hasFinishRemoved
		? message.toolsRemoved?.filter((tool) => tool.name !== FINISH_TOOL_NAME)
		: message.toolsRemoved;
	const next: SystemMessage = {
		...message,
	};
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
	if (isEmptySystemMessage(next)) {
		return { message: undefined, nextStrippedOurFinish };
	}
	return { message: next, nextStrippedOurFinish };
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
	/** Non-validation infrastructure failure on the `finish` tool call (e.g. aborted, restart_limit). */
	infrastructureError?: Readonly<{ code: string; message: string }>;
}>;

export type ReadFinishOutcomeOptions = Readonly<{
	settled?: SettledSubmissionRecord;
	/** Lower-bound entry ID to start scanning from when `settled` is absent (e.g. unanswered submission recovery). */
	fromEntryId?: EntryId;
	schemaRegistry?: SchemaRegistry;
	strictFinish?: boolean;
}>;

type StoredToolResult = Readonly<{
	message: ToolResultMessage;
	diagnostics: readonly ToolDiagnostic[];
}>;

/**
 * Reads and validates the `finish` outcome from persisted Pi Durable transcript entries.
 *
 * Used identically for both live turn completion and post-crash recovery:
 * - Anchors to `settled.answer` when available so a later run started by a race/steer cannot
 *   shadow the terminating round; otherwise scans after the latest `UserEntry`/`ResetEntry`.
 * - Preserves call order and takes the **first** valid `finish` call (e.g. `[finish(A), finish(B)]`).
 * - Re-applies `validateToolArguments` against the exact `finishSchema` to restore type coercion
 *   (e.g. `"5" -> 5`) lost because the static tool uses an open schema, then runs
 *   `validateFinishParams` with `schemaRegistry`.
 * - Distinguishes infrastructure failures (`aborted`, `restart_limit`, etc.) from validation
 *   rejections via `ToolResultEntry.data.diagnostics[].code`, and treats missing result entries
 *   (faulted tool task) as "no `finish`".
 */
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
		for (const block of message.content) {
			if (block.type !== "toolCall" || block.name !== FINISH_TOOL_NAME) {
				continue;
			}
			const result = resultsByCallId.get(block.id);
			if (result === undefined) {
				// Tool task faulted or was orphaned without writing a ToolResultEntry -> treat as no finish.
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
			// Start at `settled.answer` and scan through the tail so the first valid `finish` in
			// `settled.answer` wins over any later steer turn, while a valid `finish` produced by a
			// steer follow-up or a post-crash retry turn after a plain-text/rejected answer is still found.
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
		.filter((block): block is Extract<typeof block, { type: "text" }> => block.type === "text")
		.map((block) => block.text)
		.join("\n")
		.trim();
	if (fromContent.length > 0) {
		return fromContent;
	}
	const fromDiagnostics = result.diagnostics
		.map((diag) => diag.message)
		.filter((msg) => msg.trim().length > 0)
		.join("\n")
		.trim();
	if (fromDiagnostics.length > 0) {
		return fromDiagnostics;
	}
	return "finish tool call failed";
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
