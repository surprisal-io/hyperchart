import type { ActionUID, SchemaAst } from "../../core/types.js";
import type { BranchId } from "../../core/durable_events.js";
import { normalizeTerminalNotificationPayload, type TerminalNotificationPayload } from "./run_status_model.js";

/**
 * Messages exchanged between a live runner and the host sessions that show its
 * user() gates and terminal notifications, plus their validating parsers.
 * Transport-independent.
 */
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

export type TerminalNotificationEvent = Readonly<{
	kind: "terminal";
	runId: string;
	payload: TerminalNotificationPayload;
	/** Delivery attempt, starting at 1; resets when a host reconnects. */
	attempt: number;
}>;

/** The terminal notification did not fit the transport; the host loads it from run status. */
export type TerminalNotificationRef = Readonly<{
	kind: "terminal_ref";
	runId: string;
	attempt: number;
}>;

export type RunnerToHostMessage = UserGateEvent | UserGateRef | TerminalNotificationEvent | TerminalNotificationRef;

export type HostHello = Readonly<{ kind: "hello"; runId: string; host: string; sessionId: string }>;
export type HostPresented = Readonly<{
	kind: "presented";
	runId: string;
	branchId: BranchId;
	gateSeqId: number;
	host: string;
	sessionId: string;
}>;
export type HostTerminalPresented = Readonly<{
	kind: "terminal_presented";
	runId: string;
	host: string;
	sessionId: string;
}>;
export type HostToRunnerMessage = HostHello | HostPresented | HostTerminalPresented;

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
	switch (value.kind) {
		case "hello":
			return { kind: "hello", runId: value.runId, host: value.host, sessionId: value.sessionId };
		case "presented":
			if (typeof value.branchId === "string" && isPositiveInteger(value.gateSeqId)) {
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
		case "terminal_presented":
			return {
				kind: "terminal_presented",
				runId: value.runId,
				host: value.host,
				sessionId: value.sessionId,
			};
		default:
			return undefined;
	}
}

export function parseRunnerMessage(line: string): RunnerToHostMessage | undefined {
	const value = parseJson(line);
	if (value === undefined || typeof value.runId !== "string" || !isPositiveInteger(value.attempt)) {
		return undefined;
	}
	switch (value.kind) {
		case "user_gate_ref":
			if (typeof value.branchId === "string" && isPositiveInteger(value.gateSeqId)) {
				return {
					kind: "user_gate_ref",
					runId: value.runId,
					branchId: value.branchId,
					gateSeqId: value.gateSeqId,
					attempt: value.attempt,
				};
			}
			return undefined;
		case "user_gate":
			if (
				typeof value.branchId === "string" &&
				isPositiveInteger(value.gateSeqId) &&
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
		case "terminal": {
			const payload = normalizeTerminalNotificationPayload(value.payload);
			if (payload === undefined) {
				return undefined;
			}
			return {
				kind: "terminal",
				runId: value.runId,
				payload,
				attempt: value.attempt,
			};
		}
		case "terminal_ref":
			return {
				kind: "terminal_ref",
				runId: value.runId,
				attempt: value.attempt,
			};
		default:
			return undefined;
	}
}

function isPositiveInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}
