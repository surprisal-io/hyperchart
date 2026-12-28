import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import {
	AssistantEntry,
	CompactionEntry,
	ResetEntry,
	ToolResultEntry,
	UserEntry,
	type ConversationId,
	type Cursor,
	type EntryId,
	type EntryRecord,
	type Harness,
	type UsageState,
} from "@earendil-works/pi-durable";
import type { HyperchartSessionMessageInfo } from "@surprisal/hyperchart/host";
import {
	combineToolLifecycle,
	limitTranscriptMessages,
	truncateTranscriptText,
	type SessionTranscriptReadOptions,
} from "@surprisal/hyperchart/inspect";

export type DurableUsageSummary = Readonly<{
	totalTokens: number;
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	costUsd: number;
}>;

export async function readDurableSessionTranscript(
	harness: Harness,
	conversationId: ConversationId,
	options: SessionTranscriptReadOptions = {},
	context: Context = BACKGROUND_CONTEXT,
): Promise<HyperchartSessionMessageInfo[] | undefined> {
	const conversation = await harness.conversation(conversationId, context);
	if (conversation === undefined) {
		return undefined;
	}
	const entries = await readAllConversationEntries(conversation, context);
	return transcriptMessagesFromDurableEntries(entries, options);
}

export async function readAllConversationEntries(
	conversation: Awaited<ReturnType<Harness["conversation"]>>,
	context: Context = BACKGROUND_CONTEXT,
): Promise<EntryRecord[]> {
	if (conversation === undefined) {
		return [];
	}
	const all: EntryRecord[] = [];
	let cursor: Cursor | undefined;
	while (true) {
		const page = await conversation.entries({ order: "ascending" }, 500, cursor, context);
		all.push(...page.items);
		if (page.next === undefined) {
			break;
		}
		cursor = page.next;
	}
	return all;
}

export function transcriptMessagesFromDurableEntries(
	entries: readonly EntryRecord[],
	options: SessionTranscriptReadOptions = {},
): HyperchartSessionMessageInfo[] {
	const messages = entries.flatMap(messagesFromDurableEntry);
	return limitTranscriptMessages(combineToolLifecycle(messages), options);
}

