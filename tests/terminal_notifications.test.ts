import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { agent, artifact, chart, failed, final, t, z } from "../packages/hyperchart/src/index.js";
import { artifactOf, event, input, result } from "../packages/hyperchart/src/core/dsl.js";
import type { DurableLogRecord } from "../packages/hyperchart/src/core/durable_events.js";
import { createMachine } from "../packages/hyperchart/src/core/machine.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/core/normalize.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import type { ChartAst, StateActionAst } from "../packages/hyperchart/src/core/types.js";
import {
	withRunStorage,
	resolveRunPaths,
	type RunStorage,
} from "../packages/hyperchart/src/runtime/generic/run_paths.js";
import {
	hasTerminalPresented,
	patchRunStatus,
	readRunStatus,
	recoverStaleRunStatus,
	type TerminalNotificationPayload,
} from "../packages/hyperchart/src/runtime/generic/run_status.js";
import {
	parseHostMessage,
	parseRunnerMessage,
	type RunnerToHostMessage,
} from "../packages/hyperchart/src/runtime/generic/run_events.js";
import {
	closeDelivery,
	createDeliveryState,
	pendingDeliveries,
	resendDeliveries,
	settleDelivery,
	trackDelivery,
	type DeliveryGiveUp,
	type DeliveryTransport,
} from "../packages/hyperchart/src/runner/user_gate_delivery.js";
import { renderTerminalNotificationPayload } from "../packages/hyperchart/src/execution/terminal_notification.js";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function tempRoot(): string {
	const root = mkdtempSync(join(tmpdir(), "terminal-notification-"));
	roots.push(root);
	return root;
}

function normalized(config: Parameters<typeof normalizeChartConfig>[0]): ChartAst {
	const parsed = normalizeChartConfig(config);
	if (!parsed.ok) {
		throw new Error(JSON.stringify(parsed.diagnostics));
	}
	return parsed.ast;
}

function action(ast: ChartAst, state: string): StateActionAst {
	const node = ast.states[state];
	if (node?.kind !== "state") {
		throw new Error(`Expected action state ${state}`);
	}
	return node.action;
}

