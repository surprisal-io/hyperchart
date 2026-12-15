import type { BranchId, UserInteractionOpenedLog } from "../core/durable_events.js";
import type { RunEventPeer, RunnerToHostMessage, UserGateEvent } from "../runtime/generic/run_events.js";

/**
 * Keyed message delivery with exponential backoff and deadline over the run
 * event channel. Used for both open user() gates and terminal notifications.
 *
 * The state is a plain map owned by the runner; every function here takes it as
 * its first argument.
 */
export type DeliveryPolicy = Readonly<{
	/** First retry delay; doubles each attempt. */
	initialDelayMs: number;
	maxDelayMs: number;
	/** Time since the first send after which delivery stops and calls onGiveUp. */
	deadlineMs: number;
}>;

export type UserGateDeliveryPolicy = DeliveryPolicy;

export const DEFAULT_USER_GATE_DELIVERY: DeliveryPolicy = {
	initialDelayMs: 5_000,
	maxDelayMs: 5 * 60_000,
	deadlineMs: 60 * 60_000,
};

export type PendingDelivery<T> = {
	key: string;
	item: T;
	attempt: number;
	firstSentAt: number;
	timer: NodeJS.Timeout | undefined;
};

export type DeliveryState<T> = Map<string, PendingDelivery<T>>;

export type DeliveryGiveUp<T> = Readonly<{
	key: string;
	item: T;
	attempts: number;
	elapsedMs: number;
}>;

export type DeliveryTransport<T> = Readonly<{
	policy: DeliveryPolicy;
	now?: () => number;
	buildMessage(item: T, attempt: number): RunnerToHostMessage;
	send(message: RunnerToHostMessage, peer?: RunEventPeer): void;
	onGiveUp(giveUp: DeliveryGiveUp<T>): void;
	/** Keep the event loop alive while a retry timer is armed. Defaults to true. */
	keepAlive?: (item: T) => boolean;
}>;

export function createDeliveryState<T>(): DeliveryState<T> {
	return new Map();
}

/** Start delivering a keyed item. Re-tracking an already-pending key is a no-op. */
export function trackDelivery<T>(state: DeliveryState<T>, transport: DeliveryTransport<T>, key: string, item: T): void {
	if (state.has(key)) {
		return;
	}
	const entry: PendingDelivery<T> = {
		key,
		item,
		attempt: 0,
		firstSentAt: now(transport),
		timer: undefined,
	};
	state.set(key, entry);
	dispatchDelivery(state, transport, entry);
}

/** Stop delivering a keyed item (confirmed, resolved, or dropped). */
export function settleDelivery<T>(state: DeliveryState<T>, key: string): void {
	const entry = state.get(key);
	if (entry === undefined) {
		return;
	}
	clearTimeout(entry.timer);
	state.delete(key);
}

export function dropDeliveriesMatching<T>(state: DeliveryState<T>, predicate: (item: T) => boolean): void {
	for (const entry of [...state.values()]) {
		if (predicate(entry.item)) {
			settleDelivery(state, entry.key);
		}
	}
}

/** A host connected: serve every unconfirmed item now and restart its backoff and deadline. */
export function resendDeliveries<T>(
	state: DeliveryState<T>,
	transport: DeliveryTransport<T>,
	peer?: RunEventPeer,
): void {
	for (const entry of state.values()) {
		clearTimeout(entry.timer);
		entry.attempt = 0;
		entry.firstSentAt = now(transport);
		dispatchDelivery(state, transport, entry, peer);
	}
}

export function pendingDeliveries<T>(
	state: DeliveryState<T>,
): readonly Readonly<{ key: string; item: T; attempts: number }>[] {
	return [...state.values()].map((entry) => ({
		key: entry.key,
		item: entry.item,
		attempts: entry.attempt,
	}));
}

/** Stop every timer and forget every pending delivery; the runner is closing. */
export function closeDelivery<T>(state: DeliveryState<T>): void {
	for (const entry of state.values()) {
		clearTimeout(entry.timer);
	}
	state.clear();
}

