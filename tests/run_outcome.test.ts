import { describe, expect, it } from "vitest";
import { explainReplay, normalizeChartConfig } from "../packages/hyperchart/src/index.js";
import { agent, chart, failed, final } from "../packages/hyperchart/src/core/dsl.js";
import type { DurableLogRecord } from "../packages/hyperchart/src/core/durable_events.js";
import type { ActionUID, ChartAst, StateActionAst } from "../packages/hyperchart/src/core/types.js";
import { createMachine, stepMachine, type MachineState } from "../packages/hyperchart/src/core/machine.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import {
	loadBranchProjection,
	prepareProjectionCheckpoint,
	projectionContractForAst,
} from "../packages/hyperchart/src/execution/projection_restore.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import {
	createFailureProvenanceTracker,
	finalMachineFailureMessage,
	terminalStateForFinalMachine,
} from "../packages/hyperchart/src/execution/run_outcome.js";

function ast(config: Parameters<typeof normalizeChartConfig>[0]): ChartAst {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(JSON.stringify(result.diagnostics));
	}
	return result.ast;
}

function stateFromLog(ast: ChartAst, log: readonly DurableLogRecord[]): MachineState {
	return createMachine(ast, projectBranch(createBranchProjection(ast), ast, log));
}

function definitionForUid(uid: ActionUID): StateActionAst {
	return { kind: "agent", uid, name: "test-worker", onFail: { nudge: 2, restart: 1 } };
}

