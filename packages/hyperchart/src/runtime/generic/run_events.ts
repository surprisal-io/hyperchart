/**
 * Run event channel between the live runner and the host sessions that show
 * user() gates to humans. The runner publishes an open user gate with its full
 * content; a host that showed it confirms back on the same channel; the runner
 * then records the confirmation in the journal. Machine gate() actions never use
 * this channel.
 *
 * Transport: a unix socket owned by the runner for JSONL storage, PostgreSQL
 * NOTIFY in both directions for PostgreSQL storage. Messages are hints, not
 * durable facts: every open gate stays in the journal, and the runner re-sends
 * unconfirmed gates on reconnect and on a backoff timer.
 */
import { resolveRunPaths, type RunStorage } from "./run_paths.js";
import { connectPostgres, servePostgres } from "./run_events_postgres.js";
import { connectSocket, runEventsSocketPath, serveSocket } from "./run_events_socket.js";
import type {
	RunEventClient,
	RunEventClientHandlers,
	RunEventServer,
	RunEventServerHandlers,
} from "./run_events_model.js";

export { parseHostMessage, parseRunnerMessage } from "./run_events_model.js";
export type {
	HostHello,
	HostPresented,
	HostTerminalPresented,
	HostToRunnerMessage,
	RunEventClient,
	RunEventClientHandlers,
	RunEventPeer,
	RunEventServer,
	RunEventServerHandlers,
	RunnerToHostMessage,
	TerminalNotificationEvent,
	TerminalNotificationRef,
	UserGateEvent,
	UserGateRef,
} from "./run_events_model.js";
export { HOST_CHANNEL, USER_GATE_CHANNEL } from "./run_events_postgres.js";
export { runEventsSocketPath } from "./run_events_socket.js";

export function serveRunEvents(runId: string, storage: RunStorage, handlers: RunEventServerHandlers): RunEventServer {
	const onWarn = handlers.onWarn ?? (() => {});
	switch (storage.kind) {
		case "jsonl":
			return serveSocket(runId, runEventsSocketPath(resolveRunPaths(runId, storage).runDir), handlers, onWarn);
		case "postgres":
			return servePostgres(runId, storage.dsn, handlers, onWarn);
	}
}

/** Resolves to undefined when no runner is serving this JSONL run right now. */
export async function connectRunEvents(
	runId: string,
	storage: RunStorage,
	handlers: RunEventClientHandlers,
): Promise<RunEventClient | undefined> {
	const onWarn = handlers.onWarn ?? (() => {});
	switch (storage.kind) {
		case "jsonl":
			return connectSocket(runId, runEventsSocketPath(resolveRunPaths(runId, storage).runDir), handlers, onWarn);
		case "postgres":
			return connectPostgres(runId, storage.dsn, handlers, onWarn);
	}
}
