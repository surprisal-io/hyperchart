import type { BranchId, UserInteractionOpenedLog } from "../core/durable_events.js";
import type { RunEventPeer, RunnerToHostMessage, UserGateEvent } from "../runtime/generic/run_events.js";

/**
 * Delivery of open user() gates to host sessions. The runner publishes each
 * open gate, then waits for a host to confirm it showed the gate; until then it
 * re-sends with exponential backoff, and gives up after a deadline because
 * nobody is listening. Confirmation and resolution both stop the retries; a host
 * reconnecting resets them so a fresh session is served immediately.
 *
 * Only user() gates are delivered. Machine gate() actions park the branch and
 * wait for a resolved fact through the control mailbox; they send nothing.
 */
export type UserGateDeliveryPolicy = Readonly<{
	/** First retry delay; doubles each attempt. */
	initialDelayMs: number;
	maxDelayMs: number;
	/** Time since the first send after which an unconfirmed gate fails the run. */
	deadlineMs: number;
}>;

export const DEFAULT_USER_GATE_DELIVERY: UserGateDeliveryPolicy = {
	initialDelayMs: 5_000,
	maxDelayMs: 5 * 60_000,
	deadlineMs: 60 * 60_000,
};

export type UserGateGiveUp = Readonly<{ branchId: BranchId; gateSeqId: number; attempts: number; elapsedMs: number }>;

export type UserGateDeliveryOptions = Readonly<{
	runId: string;
	policy: UserGateDeliveryPolicy;
	now?: () => number;
	send(message: RunnerToHostMessage, peer?: RunEventPeer): void;
	onGiveUp(gate: UserGateGiveUp): void;
}>;

export type UserGateDelivery = Readonly<{
	/** Start delivering an open, unconfirmed user gate. Re-tracking a known gate is a no-op. */
	track(branchId: BranchId, opened: UserInteractionOpenedLog): void;
	/** A host confirmed the gate, or the gate resolved or left the branch's history. */
	settle(branchId: BranchId, gateSeqId: number): void;
	dropBranch(branchId: BranchId): void;
	/** A host connected: serve every unconfirmed gate now and restart its backoff and deadline. */
	hello(peer?: RunEventPeer): void;
	pendingGates(): readonly Readonly<{ branchId: BranchId; gateSeqId: number; attempts: number }>[];
	close(): void;
}>;

type Pending = {
	branchId: BranchId;
	opened: UserInteractionOpenedLog;
	attempt: number;
	firstSentAt: number;
	timer: NodeJS.Timeout | undefined;
};

export function createUserGateDelivery(options: UserGateDeliveryOptions): UserGateDelivery {
	const pending = new Map<string, Pending>();
	let closed = false;
	const now = () => options.now?.() ?? Date.now();

	const message = (entry: Pending): UserGateEvent => {
		const { opened } = entry;
		return {
			kind: "user_gate",
			runId: options.runId,
			branchId: entry.branchId,
			gateSeqId: opened.seqId,
			actionUid: opened.actionUid,
			prompt: opened.prompt,
			options: opened.options,
			events: opened.events,
			...(opened.reply === undefined ? {} : { reply: opened.reply }),
			attempt: entry.attempt,
		};
	};

	const dispatch = (entry: Pending, peer?: RunEventPeer): void => {
		entry.attempt++;
		options.send(message(entry), peer);
		const { initialDelayMs, maxDelayMs, deadlineMs } = options.policy;
		const delay = Math.min(initialDelayMs * 2 ** (entry.attempt - 1), maxDelayMs);
		// The timer must keep a detached runner alive: a parked gate is its only pending work.
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			if (closed || !pending.has(key(entry.branchId, entry.opened.seqId))) {
				return;
			}
			const elapsedMs = now() - entry.firstSentAt;
			if (elapsedMs >= deadlineMs) {
				pending.delete(key(entry.branchId, entry.opened.seqId));
				options.onGiveUp({
					branchId: entry.branchId,
					gateSeqId: entry.opened.seqId,
					attempts: entry.attempt,
					elapsedMs,
				});
				return;
			}
			dispatch(entry);
		}, delay);
	};

	const settle = (branchId: BranchId, gateSeqId: number): void => {
		const entry = pending.get(key(branchId, gateSeqId));
		if (entry === undefined) {
			return;
		}
		clearTimeout(entry.timer);
		pending.delete(key(branchId, gateSeqId));
	};

	return {
		track(branchId, opened) {
			if (closed || pending.has(key(branchId, opened.seqId))) {
				return;
			}
			const entry: Pending = { branchId, opened, attempt: 0, firstSentAt: now(), timer: undefined };
			pending.set(key(branchId, opened.seqId), entry);
			dispatch(entry);
		},
		settle,
		dropBranch(branchId) {
			for (const entry of [...pending.values()]) {
				if (entry.branchId === branchId) {
					settle(branchId, entry.opened.seqId);
				}
			}
		},
		hello(peer) {
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
				entry.attempt = 0;
				entry.firstSentAt = now();
				dispatch(entry, peer);
			}
		},
		pendingGates() {
			return [...pending.values()].map((entry) => ({
				branchId: entry.branchId,
				gateSeqId: entry.opened.seqId,
				attempts: entry.attempt,
			}));
		},
		close() {
			closed = true;
			for (const entry of pending.values()) {
				clearTimeout(entry.timer);
			}
			pending.clear();
		},
	};
}

function key(branchId: BranchId, gateSeqId: number): string {
	return `${branchId}\0${gateSeqId}`;
}