function dispatchDelivery<T>(
	state: DeliveryState<T>,
	transport: DeliveryTransport<T>,
	entry: PendingDelivery<T>,
	peer?: RunEventPeer,
): void {
	entry.attempt++;
	transport.send(transport.buildMessage(entry.item, entry.attempt), peer);
	const { initialDelayMs, maxDelayMs, deadlineMs } = transport.policy;
	const delay = Math.min(initialDelayMs * 2 ** (entry.attempt - 1), maxDelayMs);
	const timer = setTimeout(() => {
		entry.timer = undefined;
		if (state.get(entry.key) !== entry) {
			return;
		}
		const elapsedMs = now(transport) - entry.firstSentAt;
		if (elapsedMs >= deadlineMs) {
			state.delete(entry.key);
			transport.onGiveUp({
				key: entry.key,
				item: entry.item,
				attempts: entry.attempt,
				elapsedMs,
			});
			return;
		}
		dispatchDelivery(state, transport, entry);
	}, delay);
	if (transport.keepAlive?.(entry.item) === false) {
		timer.unref();
	}
	entry.timer = timer;
}

function now(transport: { now?: () => number }): number {
	return transport.now?.() ?? Date.now();
}

// --- User-gate convenience specialization (delegates to the generic delivery primitives) ---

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

export type UserGateDeliveryItem = Readonly<{
	branchId: BranchId;
	effectId: string;
	opened: UserInteractionOpenedLog;
}>;

export type PendingUserGate = PendingDelivery<UserGateDeliveryItem>;

/** Open, unconfirmed user gates keyed by branch and gate seqId. */
export type UserGateDeliveryState = DeliveryState<UserGateDeliveryItem>;

export function createUserGateDeliveryState(): UserGateDeliveryState {
	return createDeliveryState();
}

/** Start delivering an open, unconfirmed user gate. Re-tracking a known gate is a no-op. */
export function trackUserGate(
	state: UserGateDeliveryState,
	transport: UserGateTransport,
	branchId: BranchId,
	effectId: string,
	opened: UserInteractionOpenedLog,
): void {
	trackDelivery(state, adaptUserGateTransport(transport), userGateKey(branchId, opened.seqId), {
		branchId,
		effectId,
		opened,
	});
}

/** A host confirmed the gate, or the gate resolved or left the branch's history. */
export function settleUserGate(state: UserGateDeliveryState, branchId: BranchId, gateSeqId: number): void {
	settleDelivery(state, userGateKey(branchId, gateSeqId));
}

export function dropBranchUserGates(state: UserGateDeliveryState, branchId: BranchId): void {
	dropDeliveriesMatching(state, (item) => item.branchId === branchId);
}

/** A host connected: serve every unconfirmed gate now and restart its backoff and deadline. */
export function resendUserGates(state: UserGateDeliveryState, transport: UserGateTransport, peer?: RunEventPeer): void {
	resendDeliveries(state, adaptUserGateTransport(transport), peer);
}

export function pendingUserGates(
	state: UserGateDeliveryState,
): readonly Readonly<{ branchId: BranchId; gateSeqId: number; attempts: number }>[] {
	return pendingDeliveries(state).map(({ item, attempts }) => ({
		branchId: item.branchId,
		gateSeqId: item.opened.seqId,
		attempts,
	}));
}

/** Stop every timer and forget every gate; the runner is closing. */
export function closeUserGateDelivery(state: UserGateDeliveryState): void {
	closeDelivery(state);
}

export function userGateMessage(runId: string, item: UserGateDeliveryItem, attempt: number): UserGateEvent {
	const { opened } = item;
	return {
		kind: "user_gate",
		runId,
		branchId: item.branchId,
		gateSeqId: opened.seqId,
		actionUid: opened.actionUid,
		prompt: opened.prompt,
		options: opened.options,
		events: opened.events,
		...(opened.reply === undefined ? {} : { reply: opened.reply }),
		attempt,
	};
}

function adaptUserGateTransport(transport: UserGateTransport): DeliveryTransport<UserGateDeliveryItem> {
	return {
		policy: transport.policy,
		...(transport.now === undefined ? {} : { now: transport.now }),
		buildMessage: (item, attempt) => userGateMessage(transport.runId, item, attempt),
		send: transport.send,
		onGiveUp: ({ item, attempts, elapsedMs }) =>
			transport.onGiveUp({
				branchId: item.branchId,
				effectId: item.effectId,
				gateSeqId: item.opened.seqId,
				attempts,
				elapsedMs,
			}),
	};
}

function userGateKey(branchId: BranchId, gateSeqId: number): string {
	return `${branchId}\0${gateSeqId}`;
}
