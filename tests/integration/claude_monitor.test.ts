import {
	withRunStorage,
	resolveRunPaths,
	type RunStorage,
} from "../../packages/hyperchart/src/runtime/generic/run_paths.js";
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	emitPendingClaudeNotifications,
	emitPendingClaudeTerminalNotifications,
	emitPendingClaudeUserInteraction,
	ownedClaudeUserInteractionSummary,
	pendingOwnedClaudeTerminalRequests,
} from "../../packages/claude-hyperchart/src/monitor.js";
import { watchRun } from "../../packages/claude-hyperchart/src/mcp/spawn_runner.js";
import { JsonlLogStore } from "../../packages/hyperchart/src/runtime/generic/log_store.js";
import {
	hasTerminalPresented,
	patchRunStatus,
	readRunStatus,
} from "../../packages/hyperchart/src/runtime/generic/run_status.js";

const roots: string[] = [];
afterEach(() => {
	vi.useRealTimers();
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function world(layout: RunStorage["layout"] = "run-id") {
	const root = mkdtempSync(join(tmpdir(), "claude-monitor-"));
	roots.push(root);
	const runsRoot = join(root, "runs");
	const cwd = join(root, "project");
	mkdirSync(runsRoot, { recursive: true });
	mkdirSync(cwd);
	const storage: RunStorage = { kind: "jsonl", rootDir: runsRoot, layout };
	return { root, runsRoot, cwd, storage };
}

async function createRequest(
	storage: RunStorage,
	cwd: string,
	name: string,
	sessionId: string,
	status: "complete" | "failed" | "running" = "complete",
	prompt = "line one\nline two",
) {
	const runId = name;
	const runDir = resolveRunPaths(runId, storage).runDir;
	void new JsonlLogStore(join(runDir, "log.jsonl")).writeRunMeta({
		runId,
		chartPath: join(cwd, "chart.ts"),
		workDir: cwd,
		chartId: "chart",
		createdAt: new Date().toISOString(),
		originSessionId: sessionId,
	});
	if (status === "running") {
		await withRunStorage(storage, () =>
			patchRunStatus(runId, { branchIds: ["main"], chartId: "chart", state: "running", heartbeatAt: Date.now() }),
		);
	} else {
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				branchIds: [],
				chartId: "chart",
				state: status,
				heartbeatAt: undefined,
				terminalNotification: {
					runId,
					branchId: "main",
					chartId: "chart",
					outcome: status,
					prompt,
					artifacts: [],
					...(status === "failed" ? { error: prompt } : {}),
				},
				terminalPresented: undefined,
			}),
		);
	}
	return runId;
}

