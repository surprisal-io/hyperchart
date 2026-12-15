import type { BranchId } from "../../core/durable_events.js";

/**
 * Presentation receipts record that one host session has shown (or is about to
 * show) one durable fact to a human. They are never semantic: gates and their
 * answers live only in the journal. A claim is a short lease that stops two
 * presenters of the same session from racing; a confirmation is permanent and
 * suppresses redelivery. Each backend persists them beside its run identity.
 */
export type PresentationSubject = Readonly<{ kind: "user_interaction"; branchId: BranchId; seqId: number }>;

export type PresentationReceiptKey = Readonly<{
	subject: PresentationSubject;
	host: string;
	sessionId: string;
}>;

export type PresentationReceiptState = "claimed" | "confirmed";

/** A stored receipt: the host's opaque payload plus the store's publication order. */
export type StoredPresentationReceipt = Readonly<{
	state: PresentationReceiptState;
	payload: unknown;
	/** Monotonic publication order within the run, comparable across hosts. */
	order?: bigint;
}>;

export type PresentationReceiptView = Readonly<{
	claimed?: StoredPresentationReceipt;
	confirmed?: StoredPresentationReceipt;
}>;

export type ClaimPresentationReceiptInput = Readonly<{
	payload: unknown;
	/** Wall-clock instant the claim is made; injectable for deterministic tests. */
	now: number;
	/** Absolute lease expiry; an expired claim may be replaced by a new one. */
	leaseUntil: number;
}>;

/** Stable textual identity of a subject; the PostgreSQL key and the JSONL directory derive from it. */
export function presentationSubjectKey(subject: PresentationSubject): string {
	switch (subject.kind) {
		case "user_interaction":
			return `user_interaction/${subject.branchId}/${subject.seqId}`;
	}
}
