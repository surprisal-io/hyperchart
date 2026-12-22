import {
	withRunStorage,
	resolveRunPaths,
	type RunStorage,
} from "../packages/hyperchart/src/runtime/generic/run_paths.js";
import { collectHistoryRecords } from "./helpers/history.js";
import { commitUserInteractionResponse } from "./helpers/user_interaction_commit.js";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it, vi } from "vitest";
import { start } from "./helpers/execution.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/index.js";
import {
	actor,
	actorMap,
	agent,
	arg,
	broadcast,
	chart,
	final,
	map,
	message,
	protocol,
	receive,
	reply,
	user,
} from "../packages/hyperchart/src/core/dsl.js";
import { z } from "../packages/hyperchart/src/index.js";
import type { ChartAst, ChartCst, DurableLogRecord, Effect } from "../packages/hyperchart/src/index.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { ArtifactStore } from "../packages/hyperchart/src/runtime/generic/artifact_store.js";
import { JsonlLogStore } from "../packages/hyperchart/src/runtime/generic/log_store.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import {
	loadBranchProjection,
	projectionContractForAst,
} from "../packages/hyperchart/src/execution/projection_restore.js";
import { BranchExecution } from "../packages/hyperchart/src/execution/branch_execution.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hyperchart-runtime-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function make(config: ChartCst): ChartAst {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(JSON.stringify(result.diagnostics));
	}
	return result.ast;
}

function linearChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "runtime-linear",
			initial: "work",
			states: {
				work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
				done: final(),
			},
		}),
	);
}

function userChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "runtime-user",
			initial: "ask",
			states: {
				ask: {
					kind: "state",
					action: user({ prompt: "Approve?", options: ["APPROVED"] }),
					transitions: { APPROVED: "done" },
				},
				done: final(),
			},
		}),
	);
}

function timedChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "runtime-timed",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: agent("worker"),
					after: { delayMs: 1, target: "timeout" },
					transitions: { DONE: "done" },
				},
				done: final(),
				timeout: final(),
			},
		}),
	);
}

function fanoutChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "runtime-map",
			initial: "fanout",
			states: {
				fanout: map({
					over: arg("items"),
					initial: "work",
					onDone: "done",
					states: {
						work: { kind: "state", action: agent("worker"), transitions: { OK: "done" } },
						done: final(),
					},
				}),
				done: final(),
			},
		}),
	);
}

