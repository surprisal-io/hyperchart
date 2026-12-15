import { createHash } from "node:crypto";
import { mkdirSync, rmSync } from "node:fs";
import { connect, createServer, type Server, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	parseHostMessage,
	parseRunnerMessage,
	type RunEventClient,
	type RunEventClientHandlers,
	type RunEventPeer,
	type RunEventServer,
	type RunEventServerHandlers,
} from "./run_events_model.js";

/**
 * JSONL transport: a unix socket owned by the runner, newline-delimited JSON in
 * both directions. Hosts connect while the runner is alive; the socket vanishes
 * with the runner.
 */
/**
 * Unix socket path for a JSONL run. Socket paths are limited to about 100 bytes on
 * macOS and Linux, and a hashed run directory already exceeds that, so the socket
 * lives in the temp directory under a digest of the run directory.
 */
export function runEventsSocketPath(runDir: string): string {
	const key = createHash("sha256").update(runDir).digest("hex").slice(0, 24);
	return join(tmpdir(), "hyperchart-events", `${key}.sock`);
}

export function serveSocket(
	runId: string,
	path: string,
	handlers: RunEventServerHandlers,
	onWarn: (message: string) => void,
): RunEventServer {
	mkdirSync(dirname(path), { recursive: true });
	// A stale socket file from a crashed runner would block listen(); the run has one live runner.
	rmSync(path, { force: true });
	const peers = new Set<Socket>();
	const pendingWrites = new Set<Promise<void>>();
	const enqueueWrite = (socket: Socket, message: unknown) => {
		const write = writeLineTracked(socket, message);
		pendingWrites.add(write);
		void write.finally(() => pendingWrites.delete(write));
	};
	const server: Server = createServer((socket) => {
		peers.add(socket);
		const peer: RunEventPeer = { send: (message) => enqueueWrite(socket, message) };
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
				enqueueWrite(socket, message);
			}
		},
		close: async () => {
			if (pendingWrites.size > 0) {
				await Promise.race([
					Promise.allSettled([...pendingWrites]),
					new Promise<void>((resolve) => setTimeout(resolve, 100).unref()),
				]);
			}
			await new Promise<void>((resolve) => {
				for (const socket of peers) {
					socket.destroy();
				}
				peers.clear();
				server.close(() => {
					rmSync(path, { force: true });
					resolve();
				});
			});
		},
	};
}

export async function connectSocket(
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
		close: () => {
			if (!socket.destroyed) {
				socket.end();
			}
		},
	};
}

function writeLine(socket: Socket, message: unknown): void {
	if (!socket.destroyed) {
		socket.write(`${JSON.stringify(message)}\n`);
	}
}

function writeLineTracked(socket: Socket, message: unknown): Promise<void> {
	if (socket.destroyed) {
		return Promise.resolve();
	}
	return new Promise<void>((resolve) => {
		socket.write(`${JSON.stringify(message)}\n`, () => resolve());
	});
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
