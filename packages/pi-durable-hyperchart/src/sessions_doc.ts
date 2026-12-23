import { defineDoc, type ConversationId } from "@earendil-works/pi-durable";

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
