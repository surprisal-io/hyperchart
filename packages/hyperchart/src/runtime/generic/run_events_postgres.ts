import { notifyPostgresChannel, subscribePostgresChannel } from "./postgres_log_store.js";
import {
	parseHostMessage,
	parseRunnerMessage,
	type RunEventClient,
	type RunEventClientHandlers,
	type RunEventPeer,
	type RunEventServer,
	type RunEventServerHandlers,
	type RunnerToHostMessage,
	type UserGateRef,
} from "./run_events_model.js";

/**
 * PostgreSQL transport: NOTIFY in both directions through the shared per-DSN
 * listener. Carries user() gate events and terminal wake-ups on
 * USER_GATE_CHANNEL, and host messages on HOST_CHANNEL. Payloads are capped at
 * 8000 bytes, so an oversized gate is sent by reference and the host loads the
 * opened record from the journal.
 */
export const USER_GATE_CHANNEL = "hyperchart_user_gate";
export const HOST_CHANNEL = "hyperchart_host";
/** PostgreSQL NOTIFY payloads are capped at 8000 bytes; larger gates are sent by reference. */
const NOTIFY_PAYLOAD_LIMIT = 7_900;

export function servePostgres(
	runId: string,
	dsn: string,
	handlers: RunEventServerHandlers,
	onWarn: (message: string) => void,
): RunEventServer {
	const pendingNotifies = new Set<Promise<void>>();
	const broadcast = (message: RunnerToHostMessage) => {
		const task = notifyPostgresChannel(dsn, USER_GATE_CHANNEL, serializeForNotify(message), onWarn)
			.catch((error: unknown) =>
				onWarn(`Hyperchart run events notify failed: ${error instanceof Error ? error.message : String(error)}`),
			)
			.finally(() => pendingNotifies.delete(task));
		pendingNotifies.add(task);
	};
	const peer: RunEventPeer = { send: broadcast };
	const unsubscribe = subscribePostgresChannel(
		dsn,
		HOST_CHANNEL,
		(payload) => {
			const message = parseHostMessage(payload);
			if (message !== undefined && message.runId === runId) {
				handlers.onMessage(message, peer);
			}
		},
		onWarn,
	);
	return {
		ready: unsubscribe.ready,
		broadcast,
		close: async () => {
			if (pendingNotifies.size > 0) {
				await Promise.race([
					Promise.allSettled([...pendingNotifies]),
					new Promise<void>((resolve) => setTimeout(resolve, 100).unref()),
				]);
			}
			unsubscribe();
		},
	};
}

export async function connectPostgres(
	runId: string,
	dsn: string,
	handlers: RunEventClientHandlers,
	onWarn: (message: string) => void,
): Promise<RunEventClient> {
	const unsubscribe = subscribePostgresChannel(
		dsn,
		USER_GATE_CHANNEL,
		(payload) => {
			const message = parseRunnerMessage(payload);
			if (message !== undefined && message.runId === runId) {
				handlers.onMessage(message);
			}
		},
		onWarn,
	);
	await unsubscribe.ready;
	return {
		send: (message) => {
			void notifyPostgresChannel(dsn, HOST_CHANNEL, JSON.stringify(message), onWarn).catch((error: unknown) =>
				onWarn(`Hyperchart run events notify failed: ${error instanceof Error ? error.message : String(error)}`),
			);
		},
		close: () => unsubscribe(),
	};
}

/** Full content when it fits the NOTIFY limit, otherwise a reference the host resolves from the journal. */
function serializeForNotify(message: RunnerToHostMessage): string {
	const full = JSON.stringify(message);
	if (message.kind !== "user_gate" || Buffer.byteLength(full) <= NOTIFY_PAYLOAD_LIMIT) {
		return full;
	}
	const ref: UserGateRef = {
		kind: "user_gate_ref",
		runId: message.runId,
		branchId: message.branchId,
		gateSeqId: message.gateSeqId,
		attempt: message.attempt,
	};
	return JSON.stringify(ref);
}