describe("run outcome", () => {
	it("classifies durable global failure intent as a failed run", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "failure-route",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
					failed: failed(),
				},
			}),
		);
		const uid = { chart: "failure-route", state: "work", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: uid,
				definition: definitionForUid(uid),
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{ type: "failure_intent", origin: "work", error: "boom", parentId: 1, seqId: 2, branchId: "main", timestamp: 2 },
		];

		const state = stateFromLog(machineAst, log);
		expect(terminalStateForFinalMachine(state)).toBe("failed");
		expect(finalMachineFailureMessage(state, log)).toBe("boom");
	});

	it("ignores unrelated structured FAILED errors even for an explicitly failed terminal", () => {
		const completeAst = ast(chart({ kind: "chart", id: "complete", initial: "done", states: { done: final() } }));
		const failedAst = ast(chart({ kind: "chart", id: "failed", initial: "failed", states: { failed: failed() } }));
		const uid = { chart: "failed", state: "work", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "complete",
				actionUid: uid,
				event: { type: "FAILED", error: { message: "boom", code: 7 } },
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
		];

		expect(finalMachineFailureMessage(stateFromLog(failedAst, []), log)).toBe(
			"chart reached failed terminal state 'failed'",
		);
		expect(finalMachineFailureMessage(stateFromLog(completeAst, []), log)).toBeUndefined();
	});

	it("does not invent an error when a domain recovery later enters an explicit failed terminal", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "stale-error-route",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { NEEDS_RECOVERY: "recover" } },
					recover: { kind: "state", action: agent("fixer"), transitions: { DONE: "failed" } },
					failed: failed(),
				},
			}),
		);
		const work = { chart: "stale-error-route", state: "work", action: "agent" };
		const recover = { chart: "stale-error-route", state: "recover", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: work,
				definition: definitionForUid(work),
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: work,
				event: { type: "NEEDS_RECOVERY" },
				parentId: 1,
				seqId: 2,
				branchId: "main",
				timestamp: 2,
			},
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: recover,
				definition: definitionForUid(recover),
				parentId: 2,
				seqId: 3,
				branchId: "main",
				timestamp: 3,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: recover,
				event: { type: "DONE" },
				parentId: 3,
				seqId: 4,
				branchId: "main",
				timestamp: 4,
			},
		];

		expect(finalMachineFailureMessage(stateFromLog(machineAst, log), log)).toBe(
			"chart reached failed terminal state 'failed'",
		);
	});

	it("keeps recovered workflows complete when a later success reaches done", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "recovered-route",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done", NEEDS_RECOVERY: "recover" } },
					recover: { kind: "state", action: agent("fixer"), transitions: { DONE: "done", GIVE_UP: "failed" } },
					done: final(),
					failed: failed(),
				},
			}),
		);
		const work = { chart: "recovered-route", state: "work", action: "agent" };
		const recover = { chart: "recovered-route", state: "recover", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: work,
				definition: definitionForUid(work),
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: work,
				event: { type: "NEEDS_RECOVERY" },
				parentId: 1,
				seqId: 2,
				branchId: "main",
				timestamp: 2,
			},
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: recover,
				definition: definitionForUid(recover),
				parentId: 2,
				seqId: 3,
				branchId: "main",
				timestamp: 3,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: recover,
				event: { type: "DONE" },
				parentId: 3,
				seqId: 4,
				branchId: "main",
				timestamp: 4,
			},
		];

		expect(terminalStateForFinalMachine(stateFromLog(machineAst, log))).toBe("complete");
	});

	it("returns structured BranchFailure from failure_intent with failureKind and code", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "structured-failure",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const uid = { chart: "structured-failure", state: "work", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: uid,
				definition: definitionForUid(uid),
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{
				type: "failure_intent",
				origin: "work",
				error: "Rejected experiment",
				failureKind: "validation",
				code: "EXPERIMENT_REJECTED",
				parentId: 1,
				seqId: 2,
				branchId: "main",
				timestamp: 2,
			},
		];

		const state = stateFromLog(machineAst, log);
		const tracker = createFailureProvenanceTracker(state);
		tracker.push(log);
		expect(tracker.failure()).toEqual({
			kind: "validation",
			origin: "work",
			code: "EXPERIMENT_REJECTED",
			message: "Rejected experiment",
		});
		expect(tracker.message()).toBe("Rejected experiment");
	});

	it("defaults historical failure_intent without failureKind or code to runtime without replay warnings", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "legacy-failure",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const uid = { chart: "legacy-failure", state: "work", action: "agent" };
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: uid,
				definition: { kind: "agent", uid, name: "worker", onFail: { nudge: 2, restart: 1 } },
				parentId: null,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{
				type: "failure_intent",
				origin: "work",
				error: "legacy boom",
				parentId: 1,
				seqId: 2,
				branchId: "main",
				timestamp: 2,
			},
		];

		const replay = explainReplay(machineAst, log);
		expect(replay.broken).toBeUndefined();
		expect(replay.stale).toEqual([]);
		expect(replay.skipped).toEqual([]);

		const state = stateFromLog(machineAst, log);
		const tracker = createFailureProvenanceTracker(state);
		tracker.push(log);
		expect(tracker.failure()).toEqual({
			kind: "runtime",
			origin: "work",
			message: "legacy boom",
		});
		expect("code" in (tracker.failure() ?? {})).toBe(false);
	});

	it("returns final_state BranchFailure for explicit failed() terminals", () => {
		const failedAst = ast(chart({ kind: "chart", id: "failed-leaf", initial: "failed", states: { failed: failed() } }));
		const tracker = createFailureProvenanceTracker(stateFromLog(failedAst, []));
		expect(tracker.failure()).toEqual({
			kind: "final_state",
			origin: "failed",
			message: "chart reached failed terminal state 'failed'",
		});
	});

	it("preserves failureKind and code across projection checkpoint save and restore", async () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "checkpoint-failure",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const uid = { chart: "checkpoint-failure", state: "work", action: "agent" };
		const store = new MemoryLogStore();
		await store.appendDrafts([
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: uid,
				definition: definitionForUid(uid),
			},
			{
				type: "failure_intent",
				origin: "work",
				error: "db lost",
				failureKind: "runtime",
				code: "57P01",
			},
		]);

		const contract = projectionContractForAst(machineAst);
		const initial = await loadBranchProjection({ ast: machineAst, branchId: "main", store, contract });
		expect(initial.projection.failure).toMatchObject({
			origin: "work",
			error: "db lost",
			failureKind: "runtime",
			code: "57P01",
		});

		await store.storeCheckpoint(prepareProjectionCheckpoint(initial.projection, contract));
		const restored = await loadBranchProjection({ ast: machineAst, branchId: "main", store, contract });
		expect(restored.checkpointHeadSeqId).toBe(initial.projection.seqId);
		expect(restored.replayedRecords).toBe(0);
		expect(restored.projection.failure).toEqual(initial.projection.failure);
	});

	it("populates failureKind and code on failure_intent from recoveryDecisionRecords", () => {
		const machineAst = ast(
			chart({
				kind: "chart",
				id: "recovery-kinds",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { onFail: { nudge: 0, restart: 0 } }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const uid = { chart: "recovery-kinds", state: "work", action: "agent" };
		const baseLog: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: uid,
				definition: { kind: "agent", uid, name: "worker", onFail: { nudge: 0, restart: 0 } },
				parentId: null,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
		];

		const cases = [
			{
				failure: { kind: "validation" as const, retryable: false, message: "bad reply" },
				expected: { type: "failure_intent", origin: "work", error: "bad reply", failureKind: "validation" },
			},
			{
				failure: { kind: "incomplete" as const, retryable: false, message: "never finished" },
				expected: { type: "failure_intent", origin: "work", error: "never finished", failureKind: "protocol" },
			},
			{
				failure: { kind: "runtime" as const, retryable: false, message: "conn refused", code: "ECONNREFUSED" },
				expected: {
					type: "failure_intent",
					origin: "work",
					error: "conn refused",
					failureKind: "runtime",
					code: "ECONNREFUSED",
				},
			},
		];

		for (const testCase of cases) {
			const state = stateFromLog(machineAst, baseLog);
			const out = stepMachine(state, {
				kind: "agent",
				effectId: "recovery-kinds:work:agent:1:1",
				outcome: { kind: "failed", failure: testCase.failure },
			});
			expect(out.kind).toBe("effect");
			if (out.kind !== "effect") {
				throw new Error("expected effect");
			}
			const durableEffect = out.effects.find((effect) => effect.kind === "durable_records");
			expect(durableEffect?.kind).toBe("durable_records");
			if (durableEffect?.kind !== "durable_records") {
				throw new Error("expected durable_records");
			}
			expect(durableEffect.records).toEqual([testCase.expected]);
		}
	});
});