function invokeRecords(log: readonly DurableLogRecord[]) {
	return log.filter((record) => record.type === "state_action" && record.kind === "invoke");
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 1000): Promise<void> {
	const started = Date.now();
	while (!(await predicate())) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function withTimeout<T>(promise: Promise<T>): Promise<T> {
	let timer: NodeJS.Timeout | undefined;
	try {
		return await Promise.race([
			promise,
			new Promise<T>((_, reject) => {
				timer = setTimeout(() => reject(new Error("timed out waiting for runtime")), 1000);
			}),
		]);
	} finally {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
	}
}

describe("ChartRuntime", () => {
	it("never checkpoints a warning-bearing ancestry at cadence or clean shutdown", async () => {
		const ast = linearChart();
		const store = new MemoryLogStore();
		const action = ast.states.work;
		if (action?.kind !== "state" || action.action.kind !== "agent") {
			throw new Error("expected work agent");
		}
		await store.appendDrafts([
			{ type: "args", args: {} },
			{
				type: "state_action",
				kind: "invoke",
				actionUid: action.action.uid,
				definition: { ...action.action, name: "old-worker" },
				sessionId: "dirty",
			},
			{ type: "state_action", kind: "complete", actionUid: action.action.uid, event: { type: "DONE" } },
		]);
		const contract = projectionContractForAst(ast);
		const dirty = await loadBranchProjection({ ast, branchId: "main", store, contract, saveCheckpoint: "never" });
		expect(dirty.checkpointable).toBe(false);
		expect(dirty.replay.stale.length).toBeGreaterThan(0);
		const semantic = await BranchExecution.restore({ ast, branchId: "main", store, saveCheckpoint: "never" });
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: new FakeAgentExecutor(),
			workDir: process.cwd(),
			chartDir: process.cwd(),
			prepareStampedCommit: semantic.prepareStampedCommit,
		});
		await runtime.runEffects([
			{
				kind: "durable_records",
				id: "dirty-cadence",
				records: Array.from({ length: 512 }, (_, index) => ({ type: "args", args: { index } })),
			},
		]);
		await runtime.dispose();
		await semantic.storeExactCheckpoint();
		const snapshot = await store.captureSnapshot("main");
		expect(await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, ...contract })).toBeUndefined();
		const restarted = await loadBranchProjection({ ast, branchId: "main", store, contract, saveCheckpoint: "never" });
		expect(restarted.checkpointable).toBe(false);
		expect(restarted.replay.stale.length).toBeGreaterThan(0);
	});

	it("checkpoints at 512 records and saves a non-empty tail on clean shutdown", async () => {
		for (const count of [511, 512, 513]) {
			const ast = linearChart();
			const store = new MemoryLogStore();
			const semantic = await BranchExecution.restore({ ast, branchId: "main", store });
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: store,
				agentExecutor: new FakeAgentExecutor(),
				workDir: process.cwd(),
				chartDir: process.cwd(),
				prepareStampedCommit: semantic.prepareStampedCommit,
			});
			await runtime.runEffects([
				{
					kind: "durable_records",
					id: `batch-${count}`,
					records: Array.from({ length: count }, (_, index) => ({ type: "args", args: { index } })),
				},
			]);
			const snapshot = await store.captureSnapshot("main");
			const contract = projectionContractForAst(ast);
			const exact = await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, ...contract });
			if (count === 512) {
				expect(exact?.headSeqId).toBe(snapshot.headSeqId);
			} else {
				expect(exact).toBeUndefined();
			}
			if (count === 513) {
				const nearest = await store.findNearestCheckpoint({ targetHeadSeqId: snapshot.headSeqId, ...contract });
				if (snapshot.headSeqId === null) {
					throw new Error("Expected a non-empty snapshot");
				}
				expect(nearest?.headSeqId).toBe(snapshot.headSeqId - 1);
			}
			await runtime.dispose();
			await semantic.storeExactCheckpoint();
			const shutdown = await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, ...contract });
			expect(shutdown?.headSeqId).toBe(snapshot.headSeqId);
		}
	});

	it("normalizes a 688-record restart tail before the next cadence boundary", async () => {
		const ast = linearChart();
		const store = new MemoryLogStore();
		await store.appendDrafts(Array.from({ length: 688 }, (_, index) => ({ type: "args", args: { index } })));
		const semantic = await BranchExecution.restore({ ast, branchId: "main", store, saveCheckpoint: "never" });
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: new FakeAgentExecutor(),
			workDir: process.cwd(),
			chartDir: process.cwd(),
			prepareStampedCommit: semantic.prepareStampedCommit,
		});
		await runtime.runEffects([
			{
				kind: "durable_records",
				id: "tail",
				records: Array.from({ length: 336 }, (_, index) => ({ type: "args", args: { tail: index } })),
			},
		]);
		const snapshot = await store.captureSnapshot("main");
		const contract = projectionContractForAst(ast);
		expect(
			(await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, selectorKey: contract.selectorKey }))
				?.headSeqId,
		).toBe(snapshot.headSeqId);
		await runtime.dispose();
	});

	it("taints only committed live warning facts and never checkpoints them", async () => {
		const ast = linearChart();
		const store = new MemoryLogStore();
		const action = ast.states.work;
		if (action?.kind !== "state" || action.action.kind !== "agent") {
			throw new Error("expected work agent");
		}
		const semantic = await BranchExecution.restore({ ast, branchId: "main", store, saveCheckpoint: "never" });
		const stagedRecord = {
			type: "state_action",
			kind: "invoke",
			actionUid: action.action.uid,
			definition: { ...action.action, name: "old-worker" },
			sessionId: "staged",
			seqId: 2,
			parentId: null,
			branchId: "main",
			timestamp: 1,
		} as const;
		semantic.prepareStampedCommit([stagedRecord]);
		expect(semantic.checkpointable()).toBe(true);
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: new FakeAgentExecutor(),
			workDir: process.cwd(),
			chartDir: process.cwd(),
			prepareStampedCommit: semantic.prepareStampedCommit,
		});
		await runtime.runEffects([
			{
				kind: "durable_records",
				id: "dirty-live",
				records: [
					{ type: "args", args: {} },
					{
						type: "state_action",
						kind: "invoke",
						actionUid: action.action.uid,
						definition: { ...action.action, name: "old-worker" },
						sessionId: "dirty",
					},
					{ type: "state_action", kind: "complete", actionUid: action.action.uid, event: { type: "DONE" } },
					...Array.from({ length: 509 }, (_, index) => ({ type: "args" as const, args: { index } })),
				],
			},
		]);
		expect(semantic.checkpointable()).toBe(false);
		await runtime.dispose();
		await semantic.storeExactCheckpoint();
		const snapshot = await store.captureSnapshot("main");
		const contract = projectionContractForAst(ast);
		expect(
			await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, selectorKey: contract.selectorKey }),
		).toBeUndefined();
	});

	it("waits for an in-flight append before writing the clean-shutdown checkpoint", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		class DelayedStore extends MemoryLogStore {
			override async appendDrafts(...args: Parameters<MemoryLogStore["appendDrafts"]>) {
				entered();
				await gate;
				return super.appendDrafts(...args);
			}
		}
		const ast = linearChart();
		const store = new DelayedStore();
		const semantic = await BranchExecution.restore({ ast, branchId: "main", store });
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: new FakeAgentExecutor(),
			workDir: process.cwd(),
			chartDir: process.cwd(),
			prepareStampedCommit: semantic.prepareStampedCommit,
		});
		const effects = runtime.runEffects([
			{ kind: "durable_records", id: "in-flight", records: [{ type: "args", args: { value: 1 } }] },
		]);
		await started;
		let disposed = false;
		const disposal = runtime.dispose().then(() => {
			disposed = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(disposed).toBe(false);
		release();
		await effects;
		await disposal;
		await semantic.storeExactCheckpoint();
		const snapshot = await store.captureSnapshot("main");
		const contract = projectionContractForAst(ast);
		expect((await store.loadExactCheckpoint({ targetHeadSeqId: snapshot.headSeqId, ...contract }))?.headSeqId).toBe(
			snapshot.headSeqId,
		);
	});

	it("appends and acknowledges durable effects in supplied order", async () => {
		const store = new MemoryLogStore();
		const runtime = new ChartRuntime({
			ast: linearChart(),
			branchId: "main",
			logStore: store,
			agentExecutor: new FakeAgentExecutor(),
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		const effects: Effect[] = [
			{ kind: "durable_records", id: "first", records: [{ type: "args", args: {} }] },
			{ kind: "durable_records", id: "second", records: [{ type: "failure_intent", origin: "work", error: "test" }] },
		];

		runtime.runEffects(effects);
		const events = runtime.eventsQueue()[Symbol.asyncIterator]();
		expect(await events.next()).toMatchObject({ value: { kind: "durable_records_added", effectId: "first" } });
		expect(await events.next()).toMatchObject({ value: { kind: "durable_records_added", effectId: "second" } });
		expect((await collectHistoryRecords(store, store.branchId)).map((record) => record.seqId)).toEqual([2, 3]);
		await runtime.dispose();
	});

	it("quiesces delayed snapshot-read resolution without starting an executor after disposal", async () => {
		const root = await makeTempDir();
		const runId = "run";
		const storage: RunStorage = { kind: "jsonl", rootDir: root, layout: "sha256" };
		const runDir = resolveRunPaths(runId, storage).runDir;
		await mkdir(runDir);
		const source = join(root, "pinned-source.txt");
		await writeFile(source, "pinned");
		const ast = linearChart();
		const state = ast.states.work;
		if (state?.kind !== "state" || state.action.kind !== "agent") {
			throw new Error("expected agent state");
		}
		const pin = { hash: "a".repeat(64), size: 6 };
		const store = new MemoryLogStore();
		let releaseRead!: () => void;
		const readGate = new Promise<void>((resolve) => {
			releaseRead = resolve;
		});
		let readEntered!: () => void;
		const entered = new Promise<void>((resolve) => {
			readEntered = resolve;
		});
		vi.spyOn(ArtifactStore.prototype, "get").mockImplementation(async () => {
			readEntered();
			await readGate;
			return source;
		});
		const executor = new FakeAgentExecutor();
		const runtime = withRunStorage(
			storage,
			() =>
				new ChartRuntime({
					ast,
					branchId: "main",
					logStore: store,
					agentExecutor: executor,
					workDir: root,
					chartDir: root,
					runId,
				}),
		);
		runtime.runEffects([
			{
				kind: "agent",
				id: "delayed-read",
				actionUid: state.action.uid,
				action: state.action,
				sessionId: "delayed-read",
				reads: [{ path: "input.txt", snapshot: pin }],
				events: ["DONE"],
			},
		]);
		await entered;

		let disposed = false;
		const disposal = runtime.dispose().then(() => {
			disposed = true;
		});
		await new Promise<void>((resolve) => setImmediate(resolve));
		expect(disposed).toBe(false);
		expect(executor.starts).toHaveLength(0);
		releaseRead();
		await disposal;
		runtime.runEffects([
			{
				kind: "agent",
				id: "after-disposal",
				actionUid: state.action.uid,
				action: state.action,
				sessionId: "after-disposal",
				events: ["DONE"],
			},
		]);

		expect(executor.starts).toHaveLength(0);
		expect(await runtime.eventsQueue()[Symbol.asyncIterator]().next()).toEqual({ done: true, value: undefined });
	});

	it("classifies transient failures from any agent executor before the durable recovery decision", async () => {
		const ast = linearChart();
		const state = ast.states.work;
		if (state?.kind !== "state" || state.action.kind !== "agent") {
			throw new Error("expected work agent");
		}
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: {
				start: (_effect, emit) =>
					emit({
						kind: "failed",
						failure: { kind: "runtime", retryable: false, message: "HTTP 429: Too many requests" },
					}),
				cancel: async () => undefined,
				dispose: async () => undefined,
			},
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		await runtime.runEffects([
			{
				kind: "agent",
				id: "first",
				actionUid: state.action.uid,
				action: state.action,
				sessionId: "session",
				events: ["DONE"],
			},
		]);
		const event = await withTimeout(runtime.eventsQueue()[Symbol.asyncIterator]().next());
		expect(event.value).toMatchObject({
			kind: "agent",
			outcome: { kind: "failed", failure: { kind: "runtime", retryable: true } },
		});
		await runtime.dispose();
	});

	it("delays transient provider retries and cancels pending retries on chart cancellation", async () => {
		vi.useFakeTimers();
		const ast = linearChart();
		const state = ast.states.work;
		if (state?.kind !== "state" || state.action.kind !== "agent") {
			throw new Error("expected work agent");
		}
		const executor = new FakeAgentExecutor();
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: executor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		const retry = {
			kind: "agent" as const,
			id: "retry-1",
			actionUid: state.action.uid,
			action: state.action,
			sessionId: "session",
			events: ["DONE"],
			recovery: {
				mode: "nudge" as const,
				scope: "general" as const,
				nudgeAttempt: 1,
				restartAttempt: 0,
				failure: { kind: "provider" as const, message: "HTTP 429" },
			},
		};
		try {
			await runtime.runEffects([retry]);
			await vi.advanceTimersByTimeAsync(29_999);
			expect(executor.starts).toHaveLength(0);
			await vi.advanceTimersByTimeAsync(30_001);
			expect(executor.starts).toHaveLength(1);

			await runtime.runEffects([{ ...retry, id: "retry-2" }]);
			await runtime.runEffects([{ kind: "cancel", id: "cancel-retry-2", actionUid: retry.actionUid }]);
			await vi.advanceTimersByTimeAsync(60_000);
			expect(executor.starts).toHaveLength(1);
			await runtime.dispose();
		} finally {
			vi.useRealTimers();
		}
	});

	it("drains a delayed provider retry without waiting for backoff", async () => {
		const ast = linearChart();
		const state = ast.states.work;
		if (state?.kind !== "state" || state.action.kind !== "agent") {
			throw new Error("expected work agent");
		}
		const executor = new FakeAgentExecutor();
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: executor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		await runtime.runEffects([
			{
				kind: "agent",
				id: "delayed",
				actionUid: state.action.uid,
				action: state.action,
				sessionId: "session",
				events: ["DONE"],
				recovery: {
					mode: "nudge",
					scope: "general",
					nudgeAttempt: 1,
					restartAttempt: 0,
					failure: { kind: "provider", message: 'HTTP 429: {"Retry-After":"120"}' },
				},
			},
		]);
		await withTimeout(runtime.dispose());
		expect(executor.starts).toHaveLength(0);
	});

	it("runs every component cleanup and surfaces failures from idempotent disposal", async () => {
		const calls: string[] = [];
		const agentExecutor = {
			start: () => undefined,
			reject: () => undefined,
			cancel: async () => undefined,
			dispose: async () => {
				calls.push("agent");
				throw new Error("agent cleanup failed");
			},
		};
		const runtime = new ChartRuntime({
			ast: linearChart(),
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});

		const first = runtime.dispose();
		const second = runtime.dispose();
		expect(second).toBe(first);
		await expect(first).rejects.toThrow(/agent cleanup failed/);
		expect(calls).toEqual(["agent"]);
	});

	it("runs a linear agent chart through the real execution loop", async () => {
		const executor = new FakeAgentExecutor({ work: [{ type: "DONE", output: { ok: true } }] });
		const store = new MemoryLogStore();
		const runtime = new ChartRuntime({
			ast: linearChart(),
			branchId: "main",
			logStore: store,
			agentExecutor: executor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});

		const state = await withTimeout(start(runtime));

		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(state.projection.results.work).toEqual({ ok: true });
		expect(executor.starts).toHaveLength(1);
		expect(invokeRecords(await collectHistoryRecords(store, store.branchId))).toHaveLength(1);
	});

	it("runs map fan-out instances", async () => {
		const executor = new FakeAgentExecutor({
			"fanout#0.work": [{ type: "OK" }],
			"fanout#1.work": [{ type: "OK" }],
		});
		const runtime = new ChartRuntime({
			ast: fanoutChart(),
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: executor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});

		const state = await withTimeout(start(runtime, { items: ["a", "b"] }));

		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(executor.starts.map((effect) => effect.actionUid.state).sort()).toEqual(["fanout#0.work", "fanout#1.work"]);
	});

	it("preserves a journal gate on dispose and consumes its resolved fact after restart", async () => {
		const ast = userChart();
		const root = await makeTempDir();
		const logStore = new JsonlLogStore(join(root, "log.jsonl"));
		await logStore.initializeRootBranch();
		const firstRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore,
			agentExecutor: new FakeAgentExecutor(),
			workDir: root,
			chartDir: root,
		});
		const firstRun = start(firstRuntime).catch(() => undefined);
		await waitUntil(async () =>
			(await collectHistoryRecords(logStore, "main")).some(
				(record) => record.type === "user_interaction" && record.kind === "opened",
			),
		);
		const opened = (await collectHistoryRecords(logStore, "main")).find(
			(record) => record.type === "user_interaction" && record.kind === "opened",
		);
		if (opened?.type !== "user_interaction" || opened.kind !== "opened") {
			throw new Error("expected opened gate");
		}
		await firstRuntime.dispose();
		await firstRun;
		await commitUserInteractionResponse(logStore, ast, opened.seqId, { type: "APPROVED" });
		const secondRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore,
			agentExecutor: new FakeAgentExecutor(),
			workDir: root,
			chartDir: root,
		});
		const state = await withTimeout(start(secondRuntime));
		await secondRuntime.dispose();
		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(invokeRecords(await collectHistoryRecords(logStore, logStore.branchId))).toHaveLength(1);
		expect(
			(await collectHistoryRecords(logStore, logStore.branchId)).filter(
				(record) => record.type === "user_interaction" && record.kind === "resolved",
			),
		).toHaveLength(1);
		expect(
			(await collectHistoryRecords(logStore, logStore.branchId)).filter(
				(record) => record.type === "state_action" && record.kind === "complete",
			),
		).toHaveLength(0);
	});

	it("applies a control-API response committed by its own writer exactly once", async () => {
		const ast = userChart();
		const root = await makeTempDir();
		const runtimeStore = new JsonlLogStore(join(root, "log.jsonl"));
		await runtimeStore.initializeRootBranch();
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: runtimeStore,
			agentExecutor: new FakeAgentExecutor(),
			workDir: root,
			chartDir: root,
		});
		const running = start(runtime);
		await waitUntil(async () =>
			(await collectHistoryRecords(runtimeStore, "main")).some(
				(record) => record.type === "user_interaction" && record.kind === "opened",
			),
		);
		const opened = (await collectHistoryRecords(runtimeStore, "main")).find(
			(record) => record.type === "user_interaction" && record.kind === "opened",
		);
		if (opened?.type !== "user_interaction" || opened.kind !== "opened") {
			throw new Error("expected opened gate");
		}
		const committed = await commitUserInteractionResponse(runtimeStore, ast, opened.seqId, { type: "APPROVED" });
		runtime.acknowledgeCommittedRecords([committed.record], `test-control:${committed.record.seqId}`);
		runtime.acknowledgeCommittedRecords([committed.record], `test-control-retry:${committed.record.seqId}`);
		const state = await withTimeout(running);
		await runtime.dispose();
		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(
			(await collectHistoryRecords(runtimeStore, runtimeStore.branchId)).filter(
				(record) => record.type === "user_interaction" && record.kind === "resolved",
			),
		).toHaveLength(1);
	});

	it("fires timers and cancels the timed-out action", async () => {
		const executor = new FakeAgentExecutor({ work: [undefined] });
		const runtime = new ChartRuntime({
			ast: timedChart(),
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: executor,
			workDir: process.cwd(),
			chartDir: process.cwd(),
			now: () => Number.POSITIVE_INFINITY,
		});

		const state = await withTimeout(start(runtime));

		expect(state.projection.activeLeaves).toEqual(["timeout"]);
		expect(executor.cancels).toHaveLength(1);
		expect(executor.cancels[0]?.state).toBe("work");
	});

	it("resumes unfinished work from a durable log without duplicating invoke records", async () => {
		const ast = linearChart();
		const dir = await makeTempDir();
		const logStore = new JsonlLogStore(join(dir, "log.jsonl"));
		await logStore.initializeRootBranch();
		const firstExecutor = new FakeAgentExecutor({ work: [undefined] });
		const firstRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore,
			agentExecutor: firstExecutor,
			workDir: dir,
			chartDir: dir,
		});
		const firstRun = start(firstRuntime).catch(() => undefined);
		await firstExecutor.waitForStart();
		await firstRuntime.dispose();
		await firstRun;

		const secondExecutor = new FakeAgentExecutor({ work: [{ type: "DONE" }] });
		const secondRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore,
			agentExecutor: secondExecutor,
			workDir: dir,
			chartDir: dir,
		});

		const state = await withTimeout(start(secondRuntime));

		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(secondExecutor.starts).toHaveLength(1);
		expect(secondExecutor.starts[0]?.id).toBe(firstExecutor.starts[0]?.id);
		expect(invokeRecords(await collectHistoryRecords(logStore, logStore.branchId))).toHaveLength(1);
	});

	it("validates actor_broadcast effects in ChartRuntime for both valid and schema-invalid inputs", async () => {
		const Member = actor({
			input: z.object({ role: z.string() }),
			protocol: protocol({
				NOTICE: message({ input: z.object({ topic: z.string().min(1) }) }),
			}),
			initial: "idle",
			states: {
				idle: receive({ on: { NOTICE: "ack" } }),
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Member)(arg("team"));
		const ast = make(
			chart({
				kind: "chart",
				id: "runtime-actor-broadcast",
				actors: { team },
				initial: "announce",
				states: {
					announce: broadcast({ to: team, event: "NOTICE", input: { topic: arg("topic") }, target: "done" }),
					done: final(),
				},
			}),
		);

		const okRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: new FakeAgentExecutor({}),
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		const okState = await withTimeout(
			start(okRuntime, { team: { a: { role: "a" }, b: { role: "b" } }, topic: "launch" }),
		);
		expect(okState.projection.failure).toBeUndefined();
		expect(okState.projection.activeLeaves).toEqual(["done"]);

		const badRuntime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: new FakeAgentExecutor({}),
			workDir: process.cwd(),
			chartDir: process.cwd(),
		});
		const badState = await withTimeout(start(badRuntime, { team: { a: { role: "a" } }, topic: "" }));
		expect(badState.projection.failure).toMatchObject({
			origin: "announce",
			error: expect.stringContaining("Actor broadcast input does not match exact protocol schema"),
		});
	});
});
