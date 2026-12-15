/**
 * Run event channel between the live runner and the host sessions that show
 * user() gates and terminal notifications to humans. The runner publishes open
 * user gates with their full content (and re-sends them on reconnect/backoff
 * until confirmed) plus a one-shot terminal wake-up when the run finishes.
 * Machine gate() actions never use this channel.
 *
 * Transport: a unix socket owned by the runner for JSONL storage, PostgreSQL
 * NOTIFY in both directions for PostgreSQL storage. Messages are hints, not
 * durable facts: every open gate stays in the journal, and terminal
 * notifications stay in operational run status.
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
	HostToRunnerMessage,
	RunEventClient,
	RunEventClientHandlers,
	RunEventPeer,
	RunEventServer,
	RunEventServerHandlers,
	RunnerToHostMessage,
	TerminalNotificationEvent,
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
