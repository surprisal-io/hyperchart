import type { JsonValue } from "@earendil-works/chord/json";
import { defineDoc, type ConversationId, type JsonObject } from "@earendil-works/pi-durable";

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
