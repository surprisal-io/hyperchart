import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import { copyJson } from "@earendil-works/chord/json";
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
	type JsonObject,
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
	/** Maps Hyperchart durable session key (`durableSessionKey(branchId, sessionId)`) to Pi Durable ConversationId. */
	conversations: Record<string, ConversationId>;
};

/**
 * Session-scoped Pi Durable document that durably links Hyperchart invocation session keys to
 * their Pi Durable `ConversationId` so process restarts resume the exact conversation.
 */
export const HyperchartSessionsDoc = defineDoc<HyperchartSessionsState>({
	kind: "hyperchart.sessions",
	version: 1,
	scope: "session",
	initial: () => ({ conversations: {} }),
	checkpointWhen: (_value, _ops, info) => info.deltasSinceBase >= 64,
});

/**
 * Branch-scoped durable session key used in `HyperchartSessionsDoc` so forked branches never
 * collide on the same underlying Pi Durable conversation when sharing a `Harness`.
 *
 * Hyperchart core mints a fresh `sessionId` for every `restart` recovery and preserves `sessionId`
 * across nudges (including across mixed `general` / `validation` scopes), so `(branchId, sessionId)`
 * uniquely identifies each durable conversation.
 */
export function durableSessionKey(branchId: string, sessionId: string): string {
	return `${encodeURIComponent(branchId)}:${sessionId}`;
}

/**
 * Aborts any unfinished Hyperchart conversations recorded in `HyperchartSessionsDoc`.
 *
 * Shared-`Harness` hosts (such as Pi Roam) should call this immediately after `Harness.open()`,
 * before user conversations call `submit()`, so crashed Hyperchart runs do not wake up and spend
 * model turns before `PiDurableAgentExecutor` re-attaches.
 */
export async function abortOrphanedHyperchartConversations(
	harness: Harness,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ConversationId[]> {
	const doc = await harness.snapshot(HyperchartSessionsDoc, context);
	if (doc === undefined) {
		return [];
	}
	const knownIds = new Set<ConversationId>(Object.values(doc.conversations));
	if (knownIds.size === 0) {
		return [];
	}
	const inspection = await harness.inspect(context);
	const activeIds = new Set<ConversationId>();
	for (const task of inspection.tasks) {
		if (task.record.conversationId !== undefined && knownIds.has(task.record.conversationId)) {
			activeIds.add(task.record.conversationId);
		}
	}
	for (const submission of inspection.submissions) {
		if (knownIds.has(submission.conversationId)) {
			activeIds.add(submission.conversationId);
		}
	}
	if (activeIds.size === 0) {
		return [];
	}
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

export async function isRegisteredDurableConversationId(
	harness: Harness,
	conversationId: ConversationId,
	context: Context = BACKGROUND_CONTEXT,
): Promise<boolean> {
	const doc = await harness.snapshot(HyperchartSessionsDoc, context);
	if (doc === undefined) {
		return false;
	}
	return Object.values(doc.conversations).includes(conversationId);
}

export async function recordDurableConversationIdInTx(
	tx: Tx,
	sessionKey: string,
	conversationId: ConversationId,
): Promise<void> {
	const doc = await tx.doc(HyperchartSessionsDoc);
	doc.conversations[sessionKey] = conversationId;
}

export async function recordDurableConversationId(
	harness: Harness,
	sessionKey: string,
	conversationId: ConversationId,
	context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
	await harness.commit(async (tx) => {
		await recordDurableConversationIdInTx(tx, sessionKey, conversationId);
	}, context);
}

/** Writes the active Hyperchart invocation config onto a conversation inside an existing commit. */
export async function writeHyperchartInvocationInTx(
	tx: Tx,
	conversationId: ConversationId,
	state: HyperchartInvocationState,
): Promise<void> {
	const doc = await tx.doc(HyperchartInvocationDoc, conversationId);
	if (state.finishSchema === undefined) {
		delete doc.finishSchema;
	} else {
		// Normalize via JSON round-trip first: normalized Hyperchart reply schemas carry null
		// prototypes and non-enumerable `~standard` metadata that chord's strict copyJson rejects.
		doc.finishSchema = JSON.parse(JSON.stringify(state.finishSchema)) as JsonObject;
	}
	if (state.strictFinish === undefined) {
		delete doc.strictFinish;
	} else {
		doc.strictFinish = state.strictFinish;
	}
	if (state.samplingParams === undefined) {
		delete doc.samplingParams;
	} else {
		doc.samplingParams = copyJson(state.samplingParams, { omitUndefinedProperties: true }) as JsonObject;
	}
	if (state.invocationId === undefined) {
		delete doc.invocationId;
	} else {
		doc.invocationId = state.invocationId;
	}
	if (state.actionUid === undefined) {
		delete doc.actionUid;
	} else {
		doc.actionUid = {
			chart: state.actionUid.chart,
			state: state.actionUid.state,
			action: state.actionUid.action,
		};
	}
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
	/** Defaults to `[CodingTools]` when omitted. Pass `[]` for tool-less runs. `HyperchartExtension` is always installed. */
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

/**
 * Convenience factory for opening a self-contained Pi Durable `Harness` + `Registry` outside of
 * Pi Roam (tests, CLI runners, background workers). Automatically installs `HyperchartExtension`.
 */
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
