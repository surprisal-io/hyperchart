import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UserInteractionOpenedLog } from "../packages/hyperchart/src/core/durable_events.js";
import type { RunnerToHostMessage } from "../packages/hyperchart/src/runtime/generic/run_events.js";
import {
	closeUserGateDelivery,
	createUserGateDeliveryState,
	dropBranchUserGates,
	pendingUserGates,
	resendUserGates,
	settleUserGate,
	trackUserGate,
	type UserGateDeliveryState,
	type UserGateGiveUp,
	type UserGateTransport,
} from "../packages/hyperchart/src/runner/user_gate_delivery.js";

function opened(seqId: number): UserInteractionOpenedLog {
	return {
		type: "user_interaction",
		kind: "opened",
		seqId,
		parentId: seqId - 1,
		branchId: "main",
		timestamp: 0,
		actionUid: { chart: "c", state: "ask", action: "user" },
		phaseSeqId: seqId - 1,
		prompt: "Approve?",
		options: ["APPROVED"],
		events: ["APPROVED"],
	} as UserInteractionOpenedLog;
}

describe("user gate delivery", () => {
	const sent: Array<{ message: RunnerToHostMessage; peer: boolean }> = [];
	const gaveUp: UserGateGiveUp[] = [];
	let state: UserGateDeliveryState;
	const transport: UserGateTransport = {
		runId: "run",
		policy: { initialDelayMs: 1_000, maxDelayMs: 4_000, deadlineMs: 20_000 },
		send: (message, peer) => sent.push({ message, peer: peer !== undefined }),
		onGiveUp: (gate) => gaveUp.push(gate),
	};

	beforeEach(() => {
		vi.useFakeTimers();
		sent.length = 0;
		gaveUp.length = 0;
		state = createUserGateDeliveryState();
	});
	afterEach(() => {
		closeUserGateDelivery(state);
		vi.useRealTimers();
	});

	it("sends immediately, retries with doubling delay capped at the maximum, and stops on confirmation", () => {
		trackUserGate(state, transport, "main", "user_gate:deliver:5", opened(5));
		expect(sent.map((entry) => (entry.message.kind === "user_gate" ? entry.message.attempt : undefined))).toEqual([1]);
		expect(sent[0]?.message).toMatchObject({ kind: "user_gate", runId: "run", gateSeqId: 5, prompt: "Approve?" });

		vi.advanceTimersByTime(999);
		expect(sent).toHaveLength(1);
		vi.advanceTimersByTime(1);
		expect(sent).toHaveLength(2);
		vi.advanceTimersByTime(2_000);
		expect(sent).toHaveLength(3);
		vi.advanceTimersByTime(4_000);
		expect(sent).toHaveLength(4);
		vi.advanceTimersByTime(4_000); // capped at maxDelayMs, not 8s
		expect(sent).toHaveLength(5);

		settleUserGate(state, "main", 5);
		vi.advanceTimersByTime(60_000);
		expect(sent).toHaveLength(5);
		expect(gaveUp).toEqual([]);
		expect(pendingUserGates(state)).toEqual([]);
	});

	it("gives up once the deadline passes without confirmation", () => {
		trackUserGate(state, transport, "main", "user_gate:deliver:5", opened(5));
		vi.advanceTimersByTime(30_000);
		expect(gaveUp).toEqual([
			{
				branchId: "main",
				effectId: "user_gate:deliver:5",
				gateSeqId: 5,
				attempts: expect.any(Number),
				elapsedMs: expect.any(Number),
			},
		]);
		expect(gaveUp[0]!.elapsedMs).toBeGreaterThanOrEqual(20_000);
		expect(pendingUserGates(state)).toEqual([]);
		const attemptsAtGiveUp = sent.length;
		vi.advanceTimersByTime(60_000);
		expect(sent).toHaveLength(attemptsAtGiveUp);
	});

	it("re-serves every pending gate to a connecting host and restarts backoff and deadline", () => {
		trackUserGate(state, transport, "main", "user_gate:deliver:5", opened(5));
		trackUserGate(state, transport, "fork", "user_gate:deliver:9", opened(9));
		vi.advanceTimersByTime(15_000);
		const before = sent.length;
		const peer = { send: (message: RunnerToHostMessage) => sent.push({ message, peer: true }) };
		resendUserGates(state, transport, peer);
		const hello = sent.slice(before);
		expect(
			hello.map((entry) => [
				entry.message.kind === "user_gate" ? entry.message.gateSeqId : undefined,
				entry.message.kind === "user_gate" ? entry.message.attempt : undefined,
				entry.peer,
			]),
		).toEqual([
			[5, 1, true],
			[9, 1, true],
		]);
		// Deadline restarted at hello: 15s already elapsed must not count.
		vi.advanceTimersByTime(19_000);
		expect(gaveUp).toEqual([]);
		vi.advanceTimersByTime(6_000);
		expect(gaveUp.map((gate) => gate.gateSeqId).sort()).toEqual([5, 9]);
	});

	it("ignores duplicate tracking and drops a branch's gates together", () => {
		trackUserGate(state, transport, "main", "user_gate:deliver:5", opened(5));
		trackUserGate(state, transport, "main", "user_gate:deliver:5", opened(5));
		trackUserGate(state, transport, "main", "user_gate:deliver:7", opened(7));
		expect(sent).toHaveLength(2);
		dropBranchUserGates(state, "main");
		expect(pendingUserGates(state)).toEqual([]);
		vi.advanceTimersByTime(60_000);
		expect(sent).toHaveLength(2);
		expect(gaveUp).toEqual([]);
	});
});
