import { basename as fixtureRunId, dirname as fixtureRoot } from "node:path";
import { withRunStorage, type RunStorage } from "../../packages/hyperchart/src/runtime/generic/run_paths.js";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { actionUidDirName, actionUidKey, sanitizeSegment } from "../../packages/hyperchart/src/core/action_uid.js";
import { parseChartModuleSync } from "../../packages/hyperchart/src/core/inspect.js";
import { branchSessionSegment } from "../../packages/hyperchart/src/runtime/generic/executor_helpers.js";
import { JsonlLogStore } from "../../packages/hyperchart/src/runtime/generic/log_store.js";
import { saveRunMeta } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { patchRunStatus } from "../../packages/hyperchart/src/runtime/generic/run_status.js";
import { updateSessionProgress } from "../../packages/hyperchart/src/runtime/generic/session_progress.js";
import { hyperchartRunFromRunId } from "../../packages/hyperchart/src/inspect/run_inspect.js";
import {
	limitTranscriptMessages,
	readNeutralSessionTranscript,
	resolveContainedSessionFile,
} from "../../packages/hyperchart/src/inspect/session_transcript.js";

const roots: string[] = [];

afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function makeRunDir(): { runDir: string; chartPath: string } {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-seam-"));
	roots.push(root);
	const chartPath = join(root, "seam.chart.ts");
	writeFileSync(
		chartPath,
		`import { chart, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "seam", initial: "done", states: { done: final() } });
`,
	);
	const runDir = join(root, "run");
	mkdirSync(join(runDir, "sessions"), { recursive: true });
	void new JsonlLogStore(join(runDir, "log.jsonl")).writeRunMeta({
		chartPath,
		workDir: root,
		chartId: "seam",
		createdAt: new Date().toISOString(),
	});
	return { runDir, chartPath };
}

