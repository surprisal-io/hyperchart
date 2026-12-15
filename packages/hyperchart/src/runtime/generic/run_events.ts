import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ActionUID, SchemaAst } from "../../core/types.js";
import type { BranchId } from "../../core/durable_events.js";
import { notifyPostgresChannel, subscribePostgresChannel } from "./postgres_log_store.js";
import { resolveRunPaths, type RunStorage } from "./run_paths.js";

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
export const USER_GATE_CHANNEL = "hyperchart_user_gate";
export const HOST_CHANNEL = "hyperchart_host";
/** PostgreSQL NOTIFY payloads are capped at 8000 bytes; larger gates are sent by reference. */
const NOTIFY_PAYLOAD_LIMIT = 7_900;

export type UserGateEvent = Readonly<{
	kind: "user_gate";
	runId: string;
	branchId: BranchId;
	gateSeqId: number;
	actionUid: ActionUID;
	prompt: string;
	options: readonly string[];
	events: readonly string[];
	reply?: SchemaAst;
	/** Delivery attempt, starting at 1; resets when a host reconnects. */
	attempt: number;
}>;

/** The gate content did not fit the transport; the host loads the opened record by seqId. */
export type UserGateRef = Readonly<{
	kind: "user_gate_ref";
	runId: string;
	branchId: BranchId;
	gateSeqId: number;
	attempt: number;
}>;

export type RunnerToHostMessage = UserGateEvent | UserGateRef;

export type HostHello = Readonly<{ kind: "hello"; runId: string; host: string; sessionId: string }>;
export type HostPresented = Readonly<{
	kind: "presented";
	runId: string;
	branchId: BranchId;
	gateSeqId: number;
	host: string;
	sessionId: string;
}>;
export type HostToRunnerMessage = HostHello | HostPresented;

/** Reply target for one host connection; for PostgreSQL this is the broadcast channel. */
export type RunEventPeer = Readonly<{ send(message: RunnerToHostMessage): void }>;

export type RunEventServer = Readonly<{
	/** Resolves once the transport accepts connections or subscriptions. */
	ready: Promise<void>;
	broadcast(message: RunnerToHostMessage): void;
	close(): Promise<void>;
}>;

export type RunEventClient = Readonly<{
	send(message: HostToRunnerMessage): void;
	close(): void;
}>;

export type RunEventServerHandlers = Readonly<{
	onMessage(message: HostToRunnerMessage, peer: RunEventPeer): void;
	onWarn?: (message: string) => void;
}>;

export type RunEventClientHandlers = Readonly<{
	onMessage(message: RunnerToHostMessage): void;
	/** The runner's socket went away; the host should reconnect when the runner is back. */
	onClose?: () => void;
	onWarn?: (message: string) => void;
	/** Keep the process alive while connected. Hosts with their own event loop leave this off. */
	persistent?: boolean;
}>;

/**
 * Unix socket path for a JSONL run. Socket paths are limited to about 100 bytes on
 * macOS and Linux, and a hashed run directory already exceeds that, so the socket
 * lives in the temp directory under a digest of the run directory.
 */
export function runEventsSocketPath(runDir: string): string {
	const key = createHash("sha256").update(runDir).digest("hex").slice(0, 24);
	return join(tmpdir(), "hyperchart-events", `${key}.sock`);
}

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

function serveSocket(
	runId: string,
	path: string,
	handlers: RunEventServerHandlers,
	onWarn: (message: string) => void,
): RunEventServer {
	mkdirSync(dirname(path), { recursive: true });
	// A stale socket file from a crashed runner would block listen(); the run has one live runner.
	rmSync(path, { force: true });
	const peers = new Set<Socket>();
	const server: Server = createServer((socket) => {
		peers.add(socket);
		const peer: RunEventPeer = { send: (message) => writeLine(socket, message) };
		readLines(socket, (line) => {
			const message = parseHostMessage(line);
			if (message !== undefined && message.runId === runId) {
				handlers.onMessage(message, peer);
			}
		});
		socket.on("close", () => peers.delete(socket));
		socket.on("error", (error) => onWarn(`Hyperchart run events peer error: ${error.message}`));
	});
	const ready = new Promise<void>((resolve, reject) => {
		server.once("listening", () => resolve());
		server.once("error", (error) => reject(error));
	});
	server.on("error", (error) => onWarn(`Hyperchart run events socket error: ${error.message}`));
	server.listen(path);
	return {
		ready,
		broadcast(message) {
			for (const socket of peers) {
				writeLine(socket, message);
			}
		},
		close: () =>
			new Promise<void>((resolve) => {
				for (const socket of peers) {
					socket.destroy();
				}
				peers.clear();
				server.close(() => {
					rmSync(path, { force: true });
					resolve();
				});
			}),
	};
}

