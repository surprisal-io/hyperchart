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
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { HyperchartSessionMessageInfo } from "@surprisal/hyperchart/host";
import {
	combineToolLifecycle,
	limitTranscriptMessages,
	truncateTranscriptText,
	type SessionTranscriptReadOptions,
} from "@surprisal/hyperchart/inspect";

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

export function totalTokensFromUsage(usage: UsageState | undefined): number {
	return [...Object.values(usage?.models ?? {}), ...Object.values(usage?.tools ?? {})].reduce(
		(total, item) => total + (item.totalTokens ?? 0),
		0,
	);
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

function assistantMessages(entries: readonly EntryRecord[]): AssistantMessage[] {
	return entries.flatMap((entry) => {
		const message = AssistantEntry.is(entry) ? entry.model?.[0] : undefined;
		return message?.role === "assistant" ? [message] : [];
	});
}

export function lastAssistantTextFromEntries(entries: readonly EntryRecord[]): string | undefined {
	return assistantMessages(entries)
		.map((message) => joinContentBlocks(message.content, "text", "\n")?.trim())
		.filter((text) => text !== undefined)
		.at(-1);
}

export function lastAssistantErrorFromEntries(entries: readonly EntryRecord[]): string | undefined {
	const last = assistantMessages(entries).at(-1);
	return last?.stopReason === "error" ? (last.errorMessage ?? "Model returned an error") : undefined;
}

/** The text of one block type (a string content is text), or `undefined` when it is blank. */
export function joinContentBlocks(content: unknown, type: "text" | "thinking", separator = "\n\n"): string | undefined {
	const blocks: unknown[] =
		typeof content === "string" ? [{ type: "text", text: content }] : Array.isArray(content) ? content : [];
	const text = blocks
		.flatMap((block) => {
			const value =
				(block as Record<string, unknown> | null)?.type === type ? (block as Record<string, unknown>)[type] : undefined;
			return typeof value === "string" ? [value] : [];
		})
		.join(separator);
	return text.trim().length > 0 ? text : undefined;
}

function messagesFromDurableEntry(entry: EntryRecord): HyperchartSessionMessageInfo[] {
	const id = String(entry.id);
	const modelMessage = entry.model?.[0];
	const timestamp = typeof modelMessage?.timestamp === "number" ? modelMessage.timestamp : undefined;
	if (CompactionEntry.is(entry)) {
		const summary = joinContentBlocks(modelMessage?.content, "text");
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
		const handoff = joinContentBlocks(modelMessage?.content, "text");
		return [
			messageInfo(id, "system", handoff === undefined ? "Context reset" : `Context reset\n${handoff}`, timestamp),
		];
	}
	if (UserEntry.is(entry)) {
		const text = joinContentBlocks(modelMessage?.content, "text");
		return text === undefined ? [] : [messageInfo(id, "user", text, timestamp)];
	}
	if (AssistantEntry.is(entry)) {
		const message = modelMessage;
		if (message?.role !== "assistant") {
			return [];
		}
		const out: HyperchartSessionMessageInfo[] = [];
		const thinking = joinContentBlocks(message.content, "thinking");
		if (thinking !== undefined) {
			out.push(messageInfo(`${id}:reasoning`, "reasoning", thinking, timestamp));
		}
		const text = joinContentBlocks(message.content, "text");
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
		const output = joinContentBlocks(message.content, "text");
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