describe("run inspection transcript seam", () => {
	it("omits transcript payloads by default and loads them only when explicitly requested", async () => {
		const { runDir } = makeRunDir();
		const sessionsDir = join(runDir, "sessions");
		const actionUid = { chart: "seam", state: "done", action: "agent" };
		updateSessionProgress(
			sessionsDir,
			actionUid,
			{
				actionName: "worker",
				status: "running",
				sessionId: "opaque-session-id",
			},
			"seam:done:agent:1:7",
			"main",
		);
		const readTranscript = vi.fn(async () => [{ id: "m1", role: "assistant" as const, text: "injected" }]);

		const compact = await withRunStorage(fixtureStorage(runDir), () => hyperchartRunFromRunId(fixtureRunId(runDir)));
		const compactState = compact.states.find((candidate) => candidate.id === "done");
		expect(compactState?.session).toMatchObject({ actionKey: "seam:done:agent", status: "running" });
		expect(compactState?.session?.messages).toBeUndefined();
		expect(compactState?.visitHistory).toBeUndefined();
		expect(compact.recordTree).toBeUndefined();
		expect(compact.historySnapshot).toEqual({ branchId: "main", headSeqId: null });
		expect(readTranscript).not.toHaveBeenCalled();

		const full = await withRunStorage(fixtureStorage(runDir), () =>
			hyperchartRunFromRunId(fixtureRunId(runDir), { readTranscript, includeTranscripts: true }),
		);
		const fullState = full.states.find((candidate) => candidate.id === "done");
		expect(fullState?.session?.messages).toEqual([{ id: "m1", role: "assistant", text: "injected" }]);
		expect(readTranscript).toHaveBeenCalled();
	});

	it("resolves provider-backed transcripts by durable invocation without filesystem access", async () => {
		const { runDir } = makeRunDir();
		const sessionsDir = join(runDir, "sessions");
		const actionUid = { chart: "seam", state: "done", action: "agent" };
		updateSessionProgress(
			sessionsDir,
			actionUid,
			{
				actionName: "worker",
				status: "running",
				sessionId: "opaque-pg-id",
				sessionAttempt: 2,
			},
			"seam:done:agent:1:7",
			"main",
		);
		const readTranscript = vi.fn(async () => [{ id: "pg", role: "assistant" as const, text: "from postgres" }]);

		const run = await withRunStorage(fixtureStorage(runDir), () =>
			hyperchartRunFromRunId(fixtureRunId(runDir), {
				includeTranscripts: true,
				readTranscript,
			}),
		);
		expect(run.states.find((state) => state.id === "done")?.session?.messages).toEqual([
			{ id: "pg", role: "assistant", text: "from postgres" },
		]);
		expect(readTranscript).toHaveBeenCalledWith({ sessionId: "opaque-pg-id" });
	});

	it("reads the neutral JSONL format by default and ignores unknown formats", async () => {
		const { runDir } = makeRunDir();
		const sessionsDir = join(runDir, "sessions");
		const neutralFile = join(sessionsDir, "neutral.jsonl");
		writeFileSync(
			neutralFile,
			[
				JSON.stringify({ hyperchartTranscript: 1, sessionId: "s1", createdAt: 1 }),
				JSON.stringify({ id: "u1", role: "user", text: "hi" }),
				JSON.stringify({
					id: "t1",
					role: "tool",
					toolName: "read",
					toolCallId: "c1",
					toolInput: "{}",
					toolStatus: "running",
				}),
				JSON.stringify({
					id: "t2",
					role: "tool",
					toolName: "read",
					toolCallId: "c1",
					toolOutput: "done",
					toolStatus: "completed",
				}),
			].join("\n"),
		);
		const foreignFile = join(sessionsDir, "foreign.jsonl");
		writeFileSync(foreignFile, `${JSON.stringify({ type: "message", id: "x" })}\n`);

		expect(readNeutralSessionTranscript(sessionsDir, neutralFile)).toEqual([
			{ id: "u1", role: "user", text: "hi" },
			{
				id: "t1",
				role: "tool",
				toolName: "read",
				toolCallId: "c1",
				toolInput: "{}",
				toolStatus: "completed",
				toolOutput: "done",
			},
		]);
		expect(readNeutralSessionTranscript(sessionsDir, foreignFile)).toBeUndefined();
	});

	it("can read a full neutral transcript for visit segmentation while keeping the compact default", () => {
		const { runDir } = makeRunDir();
		const sessionsDir = join(runDir, "sessions");
		const file = join(sessionsDir, "long-neutral.jsonl");
		writeFileSync(
			file,
			[
				JSON.stringify({ hyperchartTranscript: 1, sessionId: "long", createdAt: 1 }),
				...Array.from({ length: 130 }, (_, index) =>
					JSON.stringify({ id: `m${index}`, role: "assistant", text: `message ${index}`, timestamp: index }),
				),
			].join("\n"),
		);

		expect(readNeutralSessionTranscript(sessionsDir, file)).toHaveLength(120);
		expect(readNeutralSessionTranscript(sessionsDir, file)?.[0]?.id).toBe("m10");
		expect(readNeutralSessionTranscript(sessionsDir, file, { limit: false })).toHaveLength(130);
	});

	it("reconstructs every visit session from branch-scoped invocation directories", async () => {
		const root = mkdtempSync(join(tmpdir(), "hyperchart-visit-sessions-"));
		roots.push(root);
		const chartPath = join(root, "visits.chart.ts");
		writeFileSync(
			chartPath,
			`import { agent, chart, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "visits", initial: "work", states: {
  work: { kind: "state", action: agent("worker", { task: "work" }), transitions: { AGAIN: "work", DONE: "done" } },
  done: final(),
} });
`,
		);
		const runDir = join(root, "run");
		const sessionsDir = join(runDir, "sessions");
		mkdirSync(sessionsDir, { recursive: true });
		await withRunStorage(fixtureStorage(runDir), () =>
			saveRunMeta(fixtureRunId(runDir), {
				chartPath,
				workDir: root,
				chartId: "visits",
				createdAt: new Date().toISOString(),
			}),
		);
		const actionUid = { chart: "visits", state: "work", action: "agent" };
		const definition = {
			kind: "agent",
			uid: actionUid,
			name: "worker",
			onFail: { nudge: 2, restart: 1 },
			task: "work",
		};
		const records = [
			{ type: "args", args: {}, parentId: null, seqId: 2, branchId: "main", timestamp: 1000 },
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid,
				definition,
				parentId: 2,
				seqId: 3,
				branchId: "main",
				timestamp: 2000,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid,
				event: { type: "AGAIN" },
				parentId: 3,
				seqId: 4,
				branchId: "main",
				timestamp: 3000,
			},
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid,
				definition,
				parentId: 4,
				seqId: 5,
				branchId: "main",
				timestamp: 4000,
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid,
				event: { type: "AGAIN" },
				parentId: 5,
				seqId: 6,
				branchId: "main",
				timestamp: 5000,
			},
			{
				type: "state_action",
				kind: "invoke",
				sessionId: "session-id",
				actionUid,
				definition,
				parentId: 6,
				seqId: 7,
				branchId: "main",
				timestamp: 6000,
			},
		];
		writeFileSync(
			join(runDir, "log.jsonl"),
			[{ kind: "branch", op: "create", seqId: 1, branchId: "main", headSeqId: null, committedAt: 900 }, ...records]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
		const actionDir = join(sessionsDir, branchSessionSegment("main"), actionUidDirName(actionUid));
		const firstFile = join(actionDir, sanitizeSegment(`${actionUidKey(actionUid)}:1`), "first.jsonl");
		// Visits 2 and 3 resume the first session, so their own invocation directories have no transcript.
		const thirdVisitDir = join(actionDir, sanitizeSegment(`${actionUidKey(actionUid)}:3`));
		mkdirSync(join(firstFile, ".."), { recursive: true });
		mkdirSync(thirdVisitDir, { recursive: true });
		writeFileSync(firstFile, "{}\n");
		updateSessionProgress(
			sessionsDir,
			actionUid,
			{
				actionName: "worker",
				status: "running",
				// A stale row must not suppress recovery from the real visit directory, even when it claims newer activity.
				sessionId: "session-id",
				sessionFile: join(sessionsDir, "missing.jsonl"),
				lastActivityAt: Number.MAX_SAFE_INTEGER,
			},
			"visits:work:agent:3:6",
		);

		const run = await withRunStorage(fixtureStorage(runDir), () =>
			hyperchartRunFromRunId(fixtureRunId(runDir), {
				includeTranscripts: true,
				readTranscript: async () => [
					{ id: "first", role: "assistant", text: "first visit", timestamp: 2500 },
					{ id: "boundary", role: "assistant", text: "second visit boundary", timestamp: 4000 },
					{ id: "resumed", role: "assistant", text: "resumed visit", timestamp: 4500 },
					{ id: "third", role: "assistant", text: "third visit", timestamp: 6500 },
				],
			}),
		);
		const state = run.states.find((state) => state.id === "work");
		const visits = state?.visitHistory;
		expect(visits?.[0]?.session?.messages).toEqual([
			{ id: "first", role: "assistant", text: "first visit", timestamp: 2500 },
		]);
		expect(visits?.[1]?.session?.messages).toEqual([
			{ id: "boundary", role: "assistant", text: "second visit boundary", timestamp: 4000 },
			{ id: "resumed", role: "assistant", text: "resumed visit", timestamp: 4500 },
		]);
		expect(visits?.[2]?.session?.messages).toEqual([
			{ id: "third", role: "assistant", text: "third visit", timestamp: 6500 },
		]);
		expect(state?.session?.messages).toEqual([
			{ id: "third", role: "assistant", text: "third visit", timestamp: 6500 },
		]);
	});

	it("uses the run's persisted role and toolset mappings for resolved agent configuration", async () => {
		const root = mkdtempSync(join(tmpdir(), "hyperchart-run-config-"));
		roots.push(root);
		const chartPath = join(root, "configured.chart.ts");
		writeFileSync(
			chartPath,
			`import { agent, chart, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "configured", initial: "work", states: {
  work: { kind: "state", action: agent("worker", { task: "work" }), transitions: { DONE: "done" } },
  done: final(),
} });
`,
		);
		const runDir = join(root, "run");
		mkdirSync(join(runDir, "sessions"), { recursive: true });
		await withRunStorage(fixtureStorage(runDir), () =>
			saveRunMeta(fixtureRunId(runDir), {
				chartPath,
				workDir: root,
				chartId: "configured",
				createdAt: new Date().toISOString(),
			}),
		);
		await withRunStorage(fixtureStorage(runDir), () =>
			patchRunStatus(fixtureRunId(runDir), {
				chartId: "configured",
				state: "running",
				branchIds: ["main"],
				agentDefaults: {
					defaultModel: "openai/default",
					modelRoles: { worker: "deepseek/worker" },
					toolsets: { researching: ["read", "browser"] },
				},
			}),
		);
		const actionUid = { chart: "configured", state: "work", action: "agent" };
		updateSessionProgress(
			join(runDir, "sessions"),
			actionUid,
			{
				actionName: "worker",
				status: "running",
				role: "worker",
				model: "deepseek/worker",
				toolset: "researching",
				tools: ["read", "browser", "finish"],
			},
			"configured:work:agent:1:2",
		);

		const run = await withRunStorage(fixtureStorage(runDir), () =>
			hyperchartRunFromRunId(fixtureRunId(runDir), {
				agentDefaults: () => ({
					role: "worker",
					model: "anthropic/fallback",
					resolvedModel: "stale/current-setting",
					toolset: "researching",
					tools: ["bash"],
					resolvedTools: ["stale-tool", "finish"],
				}),
			}),
		);
		const state = run.states.find((candidate) => candidate.id === "work");

		expect(state).toMatchObject({
			role: "worker",
			model: "anthropic/fallback",
			resolvedModel: "deepseek/worker",
			toolset: "researching",
			tools: ["bash"],
			resolvedTools: ["read", "browser", "finish"],
			session: {
				role: "worker",
				model: "deepseek/worker",
				toolset: "researching",
				tools: ["read", "browser", "finish"],
			},
		});
	});

	it("handles explicit transcript limits without treating zero as unlimited", () => {
		const messages = [
			{ id: "1", role: "user" as const, text: "first" },
			{ id: "2", role: "assistant" as const, text: "second" },
		];
		expect(limitTranscriptMessages(messages, { limit: 0 })).toEqual([]);
		expect(limitTranscriptMessages(messages, { limit: 1 })).toEqual([messages[1]]);
		expect(() => limitTranscriptMessages(messages, { limit: Number.POSITIVE_INFINITY })).toThrow(RangeError);
		expect(() => limitTranscriptMessages(messages, { limit: -1 })).toThrow(RangeError);
	});

	it("rejects session files outside the sessions directory", () => {
		const { runDir } = makeRunDir();
		const sessionsDir = join(runDir, "sessions");
		const outside = join(runDir, "outside.jsonl");
		writeFileSync(outside, "{}\n");
		expect(resolveContainedSessionFile(sessionsDir, outside)).toBeUndefined();
		const escapeLink = join(sessionsDir, "escape.jsonl");
		symlinkSync(outside, escapeLink);
		expect(resolveContainedSessionFile(sessionsDir, escapeLink)).toBeUndefined();
	});

	it("resolves dynamic agent names via replay when backfilling transcript-only sessions", async () => {
		const root = mkdtempSync(join(tmpdir(), "hyperchart-dynamic-transcript-"));
		roots.push(root);
		const chartPath = join(root, "dynamic.chart.ts");
		writeFileSync(
			chartPath,
			`import { agent, arg, chart, final } from "@surprisal/hyperchart";
export default chart({
	kind: "chart",
	id: "dynamic-transcript",
	initial: "work",
	states: {
		work: { kind: "state", action: agent(arg("agentName")), transitions: { DONE: "done" } },
		done: final(),
	},
});
`,
		);
		const runDir = join(root, "run");
		mkdirSync(join(runDir, "sessions"), { recursive: true });
		const store = new JsonlLogStore(join(runDir, "log.jsonl"));
		await store.writeRunMeta({
			chartPath,
			workDir: root,
			chartId: "dynamic-transcript",
			createdAt: new Date().toISOString(),
		});
		await store.initializeRootBranch();
		const parsed = parseChartModuleSync(chartPath);
		if (!parsed.ok) {
			throw new Error(JSON.stringify(parsed.diagnostics));
		}
		const workDef = (parsed.ast.states.work as Extract<(typeof parsed.ast.states)[string], { kind: "state" }>).action;
		await store.appendDrafts([
			{ type: "args", args: { agentName: "delegate" } },
			{
				type: "state_action",
				kind: "invoke",
				actionUid: { chart: "dynamic-transcript", state: "work", action: "agent" },
				definition: workDef,
				sessionId: "dynamic-session-1",
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: { chart: "dynamic-transcript", state: "work", action: "agent" },
				event: { type: "DONE" },
			},
		]);

		const run = await withRunStorage(fixtureStorage(runDir), () =>
			hyperchartRunFromRunId(fixtureRunId(runDir), {
				includeTranscripts: true,
				readTranscript: async ({ sessionId }) =>
					sessionId === "dynamic-session-1"
						? [{ id: "m1", role: "assistant", text: "finished", timestamp: Date.now() }]
						: undefined,
			}),
		);
		const work = run.states.find((candidate) => candidate.id === "work");
		expect(work?.agent).toBe("delegate");
		expect(work?.session?.agent).toBe("delegate");
		expect(work?.session?.agent).not.toBe("<dynamic>");
	});
});

/** Explicit storage configuration for this suite's generated literal-layout fixtures. */
function fixtureStorage(runDirectory: string): RunStorage {
	return { kind: "jsonl", rootDir: fixtureRoot(runDirectory), layout: "run-id" };
}