async function connectSocket(
	runId: string,
	path: string,
	handlers: RunEventClientHandlers,
	onWarn: (message: string) => void,
): Promise<RunEventClient | undefined> {
	const socket = await new Promise<Socket | undefined>((resolve) => {
		const candidate = connect(path);
		candidate.once("connect", () => resolve(candidate));
		candidate.once("error", () => resolve(undefined));
	});
	if (socket === undefined) {
		return undefined;
	}
	if (handlers.persistent !== true) {
		socket.unref();
	}
	readLines(socket, (line) => {
		const message = parseRunnerMessage(line);
		if (message !== undefined && message.runId === runId) {
			handlers.onMessage(message);
		}
	});
	socket.on("close", () => handlers.onClose?.());
	socket.on("error", (error) => onWarn(`Hyperchart run events connection error: ${error.message}`));
	return {
		send: (message) => writeLine(socket, message),
		close: () => socket.destroy(),
	};
}

function servePostgres(
	runId: string,
	dsn: string,
	handlers: RunEventServerHandlers,
	onWarn: (message: string) => void,
): RunEventServer {
	const broadcast = (message: RunnerToHostMessage) => {
		void notifyPostgresChannel(dsn, USER_GATE_CHANNEL, serializeForNotify(message), onWarn).catch((error: unknown) =>
			onWarn(`Hyperchart run events notify failed: ${error instanceof Error ? error.message : String(error)}`),
		);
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
			unsubscribe();
		},
	};
}

async function connectPostgres(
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

function writeLine(socket: Socket, message: unknown): void {
	if (!socket.destroyed) {
		socket.write(`${JSON.stringify(message)}\n`);
	}
}

function readLines(socket: Socket, onLine: (line: string) => void): void {
	let buffer = "";
	socket.setEncoding("utf8");
	socket.on("data", (chunk: string) => {
		buffer += chunk;
		let newline = buffer.indexOf("\n");
		while (newline >= 0) {
			const line = buffer.slice(0, newline);
			buffer = buffer.slice(newline + 1);
			if (line.trim().length > 0) {
				onLine(line);
			}
			newline = buffer.indexOf("\n");
		}
	});
}

function parseJson(line: string): Record<string, unknown> | undefined {
	try {
		const value = JSON.parse(line) as unknown;
		return typeof value === "object" && value !== null && !Array.isArray(value)
			? (value as Record<string, unknown>)
			: undefined;
	} catch {
		return undefined;
	}
}

export function parseHostMessage(line: string): HostToRunnerMessage | undefined {
	const value = parseJson(line);
	if (value === undefined || typeof value.runId !== "string" || typeof value.host !== "string") {
		return undefined;
	}
	if (typeof value.sessionId !== "string") {
		return undefined;
	}
	if (value.kind === "hello") {
		return { kind: "hello", runId: value.runId, host: value.host, sessionId: value.sessionId };
	}
	if (value.kind === "presented" && typeof value.branchId === "string" && isPositiveInteger(value.gateSeqId)) {
		return {
			kind: "presented",
			runId: value.runId,
			branchId: value.branchId,
			gateSeqId: value.gateSeqId,
			host: value.host,
			sessionId: value.sessionId,
		};
	}
	return undefined;
}

export function parseRunnerMessage(line: string): RunnerToHostMessage | undefined {
	const value = parseJson(line);
	if (
		value === undefined ||
		typeof value.runId !== "string" ||
		typeof value.branchId !== "string" ||
		!isPositiveInteger(value.gateSeqId) ||
		!isPositiveInteger(value.attempt)
	) {
		return undefined;
	}
	if (value.kind === "user_gate_ref") {
		return {
			kind: "user_gate_ref",
			runId: value.runId,
			branchId: value.branchId,
			gateSeqId: value.gateSeqId,
			attempt: value.attempt,
		};
	}
	if (
		value.kind === "user_gate" &&
		typeof value.prompt === "string" &&
		Array.isArray(value.options) &&
		Array.isArray(value.events) &&
		typeof value.actionUid === "object" &&
		value.actionUid !== null
	) {
		return {
			kind: "user_gate",
			runId: value.runId,
			branchId: value.branchId,
			gateSeqId: value.gateSeqId,
			actionUid: value.actionUid as ActionUID,
			prompt: value.prompt,
			options: value.options as string[],
			events: value.events as string[],
			...(value.reply === undefined ? {} : { reply: value.reply as SchemaAst }),
			attempt: value.attempt,
		};
	}
	return undefined;
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
