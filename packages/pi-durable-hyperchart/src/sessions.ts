import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	Harness,
	MemoryStorage,
	type Conversation,
	type ConversationId,
	type Extension,
	type HarnessSettings,
	type Registry,
	type Storage,
	type Tx,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";
import { HyperchartExtension, HyperchartInvocationDoc, type HyperchartInvocationState } from "./finish.js";

export type HyperchartSessionsState = {
	conversations: Record<string, ConversationId>;
};

export const HyperchartSessionsDoc = defineDoc<HyperchartSessionsState>({
	kind: "hyperchart.sessions",
	version: 1,
	scope: "session",
	initial: () => ({ conversations: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

export function durableSessionKey(branchId: string, sessionId: string): string {
	return `${encodeURIComponent(branchId)}:${sessionId}`;
}

export async function abortOrphanedHyperchartConversations(
	harness: Harness,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ConversationId[]> {
	const doc = await harness.snapshot(HyperchartSessionsDoc, context);
	if (doc === undefined) {
		return [];
	}
	const knownIds = new Set<ConversationId>(Object.values(doc.conversations));
	const { tasks, submissions } = await harness.inspect(context);
	const activeIds = new Set(
		[...tasks.map((task) => task.record.conversationId), ...submissions.map((item) => item.conversationId)].filter(
			(id): id is ConversationId => id !== undefined && knownIds.has(id),
		),
	);
	const conversations = (await Promise.all([...activeIds].map((id) => harness.conversation(id, context)))).filter(
		(conversation): conversation is Conversation => conversation !== undefined,
	);
	await Promise.all(conversations.map((conversation) => conversation.abort(context)));
	return conversations.map((conversation) => conversation.id);
}

export async function lookupDurableConversationId(
	harness: Harness,
	sessionKey: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ConversationId | undefined> {
	const doc = await harness.snapshot(HyperchartSessionsDoc, context);
	return doc?.conversations[sessionKey];
}

export async function recordDurableConversationIdInTx(
	tx: Tx,
	sessionKey: string,
	conversationId: ConversationId,
): Promise<void> {
	const doc = await tx.doc(HyperchartSessionsDoc);
	doc.conversations[sessionKey] = conversationId;
}

export async function writeHyperchartInvocationInTx(
	tx: Tx,
	conversationId: ConversationId,
	state: HyperchartInvocationState,
): Promise<void> {
	const doc = await tx.doc(HyperchartInvocationDoc, conversationId);
	for (const key of Object.keys(doc) as (keyof HyperchartInvocationState)[]) {
		delete doc[key];
	}
	// JSON round-trip strips null prototypes / non-enumerable ~standard metadata that documents reject.
	Object.assign(doc, JSON.parse(JSON.stringify(state)));
}

export type StandaloneDurableStorageSpec =
	| Readonly<{ kind: "memory" }>
	| Readonly<{ kind: "sqlite"; path: string }>
	| Readonly<{ kind: "jsonl"; directory: string }>
	| Readonly<{ kind: "custom"; storage: Storage }>;

export type StandaloneDurableHarnessOptions = Readonly<{
	storage: StandaloneDurableStorageSpec;
	models: Models | (() => Models);
	cwd?: string;
	extensions?: readonly Extension[];
	env?: (cwd: string | undefined) => ExecutionEnv | undefined | Promise<ExecutionEnv | undefined>;
	settings?: HarnessSettings | (() => HarnessSettings | undefined);
	context?: Context;
}>;

export type StandaloneDurableHarness = Readonly<{
	harness: Harness;
	registry: Registry;
	close(): Promise<void>;
}>;

export async function openStandaloneDurableHarness(
	options: StandaloneDurableHarnessOptions,
): Promise<StandaloneDurableHarness> {
	const context = options.context ?? BACKGROUND_CONTEXT;
	const registry = createRegistry();
	const extensions = options.extensions ?? [CodingTools];
	for (const extension of extensions) {
		registry.install(extension);
	}
	if (registry.snapshot().extension(HyperchartExtension.name) === undefined) {
		registry.install(HyperchartExtension);
	}
	const storage = await openStorage(options.storage, context);
	const createdEnvs = new Map<string, NodeExecutionEnv>();
	const harness = await Harness.open(
		storage,
		{
			models: options.models,
			registry,
			...(options.settings === undefined ? {} : { settings: options.settings }),
			env: async (target) => {
				const resolvedCwd = target.cwd ?? options.cwd;
				if (options.env !== undefined) {
					return options.env(resolvedCwd);
				}
				if (resolvedCwd === undefined) {
					return undefined;
				}
				let nodeEnv = createdEnvs.get(resolvedCwd);
				if (nodeEnv === undefined) {
					nodeEnv = new NodeExecutionEnv({ cwd: resolvedCwd });
					createdEnvs.set(resolvedCwd, nodeEnv);
				}
				return nodeEnv;
			},
		},
		context,
	);
	return {
		harness,
		registry,
		async close() {
			await harness.close(BACKGROUND_CONTEXT);
			await Promise.allSettled([...createdEnvs.values()].map((env) => env.cleanup(BACKGROUND_CONTEXT)));
		},
	};
}

async function openStorage(spec: StandaloneDurableStorageSpec, context: Context): Promise<Storage> {
	switch (spec.kind) {
		case "memory":
			return new MemoryStorage();
		case "sqlite":
			return openNodeSqliteStorage(spec.path);
		case "jsonl":
			return openNodeJsonlStorage(spec.directory, context);
		case "custom":
			return spec.storage;
		default: {
			const exhaustive: never = spec;
			throw new Error(`Unsupported storage spec: ${JSON.stringify(exhaustive)}`);
		}
	}
}
