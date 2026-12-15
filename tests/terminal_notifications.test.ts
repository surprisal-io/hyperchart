import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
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
	confirmTerminalNotificationPresented,
	hasTerminalPresented,
	normalizeRunStatus,
	patchRunStatus,
	readRunStatus,
	recoverStaleRunStatus,
	type TerminalNotificationPayload,
} from "../packages/hyperchart/src/runtime/generic/run_status.js";
import { parseRunnerMessage } from "../packages/hyperchart/src/runtime/generic/run_events.js";
import { renderTerminalNotificationPayload } from "../packages/hyperchart/src/execution/terminal_notification.js";

const roots: string[] = [];
afterEach(() => {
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

	it("stores terminalNotification and idempotent attempt-scoped terminalPresented receipts in run status", async () => {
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
			}),
		);

		const initial = await withRunStorage(storage, () => readRunStatus(runId));
		expect(initial?.terminalNotification).toEqual(payload);
		expect(hasTerminalPresented(initial, "pi", "session-a")).toBe(false);

		// A stale attemptId confirmation is ignored.
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 50, attemptId: "attempt-old" },
			}),
		);
		expect(hasTerminalPresented(await withRunStorage(storage, () => readRunStatus(runId)), "pi", "session-a")).toBe(
			false,
		);

		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 100, attemptId: "attempt-1" },
			}),
		);
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 200, attemptId: "attempt-1" },
			}),
		);
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				confirmTerminalPresented: { host: "claude", sessionId: "session-a", at: 300, attemptId: "attempt-1" },
			}),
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

	it("automatically clears terminalNotification and terminalPresented on non-terminal states and ignores non-terminal confirmations", async () => {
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

		// Transitioning to starting (or stopped) clears both fields automatically without manual undefineds.
		const resumed = await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				chartId: "chart",
				state: "starting",
				branchIds: ["main"],
				attemptId: "attempt-2",
				error: undefined,
				exitCode: undefined,
			}),
		);
		expect(resumed.state).toBe("starting");
		expect(resumed.terminalNotification).toBeUndefined();
		expect(resumed.terminalPresented).toBeUndefined();

		// Confirmations in a non-terminal state are ignored.
		const confirmedWhileStarting = await withRunStorage(storage, () =>
			patchRunStatus(runId, { confirmTerminalPresented: { host: "pi", sessionId: "session-a", at: 200 } }),
		);
		expect(confirmedWhileStarting.terminalPresented).toBeUndefined();
	});

	it("does not fabricate a status file when confirming a missing run", async () => {
		const storage: RunStorage = { kind: "jsonl", rootDir: tempRoot(), layout: "sha256" };
		const runId = "missing-run";
		const result = await withRunStorage(storage, () => confirmTerminalNotificationPresented(runId, "pi", "session-a"));
		expect(result).toBeUndefined();
		expect(existsSync(resolveRunPaths(runId, storage).runDir)).toBe(false);
	});

	it("ignores malformed terminalPresented entries when normalizing status", () => {
		const normalizedStatus = normalizeRunStatus(
			{
				version: 2,
				runId: "run",
				chartId: "chart",
				state: "complete",
				branchIds: [],
				startedAt: 1,
				updatedAt: 2,
				terminalPresented: [{ host: "pi", sessionId: 123, at: "bad" }],
			},
			"run",
		);
		expect(normalizedStatus?.state).toBe("complete");
		expect(normalizedStatus?.terminalPresented).toBeUndefined();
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

	it("parses terminal wake-up messages on the run event channel", () => {
		expect(parseRunnerMessage(JSON.stringify({ kind: "terminal", runId: "run-1" }))).toEqual({
			kind: "terminal",
			runId: "run-1",
		});
		expect(parseRunnerMessage(JSON.stringify({ kind: "terminal" }))).toBeUndefined();
	});

	it("preserves explicit failed outcomes independently of final names", async () => {
		const ast = normalized(chart({ kind: "chart", id: "named", initial: "done", states: { done: failed() } }));
		expect(ast.states.done).toMatchObject({ kind: "final", outcome: "failed" });
	});
});
