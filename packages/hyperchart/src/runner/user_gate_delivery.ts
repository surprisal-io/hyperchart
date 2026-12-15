import type { BranchId, UserInteractionOpenedLog } from "../core/durable_events.js";
import type { RunEventPeer, RunnerToHostMessage, UserGateEvent } from "../runtime/generic/run_events.js";

/**
 * Delivery of open user() gates to host sessions. The runner publishes each
 * open gate, then waits for a host to confirm it showed the gate; until then it
 * re-sends with exponential backoff, and gives up after a deadline because
 * nobody is listening; giving up fails that branch at the gate's state through
 * the machine, other branches and the runner continue. Confirmation and
 * resolution both stop the retries; a host reconnecting resets them so a fresh
 * session is served immediately.
 *
 * Only user() gates are delivered. Machine gate() actions park the branch and
 * wait for a resolved fact through the control mailbox; they send nothing.
 *
 * The state is a plain map owned by the runner; every function here takes it as
 * its first argument.
 */
export type UserGateDeliveryPolicy = Readonly<{
	/** First retry delay; doubles each attempt. */
	initialDelayMs: number;
	maxDelayMs: number;
	/** Time since the first send after which an unconfirmed gate fails its branch. */
	deadlineMs: number;
}>;

export const DEFAULT_USER_GATE_DELIVERY: UserGateDeliveryPolicy = {
	initialDelayMs: 5_000,
	maxDelayMs: 5 * 60_000,
	deadlineMs: 60 * 60_000,
};

export type UserGateGiveUp = Readonly<{
	branchId: BranchId;
	/** The machine's deliver effect id, echoed back so the machine can fail the gate. */
	effectId: string;
	gateSeqId: number;
	attempts: number;
	elapsedMs: number;
}>;

/** How a runner reaches its hosts and what it does when none confirms. */
export type UserGateTransport = Readonly<{
	runId: string;
	policy: UserGateDeliveryPolicy;
	now?: () => number;
	send(message: RunnerToHostMessage, peer?: RunEventPeer): void;
	onGiveUp(gate: UserGateGiveUp): void;
}>;

export type PendingUserGate = {
	branchId: BranchId;
	effectId: string;
	opened: UserInteractionOpenedLog;
	attempt: number;
	firstSentAt: number;
	timer: NodeJS.Timeout | undefined;
};

/** Open, unconfirmed user gates keyed by branch and gate seqId. */
export type UserGateDeliveryState = Map<string, PendingUserGate>;

export function createUserGateDeliveryState(): UserGateDeliveryState {
	return new Map();
}

/** Start delivering an open, unconfirmed user gate. Re-tracking a known gate is a no-op. */
export function trackUserGate(
	state: UserGateDeliveryState,
	transport: UserGateTransport,
	branchId: BranchId,
	effectId: string,
	opened: UserInteractionOpenedLog,
): void {
	const id = key(branchId, opened.seqId);
	if (state.has(id)) {
		return;
	}
	const entry: PendingUserGate = {
		branchId,
		effectId,
		opened,
		attempt: 0,
		firstSentAt: now(transport),
		timer: undefined,
	};
	state.set(id, entry);
	dispatch(state, transport, entry);
}

/** A host confirmed the gate, or the gate resolved or left the branch's history. */
export function settleUserGate(state: UserGateDeliveryState, branchId: BranchId, gateSeqId: number): void {
	const entry = state.get(key(branchId, gateSeqId));
	if (entry === undefined) {
		return;
	}
	clearTimeout(entry.timer);
	state.delete(key(branchId, gateSeqId));
}

export function dropBranchUserGates(state: UserGateDeliveryState, branchId: BranchId): void {
	for (const entry of [...state.values()]) {
		if (entry.branchId === branchId) {
			settleUserGate(state, branchId, entry.opened.seqId);
		}
	}
}

/** A host connected: serve every unconfirmed gate now and restart its backoff and deadline. */
export function resendUserGates(state: UserGateDeliveryState, transport: UserGateTransport, peer?: RunEventPeer): void {
	for (const entry of state.values()) {
		clearTimeout(entry.timer);
		entry.attempt = 0;
		entry.firstSentAt = now(transport);
		dispatch(state, transport, entry, peer);
	}
}

export function pendingUserGates(
	state: UserGateDeliveryState,
): readonly Readonly<{ branchId: BranchId; gateSeqId: number; attempts: number }>[] {
	return [...state.values()].map((entry) => ({
		branchId: entry.branchId,
		gateSeqId: entry.opened.seqId,
		attempts: entry.attempt,
	}));
}

/** Stop every timer and forget every gate; the runner is closing. */
export function closeUserGateDelivery(state: UserGateDeliveryState): void {
	for (const entry of state.values()) {
		clearTimeout(entry.timer);
	}
	state.clear();
}

function dispatch(
	state: UserGateDeliveryState,
	transport: UserGateTransport,
	entry: PendingUserGate,
	peer?: RunEventPeer,
): void {
	entry.attempt++;
	transport.send(userGateMessage(transport.runId, entry), peer);
	const { initialDelayMs, maxDelayMs, deadlineMs } = transport.policy;
	const delay = Math.min(initialDelayMs * 2 ** (entry.attempt - 1), maxDelayMs);
	// The timer must keep a detached runner alive: a parked gate is its only pending work.
	entry.timer = setTimeout(() => {
		entry.timer = undefined;
		if (state.get(key(entry.branchId, entry.opened.seqId)) !== entry) {
			return;
		}
		const elapsedMs = now(transport) - entry.firstSentAt;
		if (elapsedMs >= deadlineMs) {
			state.delete(key(entry.branchId, entry.opened.seqId));
			transport.onGiveUp({
				branchId: entry.branchId,
				effectId: entry.effectId,
				gateSeqId: entry.opened.seqId,
				attempts: entry.attempt,
				elapsedMs,
			});
			return;
		}
		dispatch(state, transport, entry);
	}, delay);
}

function userGateMessage(runId: string, entry: PendingUserGate): UserGateEvent {
	const { opened } = entry;
	return {
		kind: "user_gate",
		runId,
		branchId: entry.branchId,
		gateSeqId: opened.seqId,
		actionUid: opened.actionUid,
		prompt: opened.prompt,
		options: opened.options,
		events: opened.events,
		...(opened.reply === undefined ? {} : { reply: opened.reply }),
		attempt: entry.attempt,
	};
}

function now(transport: UserGateTransport): number {
	return transport.now?.() ?? Date.now();
}

function key(branchId: BranchId, gateSeqId: number): string {
	return `${branchId}\0${gateSeqId}`;
}
