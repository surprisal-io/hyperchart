import { existsSync, mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	requestLiveRunnerSteerSession,
	RunnerControlUnavailableError,
	watchRunnerControl,
} from "../../packages/hyperchart/src/runtime/generic/runner_control.js";
import { patchRunStatus } from "../../packages/hyperchart/src/runtime/generic/run_status.js";
import {
	resolveRunPaths,
	withRunStorage,
	type RunStorage,
} from "../../packages/hyperchart/src/runtime/generic/run_paths.js";
import { deleteRunStorage, initializeRun, saveRunMeta } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { createHyperchartRunnerController } from "../../packages/hyperchart/src/runner/runner_main.js";
import { readSessionTranscript } from "../../packages/pi-hyperchart/src/runtime/pi/session_transcript.js";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function tempSessions(): string {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-live-session-"));
	roots.push(root);
	const sessions = join(root, "sessions");
	mkdirSync(sessions);
	return sessions;
}

describe("live inspector sessions", () => {
	it("reads a compact transcript from a persisted Pi session", () => {
		const sessions = tempSessions();
		const file = join(sessions, "session.jsonl");
		writeFileSync(
			file,
			[
				JSON.stringify({
					type: "session",
					version: 3,
					id: "session",
					timestamp: "2026-01-01T00:00:00.000Z",
					cwd: "/tmp",
				}),
				JSON.stringify({
					type: "message",
					id: "u1",
					parentId: null,
					timestamp: "2026-01-01T00:00:01.000Z",
					message: { role: "user", content: "Do the work", timestamp: 1_700_000_000_000 },
				}),
				JSON.stringify({
					type: "message",
					id: "a1",
					parentId: "u1",
					timestamp: "2026-01-01T00:00:02.000Z",
					message: {
						role: "assistant",
						content: [
							{ type: "thinking", thinking: "Need to inspect the file first" },
							{ type: "text", text: "Working" },
							{ type: "toolCall", id: "call-1", name: "read", arguments: { path: "src/a.ts" } },
						],
						timestamp: 1_700_000_001_000,
					},
				}),
				JSON.stringify({
					type: "message",
					id: "t1",
					parentId: "a1",
					timestamp: "2026-01-01T00:00:03.000Z",
					message: {
						role: "toolResult",
						toolCallId: "call-1",
						toolName: "read",
						content: [{ type: "text", text: "file contents" }],
						isError: false,
						timestamp: 1_700_000_002_000,
					},
				}),
			].join("\n"),
		);

		expect(readSessionTranscript(sessions, file)).toEqual([
			expect.objectContaining({ id: "u1", role: "user", text: "Do the work" }),
			expect.objectContaining({ id: "a1:reasoning", role: "reasoning", text: "Need to inspect the file first" }),
			expect.objectContaining({ id: "a1", role: "assistant", text: "Working" }),
			expect.objectContaining({
				id: "a1:tool:2",
				role: "tool",
				toolName: "read",
				toolCallId: "call-1",
				toolStatus: "completed",
				toolInput: expect.stringContaining('"path": "src/a.ts"'),
				toolOutput: "file contents",
			}),
		]);
	});

	it("can retain a full Pi transcript for per-visit segmentation", () => {
		const sessions = tempSessions();
		const file = join(sessions, "long-session.jsonl");
		writeFileSync(
			file,
			Array.from({ length: 130 }, (_, index) =>
				JSON.stringify({
					type: "message",
					id: `u${index}`,
					timestamp: new Date(1_700_000_000_000 + index).toISOString(),
					message: { role: "user", content: `message ${index}` },
				}),
			).join("\n"),
		);

		expect(readSessionTranscript(sessions, file)).toHaveLength(120);
		expect(readSessionTranscript(sessions, file)?.[0]?.id).toBe("u10");
		expect(readSessionTranscript(sessions, file, { limit: false })).toHaveLength(130);
	});

	it("delivers steering through the runner control mailbox, routes by branch, and rejects stopped runs", async () => {
		const root = mkdtempSync(join(tmpdir(), "hyperchart-steer-control-"));
		roots.push(root);
		const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" };
		mkdirSync(storage.rootDir);
		const runId = "steer-control-run";
		await withRunStorage(storage, async () => {
			await initializeRun(runId);
			await patchRunStatus(runId, {
				chartId: "demo",
				state: "running",
				branchIds: ["main", "experiment"],
				attemptId: "attempt-1",
				pid: process.pid,
				heartbeatAt: Date.now(),
			});
			const main: string[] = [];
			const experiment: string[] = [];
			const stop = watchRunnerControl(runId, "attempt-1", async (request) => {
				if (request.kind !== "steer_session") {
					throw new Error("unexpected request");
				}
				if (request.branchId === "experiment" && request.actionKey === "same-action") {
					experiment.push(request.message);
					return { actionName: "worker", invokeSeqId: 22 };
				}
				if (request.branchId === "main" && request.actionKey === "agent-key") {
					main.push(request.message);
					return { actionName: "agent", invokeSeqId: 17 };
				}
				throw new Error(`No live agent session '${request.actionKey}' on branch '${request.branchId}'`);
			});
			try {
				const steered = await requestLiveRunnerSteerSession(runId, {
					branchId: "experiment",
					actionKey: "same-action",
					message: "only experiment",
				});
				expect(steered).toEqual({ actionName: "worker", invokeSeqId: 22 });
				expect(experiment).toEqual(["only experiment"]);
				expect(main).toEqual([]);
				expect(existsSync(join(resolveRunPaths(runId, storage).runDir, "sessions", "steering"))).toBe(false);

				await expect(
					requestLiveRunnerSteerSession(runId, {
						branchId: "main",
						actionKey: "missing-action",
						message: "hello",
					}),
				).rejects.toThrow(/No live agent session/);
			} finally {
				stop();
			}

			await patchRunStatus(runId, { state: "stopped", branchIds: [], pid: undefined, heartbeatAt: undefined });
			await expect(
				requestLiveRunnerSteerSession(runId, {
					branchId: "main",
					actionKey: "agent-key",
					message: "too late",
				}),
			).rejects.toBeInstanceOf(RunnerControlUnavailableError);
		});
	});

	for (const kind of ["jsonl", "postgres"] as const) {
		const dsn = process.env.HYPERCHART_PG_DSN;
		const testFn = kind === "postgres" && dsn === undefined ? it.skip : it;
		testFn(`steers a live runner executor end-to-end over ${kind} without creating sessions/steering`, async () => {
			const root = mkdtempSync(join(tmpdir(), `hyperchart-steer-e2e-${kind}-`));
			roots.push(root);
			const storage: RunStorage =
				kind === "jsonl"
					? { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" }
					: { kind: "postgres", dsn: dsn as string, rootDir: join(root, "runs"), layout: "sha256" };
			mkdirSync(storage.rootDir);
			const chartPath = join(root, "chart.ts");
			writeFileSync(
				chartPath,
				`import { chart, agent, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "steer-e2e", initial: "work", states: {
  work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
  done: final(),
} });`,
			);
			const runId = `steer-e2e-${kind}-${Date.now()}`;
			await withRunStorage(storage, async () => {
				await initializeRun(runId);
				await saveRunMeta(runId, {
					chartId: "steer-e2e",
					chartPath,
					workDir: root,
					createdAt: new Date().toISOString(),
				});
				let release!: () => void;
				let started!: () => void;
				const isStarted = new Promise<void>((resolve) => {
					started = resolve;
				});
				const steeredMessages: string[] = [];
				const controller = await createHyperchartRunnerController(
					{
						runId,
						storage,
						chartId: "steer-e2e",
						chartPath,
						workDir: root,
						branchId: "main",
						attemptId: "attempt-e2e",
					},
					() => ({
						start(_effect, emit) {
							started();
							void new Promise<void>((resolve) => {
								release = resolve;
							}).then(() => emit({ kind: "completed", event: { type: "DONE" } }));
						},
						async cancel() {},
						async dispose() {},
						async steer(actionKey, message) {
							if (actionKey !== "steer-e2e:work:agent") {
								return undefined;
							}
							steeredMessages.push(message);
							return { actionName: "worker", invokeSeqId: 2 };
						},
					}),
				);
				const running = controller.start();
				try {
					await isStarted;
					const result = await requestLiveRunnerSteerSession(runId, {
						branchId: "main",
						actionKey: "steer-e2e:work:agent",
						message: "change plan",
					});
					expect(result).toEqual({ actionName: "worker", invokeSeqId: 2 });
					expect(steeredMessages).toEqual(["change plan"]);
					expect(existsSync(join(resolveRunPaths(runId, storage).runDir, "sessions", "steering"))).toBe(false);
				} finally {
					release?.();
					await running;
					if (kind === "postgres") {
						await deleteRunStorage(runId);
					}
				}
			});
		});
	}
});
