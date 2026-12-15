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

type Pending = {
	branchId: BranchId;
	opened: UserInteractionOpenedLog;
	attempt: number;
	firstSentAt: number;
	timer: NodeJS.Timeout | undefined;
};

export class UserGateDelivery {
	private readonly pending = new Map<string, Pending>();
	private closed = false;

	constructor(
		private readonly options: Readonly<{
			runId: string;
			policy: UserGateDeliveryPolicy;
			now?: () => number;
			send(message: RunnerToHostMessage, peer?: RunEventPeer): void;
			onGiveUp(gate: UserGateGiveUp): void;
		}>,
	) {}

	/** Start delivering an open, unconfirmed user gate. Re-tracking a known gate is a no-op. */
	track(branchId: BranchId, opened: UserInteractionOpenedLog): void {
		if (this.closed || this.pending.has(key(branchId, opened.seqId))) {
			return;
		}
		const entry: Pending = { branchId, opened, attempt: 0, firstSentAt: this.now(), timer: undefined };
		this.pending.set(key(branchId, opened.seqId), entry);
		this.dispatch(entry);
	}

	/** A host confirmed the gate, or the gate resolved or left the branch's history. */
	settle(branchId: BranchId, gateSeqId: number): void {
		const entry = this.pending.get(key(branchId, gateSeqId));
		if (entry === undefined) {
			return;
		}
		clearTimeout(entry.timer);
		this.pending.delete(key(branchId, gateSeqId));
	}

	dropBranch(branchId: BranchId): void {
		for (const entry of [...this.pending.values()]) {
			if (entry.branchId === branchId) {
				this.settle(branchId, entry.opened.seqId);
			}
		}
	}

	/** A host connected: serve every unconfirmed gate now and restart its backoff and deadline. */
	hello(peer?: RunEventPeer): void {
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
			entry.attempt = 0;
			entry.firstSentAt = this.now();
			this.dispatch(entry, peer);
		}
	}

	pendingGates(): readonly Readonly<{ branchId: BranchId; gateSeqId: number; attempts: number }>[] {
		return [...this.pending.values()].map((entry) => ({
			branchId: entry.branchId,
			gateSeqId: entry.opened.seqId,
			attempts: entry.attempt,
		}));
	}

	close(): void {
		this.closed = true;
		for (const entry of this.pending.values()) {
			clearTimeout(entry.timer);
		}
		this.pending.clear();
	}

	private dispatch(entry: Pending, peer?: RunEventPeer): void {
		entry.attempt++;
		this.options.send(this.message(entry), peer);
		const { initialDelayMs, maxDelayMs, deadlineMs } = this.options.policy;
		const delay = Math.min(initialDelayMs * 2 ** (entry.attempt - 1), maxDelayMs);
		// The timer must keep a detached runner alive: a parked gate is its only pending work.
		entry.timer = setTimeout(() => {
			entry.timer = undefined;
			if (this.closed || !this.pending.has(key(entry.branchId, entry.opened.seqId))) {
				return;
			}
			const elapsedMs = this.now() - entry.firstSentAt;
			if (elapsedMs >= deadlineMs) {
				this.pending.delete(key(entry.branchId, entry.opened.seqId));
				this.options.onGiveUp({
					branchId: entry.branchId,
					gateSeqId: entry.opened.seqId,
					attempts: entry.attempt,
					elapsedMs,
				});
				return;
			}
			this.dispatch(entry);
		}, delay);
	}

	private message(entry: Pending): UserGateEvent {
		const { opened } = entry;
		return {
			kind: "user_gate",
			runId: this.options.runId,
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

	private now(): number {
		return this.options.now?.() ?? Date.now();
	}
}

function key(branchId: BranchId, gateSeqId: number): string {
	return `${branchId}\0${gateSeqId}`;
}