describe("terminal notifications", () => {
	it("renders scoped prompts and authoritative artifact paths", async () => {
		const root = tempRoot();
		const workDir = join(root, "project");
		mkdirSync(workDir);
		const ast = normalized(
			chart({
				kind: "chart",
				id: "notify",
				initial: "prepare",
				states: {
					prepare: {
						kind: "state",
						action: agent("prepare"),
						transitions: { READY: { target: "work", input: { topic: event("topic") } } },
					},
					work: {
						kind: "state",
						input: { topic: z.string() },
						action: agent("work", { artifacts: { report: artifact(t`artifacts/${input("topic")}.txt`) } }),
						transitions: { DONE: "done" },
					},
					done: final({
						notify: {
							scope: "work",
							prompt: t`Published ${input("topic")}: ${result("work", "summary")}`,
							artifacts: [artifactOf("work", { artifact: "report" })],
						},
					}),
				},
			}),
		);
		const prepareUid = action(ast, "prepare").uid;
		const workUid = action(ast, "work").uid;
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: prepareUid,
				definition: action(ast, "prepare"),
				parentId: 0,
				seqId: 1,
				branchId: "main",
				timestamp: 1,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: prepareUid,
				event: { type: "READY", output: { topic: "alpha" } },
				parentId: 1,
				seqId: 2,
				branchId: "main",
				timestamp: 2,
			},
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid: workUid,
				definition: action(ast, "work"),
				parentId: 2,
				seqId: 3,
				branchId: "main",
				timestamp: 3,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: workUid,
				event: { type: "DONE", output: { summary: "ready" } },
				parentId: 3,
				seqId: 4,
				branchId: "main",
				timestamp: 4,
			},
		];
		const state = createMachine(ast, projectBranch(createBranchProjection(ast), ast, log));
		const payload = renderTerminalNotificationPayload(state, {
			runId: "run",
			branchId: "main",
			workDir,
			outcome: "complete",
		});

		expect(payload.prompt).toContain("Published alpha: ready");
		expect(payload.artifacts).toEqual([join(workDir, "artifacts", "alpha.txt")]);
		expect(payload.prompt).toContain(join(workDir, "artifacts", "alpha.txt"));
	});

	it("stores terminalNotification and idempotent terminalPresented receipts in run status", async () => {
		const storage: RunStorage = { kind: "jsonl", rootDir: tempRoot(), layout: "sha256" };
		const runId = "run";
		mkdirSync(resolveRunPaths(runId, storage).runDir, { recursive: true });
		const payload: TerminalNotificationPayload = {
			runId,
			branchId: "main",
			chartId: "done",
			outcome: "complete",
			prompt: "Run completed.",
			artifacts: [],
		};
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				chartId: "done",
				state: "complete",
				branchIds: [],
				attemptId: "attempt-1",
				terminalNotification: payload,
				terminalPresented: undefined,
			}),
		);

		const initial = await withRunStorage(storage, () => readRunStatus(runId));
		expect(initial?.terminalNotification).toEqual(payload);
		expect(hasTerminalPresented(initial, "pi", "session-a")).toBe(false);

		await withRunStorage(storage, () =>
			patchRunStatus(runId, { confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 100 } }),
		);
		await withRunStorage(storage, () =>
			patchRunStatus(runId, { confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 200 } }),
		);
		await withRunStorage(storage, () =>
			patchRunStatus(runId, { confirmTerminalPresented: { host: "claude", sessionId: "session-a", at: 300 } }),
		);

		const after = await withRunStorage(storage, () => readRunStatus(runId));
		expect(after?.terminalPresented).toEqual([
			{ host: "pi", sessionId: "session-a", at: 100 },
			{ host: "claude", sessionId: "session-a", at: 300 },
		]);
		expect(hasTerminalPresented(after, "pi", "session-a")).toBe(true);
		expect(hasTerminalPresented(after, "claude", "session-a")).toBe(true);
		expect(hasTerminalPresented(after, "pi", "session-b")).toBe(false);
	});

	it("clears terminalNotification and terminalPresented when resuming to starting", async () => {
		const storage: RunStorage = { kind: "jsonl", rootDir: tempRoot(), layout: "sha256" };
		const runId = "run";
		mkdirSync(resolveRunPaths(runId, storage).runDir, { recursive: true });
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				chartId: "chart",
				state: "failed",
				branchIds: [],
				error: "first failure",
				terminalNotification: {
					runId,
					branchId: "main",
					chartId: "chart",
					outcome: "failed",
					prompt: "first attempt failed",
					artifacts: [],
					error: "first failure",
				},
				confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 100 },
			}),
		);

		const resumed = await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				chartId: "chart",
				state: "starting",
				branchIds: ["main"],
				attemptId: "attempt-2",
				error: undefined,
				exitCode: undefined,
				terminalNotification: undefined,
				terminalPresented: undefined,
			}),
		);
		expect(resumed.state).toBe("starting");
		expect(resumed.terminalNotification).toBeUndefined();
		expect(resumed.terminalPresented).toBeUndefined();
	});

	it("recovers a stale dead run into failed status with a terminal notification", async () => {
		const storage: RunStorage = { kind: "jsonl", rootDir: tempRoot(), layout: "sha256" };
		const runId = "stale-run";
		mkdirSync(resolveRunPaths(runId, storage).runDir, { recursive: true });
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				chartId: "chart",
				state: "running",
				branchIds: ["main"],
				pid: 999_999,
				heartbeatAt: 1,
			}),
		);

		const recovered = await withRunStorage(storage, () => recoverStaleRunStatus(runId, 60_000));
		expect(recovered?.state).toBe("failed");
		expect(recovered?.branchIds).toEqual([]);
		expect(recovered?.terminalNotification).toMatchObject({
			runId,
			branchId: "main",
			chartId: "chart",
			outcome: "failed",
		});
		expect(recovered?.terminalPresented).toBeUndefined();
	});

	it("parses terminal, terminal_ref, and terminal_presented event channel messages", () => {
		const payload: TerminalNotificationPayload = {
			runId: "run-1",
			branchId: "main",
			chartId: "chart-1",
			outcome: "complete",
			prompt: "Done.",
			artifacts: ["/tmp/a.txt"],
		};
		expect(parseRunnerMessage(JSON.stringify({ kind: "terminal", runId: "run-1", payload, attempt: 1 }))).toEqual({
			kind: "terminal",
			runId: "run-1",
			payload,
			attempt: 1,
		});
		expect(parseRunnerMessage(JSON.stringify({ kind: "terminal_ref", runId: "run-1", attempt: 2 }))).toEqual({
			kind: "terminal_ref",
			runId: "run-1",
			attempt: 2,
		});
		expect(
			parseHostMessage(
				JSON.stringify({ kind: "terminal_presented", runId: "run-1", host: "pi", sessionId: "session-a" }),
			),
		).toEqual({
			kind: "terminal_presented",
			runId: "run-1",
			host: "pi",
			sessionId: "session-a",
		});
		expect(
			parseRunnerMessage(JSON.stringify({ kind: "terminal", runId: "run-1", payload: {}, attempt: 1 })),
		).toBeUndefined();
	});

	it("delivers terminal notifications with backoff, resets on hello, and stops on settle or deadline", () => {
		vi.useFakeTimers();
		vi.setSystemTime(1_000_000);
		const sent: RunnerToHostMessage[] = [];
		const gaveUp: DeliveryGiveUp<TerminalNotificationPayload>[] = [];
		const state = createDeliveryState<TerminalNotificationPayload>();
		const transport: DeliveryTransport<TerminalNotificationPayload> = {
			policy: { initialDelayMs: 1_000, maxDelayMs: 4_000, deadlineMs: 10_000 },
			buildMessage: (payload, attempt) => ({ kind: "terminal", runId: payload.runId, payload, attempt }),
			send: (message) => sent.push(message),
			keepAlive: () => false,
			onGiveUp: (entry) => gaveUp.push(entry),
		};
		const payload: TerminalNotificationPayload = {
			runId: "run-1",
			branchId: "main",
			chartId: "chart-1",
			outcome: "complete",
			prompt: "Done.",
			artifacts: [],
		};

		trackDelivery(state, transport, "terminal", payload);
		expect(sent).toHaveLength(1);
		expect(sent[0]).toEqual({ kind: "terminal", runId: "run-1", payload, attempt: 1 });

		vi.advanceTimersByTime(1_000);
		expect(sent).toHaveLength(2);
		expect(sent[1]?.attempt).toBe(2);

		resendDeliveries(state, transport);
		expect(sent).toHaveLength(3);
		expect(sent[2]?.attempt).toBe(1);

		vi.advanceTimersByTime(11_000);
		expect(gaveUp).toHaveLength(1);
		expect(pendingDeliveries(state)).toEqual([]);

		// Settling cancels further retries immediately.
		trackDelivery(state, transport, "terminal", payload);
		const countAfterTrack = sent.length;
		settleDelivery(state, "terminal");
		vi.advanceTimersByTime(20_000);
		expect(sent).toHaveLength(countAfterTrack);
		closeDelivery(state);
	});

	it("preserves explicit failed outcomes independently of final names", async () => {
		const ast = normalized(chart({ kind: "chart", id: "named", initial: "done", states: { done: failed() } }));
		expect(ast.states.done).toMatchObject({ kind: "final", outcome: "failed" });
	});
});
