import { BACKGROUND_CONTEXT, type Context } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
	createRegistry,
	defineDoc,
	Harness,
	MemoryStorage,
	type ConversationId,
	type Extension,
	type HarnessSettings,
	type Registry,
	type Storage,
} from "@earendil-works/pi-durable";
import type { ExecutionEnv } from "@earendil-works/pi-durable/env";
import { NodeExecutionEnv } from "@earendil-works/pi-durable/env/node";
import { openNodeJsonlStorage } from "@earendil-works/pi-durable/storage/jsonl/node";
import { openNodeSqliteStorage } from "@earendil-works/pi-durable/storage/sqlite/node";
import { CodingTools } from "@earendil-works/pi-durable/tools";

export type HyperchartSessionsState = {
	/** Maps Hyperchart durable session key (`sessionIdForAttempt(...)`) to Pi Durable ConversationId. */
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
	checkpointWhen: () => false,
});

export function sessionIdForAttempt(sessionId: string, attempt: number): string {
	return attempt === 0 ? sessionId : `${sessionId}:attempt:${attempt}`;
}

export async function lookupDurableConversationId(
	harness: Harness,
	sessionKey: string,
	context: Context = BACKGROUND_CONTEXT,
): Promise<ConversationId | undefined> {
	const doc = await harness.snapshot(HyperchartSessionsDoc, context);
	return doc?.conversations[sessionKey];
}

export async function recordDurableConversationId(
	harness: Harness,
	sessionKey: string,
	conversationId: ConversationId,
	context: Context = BACKGROUND_CONTEXT,
): Promise<void> {
	await harness.commit(async (tx) => {
		const doc = await tx.doc(HyperchartSessionsDoc);
		doc.conversations[sessionKey] = conversationId;
	}, context);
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
	/** Defaults to `[CodingTools]` when omitted. Pass `[]` for tool-less runs. */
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
 * Pi Roam (tests, CLI runners, background workers).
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