export function usageFromDurableState(usage: UsageState | undefined): DurableUsageSummary {
	let inputTokens = 0;
	let outputTokens = 0;
	let cacheReadTokens = 0;
	let cacheWriteTokens = 0;
	let totalTokens = 0;
	let costUsd = 0;
	if (usage === undefined) {
		return { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
	}
	for (const bucket of [usage.models, usage.tools]) {
		for (const item of Object.values(bucket)) {
			inputTokens += item.input ?? 0;
			outputTokens += item.output ?? 0;
			cacheReadTokens += item.cacheRead ?? 0;
			cacheWriteTokens += item.cacheWrite ?? 0;
			totalTokens += item.totalTokens ?? 0;
			costUsd += item.cost?.total ?? 0;
		}
	}
	return { totalTokens, inputTokens, outputTokens, cacheReadTokens, cacheWriteTokens, costUsd };
}

export class ConversationActivityCounter {
	private readonly toolCallsByAssistantEntry = new Map<EntryId, number>();
	private toolCalls = 0;

	record(entries: readonly EntryRecord[]): void {
		for (const entry of entries) {
			if (!AssistantEntry.is(entry) || this.toolCallsByAssistantEntry.has(entry.id)) {
				continue;
			}
			const msg = entry.model?.[0];
			const count =
				msg?.role === "assistant" && Array.isArray(msg.content)
					? msg.content.filter((block) => block.type === "toolCall").length
					: 0;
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

export function lastAssistantTextFromEntries(entries: readonly EntryRecord[]): string | undefined {
	for (let index = entries.length - 1; index >= 0; index -= 1) {
		const entry = entries[index];
		if (entry === undefined || !AssistantEntry.is(entry)) {
			continue;
		}
		const message = entry.model?.[0];
		if (message?.role !== "assistant") {
			continue;
		}
		const text = extractModelText(message.content, "\n")?.trim();
		if (text !== undefined && text.length > 0) {
			return text;
		}
	}
	return undefined;
}

export function lastAssistantErrorFromEntries(entries: readonly EntryRecord[]): string | undefined {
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

export function extractModelText(content: unknown, separator = "\n\n"): string | undefined {
	if (typeof content === "string") {
		return content.length === 0 ? undefined : content;
	}
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts = content.flatMap((block) => {
		if (block !== null && typeof block === "object" && "type" in block && block.type === "text" && "text" in block) {
			const text = (block as { text: unknown }).text;
			return typeof text === "string" ? [text] : [];
		}
		return [];
	});
	return parts.length === 0 ? undefined : parts.join(separator);
}

export function extractAssistantThinking(content: unknown, separator = "\n"): string | undefined {
	if (!Array.isArray(content)) {
		return undefined;
	}
	const parts = content.flatMap((block) => {
		if (
			block !== null &&
			typeof block === "object" &&
			"type" in block &&
			block.type === "thinking" &&
			"thinking" in block
		) {
			const thinking = (block as { thinking: unknown }).thinking;
			return typeof thinking === "string" ? [thinking] : [];
		}
		return [];
	});
	const joined = parts.join(separator);
	return joined.trim().length > 0 ? joined : undefined;
}

function messagesFromDurableEntry(entry: EntryRecord): HyperchartSessionMessageInfo[] {
	const id = String(entry.id);
	const modelMessage = entry.model?.[0];
	const timestamp = typeof modelMessage?.timestamp === "number" ? modelMessage.timestamp : undefined;
	if (CompactionEntry.is(entry)) {
		const summary = extractModelText(modelMessage?.content);
		return [
			messageInfo(
				id,
				"system",
				summary === undefined ? "Context compacted" : `Context compacted\n${summary}`,
				timestamp,
			),
		];
	}
	if (ResetEntry.is(entry)) {
		const handoff = extractModelText(modelMessage?.content);
		return [
			messageInfo(id, "system", handoff === undefined ? "Context reset" : `Context reset\n${handoff}`, timestamp),
		];
	}
	if (UserEntry.is(entry)) {
		const text = extractModelText(modelMessage?.content);
		return text === undefined ? [] : [messageInfo(id, "user", text, timestamp)];
	}
	if (AssistantEntry.is(entry)) {
		const message = modelMessage;
		if (message?.role !== "assistant") {
			return [];
		}
		const out: HyperchartSessionMessageInfo[] = [];
		const thinking = extractAssistantThinking(message.content, "\n\n");
		if (thinking !== undefined) {
			out.push(messageInfo(`${id}:reasoning`, "reasoning", thinking, timestamp));
		}
		const text = extractModelText(message.content);
		if (text !== undefined) {
			out.push(messageInfo(id, "assistant", text, timestamp));
		}
		message.content.forEach((block, index) => {
			if (block.type !== "toolCall") {
				return;
			}
			out.push({
				id: `${id}:tool:${index}`,
				role: "tool",
				toolName: block.name,
				toolCallId: block.id,
				toolInput: truncateTranscriptText(stringifyJson(block.arguments)),
				toolStatus: "running",
				...(timestamp === undefined ? {} : { timestamp }),
			});
		});
		return out;
	}
	if (ToolResultEntry.is(entry)) {
		const message = modelMessage;
		if (message?.role !== "toolResult") {
			return [];
		}
		const output = extractModelText(message.content);
		return [
			{
				id,
				role: "tool",
				toolName: message.toolName,
				toolCallId: message.toolCallId,
				...(output === undefined ? {} : { toolOutput: truncateTranscriptText(output) }),
				toolStatus: message.isError ? "error" : "completed",
				...(message.isError ? { isError: true } : {}),
				...(timestamp === undefined ? {} : { timestamp }),
			},
		];
	}
	return [];
}

function messageInfo(
	id: string,
	role: HyperchartSessionMessageInfo["role"],
	text: string,
	timestamp: number | undefined,
): HyperchartSessionMessageInfo {
	return {
		id,
		role,
		text: truncateTranscriptText(text),
		...(timestamp === undefined ? {} : { timestamp }),
	};
}

function stringifyJson(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}