describe("Claude terminal monitor", () => {
	it("routes by exact session and workDir, writes one physical line, and receipts once", async () => {
		const { storage, runsRoot, cwd, root } = world();
		const owned = await createRequest(
			storage,
			cwd,
			"owned",
			"session-a",
			"complete",
			`dangerous terminal payload ${"x".repeat(100_000)}`,
		);
		await createRequest(storage, cwd, "foreign-session", "session-b");
		await createRequest(storage, join(root, "other"), "foreign-workdir", "session-a");
		const lines: string[] = [];

		expect(
			await emitPendingClaudeTerminalNotifications({
				storage,
				runsRoot,
				cwd,
				sessionId: "session-a",
				writeLine: (line) => {
					lines.push(line);
				},
			}),
		).toBe(1);
		expect(lines).toHaveLength(1);
		expect(lines[0]).not.toContain("\n");
		const emitted = JSON.parse(lines[0]!);
		expect(emitted).toMatchObject({
			customType: "hyperchart-terminal",
			runId: "owned",
			content: expect.stringContaining("Open hyperchart_view"),
			details: { runId: "owned", outcome: "complete" },
		});
		expect(JSON.stringify(emitted)).not.toContain("dangerous terminal payload");
		expect(Buffer.byteLength(lines[0]!)).toBeLessThanOrEqual(64 * 1024);
		expect(hasTerminalPresented(await withRunStorage(storage, () => readRunStatus(owned)), "claude", "session-a")).toBe(
			true,
		);
		expect(
			await emitPendingClaudeTerminalNotifications({
				storage,
				runsRoot,
				cwd,
				sessionId: "session-a",
				writeLine: (line) => {
					lines.push(line);
				},
			}),
		).toBe(0);
	});

	it("bounds overflow through the actual Claude monitor serializer", async () => {
		const { storage, runsRoot, cwd } = world("sha256");
		await createRequest(storage, cwd, "x".repeat(100_000), "session-a", "complete", "prompt");
		const lines: string[] = [];
		expect(
			await emitPendingClaudeTerminalNotifications({
				storage,
				runsRoot,
				cwd,
				sessionId: "session-a",
				writeLine: (line) => {
					lines.push(line);
				},
			}),
		).toBe(1);
		expect(Buffer.byteLength(lines[0]!)).toBeLessThanOrEqual(64 * 1024);
		expect(JSON.parse(lines[0]!)).toMatchObject({
			customType: "hyperchart-boundary-error",
			details: { error: "model-envelope-too-large" },
		});
	});

	it("leaves a failed stdout write recoverable instead of confirming it", async () => {
		const { storage, runsRoot, cwd } = world();
		const runId = await createRequest(storage, cwd, "write-failed", "session-a");
		await expect(
			emitPendingClaudeTerminalNotifications({
				storage,
				runsRoot,
				cwd,
				sessionId: "session-a",
				writeLine: () => {
					throw new Error("stdout closed");
				},
			}),
		).rejects.toThrow("stdout closed");
		expect(hasTerminalPresented(await withRunStorage(storage, () => readRunStatus(runId)), "claude", "session-a")).toBe(
			false,
		);
	});

	it("waits for terminal status with a rendered terminalNotification payload", async () => {
		const { storage, runsRoot, cwd } = world();
		const runId = await createRequest(storage, cwd, "running", "session-a", "running");
		expect(await pendingOwnedClaudeTerminalRequests({ storage, runsRoot, cwd, sessionId: "session-a" })).toEqual([]);
		await withRunStorage(storage, () =>
			patchRunStatus(runId, {
				state: "complete",
				branchIds: [],
				terminalNotification: {
					runId,
					branchId: "main",
					chartId: "chart",
					outcome: "complete",
					prompt: "done",
					artifacts: [],
				},
			}),
		);
		expect(await pendingOwnedClaudeTerminalRequests({ storage, runsRoot, cwd, sessionId: "session-a" })).toHaveLength(
			1,
		);
	});

	it("the dead-run watcher recovers a dead runner into failed status with a terminal notification", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(100_000);
		const { storage, runsRoot, cwd } = world();
		const runId = await createRequest(storage, cwd, "dead-runner", "session-a", "running");
		await withRunStorage(storage, () => patchRunStatus(runId, { pid: 999_999_999, heartbeatAt: 1 }));
		const done = withRunStorage(storage, () => watchRun(runId));

		await withRunStorage(storage, () => vi.advanceTimersByTimeAsync(21_000));
		await expect(done).resolves.toMatchObject({ state: "failed", exitCode: 1 });
		const finalStatus = await withRunStorage(storage, () => readRunStatus(runId));
		expect(finalStatus).toMatchObject({ state: "failed", exitCode: 1 });
		expect(finalStatus?.terminalNotification?.outcome).toBe("failed");
	});

	it("keeps scanning for requests created after monitor startup", async () => {
		const { storage, runsRoot, cwd } = world();
		const child = spawn(process.execPath, ["packages/claude-hyperchart/bin/hyperchart-monitor.mjs"], {
			cwd: process.cwd(),
			env: {
				...process.env,
				HYPERCHART_RUNS_ROOT: runsRoot,
				HYPERCHART_MONITOR_INTERVAL_MS: "20",
				CLAUDE_PROJECT_DIR: cwd,
				CLAUDE_CODE_SESSION_ID: "session-a",
			},
			stdio: ["ignore", "pipe", "pipe"],
		});
		try {
			await new Promise((resolve) => setTimeout(resolve, 60));
			const runId = await createRequest(storage, cwd, "late", "session-a");
			const line = await new Promise<string>((resolve, reject) => {
				let buffer = "";
				const timeout = setTimeout(() => reject(new Error("monitor did not emit a notification")), 3_000);
				child.stdout.setEncoding("utf8");
				child.stdout.on("data", (chunk: string) => {
					buffer += chunk;
					const newline = buffer.indexOf("\n");
					if (newline === -1) {
						return;
					}
					clearTimeout(timeout);
					resolve(buffer.slice(0, newline));
				});
				child.once("exit", (code) => {
					clearTimeout(timeout);
					reject(new Error(`monitor exited early (${code})`));
				});
			});
			expect(JSON.parse(line)).toMatchObject({ details: { runId: "late", outcome: "complete" } });
			await vi.waitFor(async () =>
				expect(
					hasTerminalPresented(await withRunStorage(storage, () => readRunStatus(runId)), "claude", "session-a"),
				).toBe(true),
			);
		} finally {
			child.kill("SIGTERM");
		}
	});

	it("registers an always-on persistent plugin monitor", () => {
		const plugin = JSON.parse(readFileSync("packages/claude-hyperchart/.claude-plugin/plugin.json", "utf8"));
		expect(plugin.experimental.monitors).toEqual([
			expect.objectContaining({ name: "hyperchart-notifications", when: "always" }),
		]);
		const executable = readFileSync("packages/claude-hyperchart/bin/hyperchart-monitor.mjs", "utf8");
		expect(executable).toContain("emitPendingClaudeNotifications(options)");
		expect(executable).toContain("scan();");
		expect(executable).toContain("setInterval(() => void scan(), intervalMs)");
	});
});
