import { describe, expect, it } from "vitest";
import {
	agent,
	chart,
	emit,
	event,
	explainReplay,
	final,
	map,
	normalizeChartConfig,
	refs,
	script,
	type SeedEmit,
	t,
	z,
} from "../packages/hyperchart/src/index.js";
import { BranchExecution } from "../packages/hyperchart/src/execution/branch_execution.js";
import { start } from "../packages/hyperchart/src/execution/execution_loop.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";

function mustParse(raw: unknown) {
	const parsed = normalizeChartConfig(raw);
	if (!parsed.ok) {
		throw new Error(parsed.diagnostics.map((d) => d.message).join("\n"));
	}
	return parsed.ast;
}

describe("seed emits and map progress", () => {
	it("seeds initialEmits once on a fresh run and passes replay checks", async () => {
		const ast = mustParse(
			chart({
				kind: "chart",
				id: "seed-emits-test",
				args: { label: { description: "Run label", default: "default" } },
				initial: "step",
				states: {
					step: {
						kind: "state",
						action: script("node", ["-e", "process.exit(0)"]),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const store = new MemoryLogStore();
		const execution = BranchExecution.fresh(ast, "main", store);
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			chartDir: process.cwd(),
			workDir: process.cwd(),
			logStore: store,
			prepareStampedCommit: execution.prepareStampedCommit,
			agentExecutor: new FakeAgentExecutor(),
		});

		const initialEmits: SeedEmit[] = [
			{ event: "CARRYOVER_FACT_PASSED", payload: { factId: "f1", title: "Base rate 6.4%" } },
			{ event: "CARRYOVER_HYPOTHESIS_PASSED", payload: { carriedId: "h1", title: "Pattern A" } },
		];

		await start(runtime, execution, { label: "gen-2" }, initialEmits);
		const snapshot = await store.captureSnapshot("main");
		const page = await store.readRecords({ snapshot });
		const records = [...page.items].reverse();

		const emits = records.filter((r) => r.type === "emit");
		expect(emits).toHaveLength(2);
		expect(emits.map((e) => e.event)).toEqual(["CARRYOVER_FACT_PASSED", "CARRYOVER_HYPOTHESIS_PASSED"]);
		expect(emits.every((e) => e.actionUid === undefined)).toBe(true);

		const replay = explainReplay(ast, records);
		expect(replay.broken).toBeUndefined();
		expect(replay.stale).toEqual([]);

		// Re-running start() on an already-seeded branch must not duplicate initialEmits.
		const restored = await BranchExecution.restore({ ast, branchId: "main", store, saveCheckpoint: "never" });
		const runtime2 = new ChartRuntime({
			ast,
			branchId: "main",
			chartDir: process.cwd(),
			workDir: process.cwd(),
			logStore: store,
			prepareStampedCommit: restored.prepareStampedCommit,
			agentExecutor: new FakeAgentExecutor(),
		});
		await start(runtime2, restored, { label: "gen-2" }, initialEmits);
		const snapshot2 = await store.captureSnapshot("main");
		const page2 = await store.readRecords({ snapshot: snapshot2 });
		expect(page2.items.filter((r) => r.type === "emit")).toHaveLength(2);
	});

	it("reports queued, active, and completed counts in overview.mapProgress", async () => {
		const { arg } = refs<{ items: string[] }, Record<string, unknown>, Record<never, never>, { work: string }>();
		const ast = mustParse(
			chart({
				kind: "chart",
				id: "map-progress-test",
				args: { items: { description: "Items", default: [] } },
				initial: "work",
				states: {
					work: map({
						over: arg("items"),
						concurrency: 2,
						initial: "run",
						states: {
							run: {
								kind: "state",
								action: script("node", ["-e", "process.exit(0)"]),
								transitions: { DONE: "done" },
							},
							done: final(),
						},
						onDone: "finished",
					}),
					finished: final(),
				},
			}),
		);

		const store = new MemoryLogStore();
		const execution = BranchExecution.fresh(ast, "main", store);

		// Spawn 4 items with concurrency 2: 2 active, 2 queued, 0 completed.
		await store.appendDrafts(
			[
				{ type: "args", args: { items: ["a", "b", "c", "d"] } },
				{ type: "spawned", path: "work", instances: { "0": "a", "1": "b", "2": "c", "3": "d" } },
			],
			execution.prepareStampedCommit,
		);
		expect(execution.inspectionOverview().mapProgress.work).toEqual({
			total: 4,
			queued: 2,
			active: 2,
			completed: 0,
		});

		// Run to completion: 4 completed, 0 active, 0 queued.
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			chartDir: process.cwd(),
			workDir: process.cwd(),
			logStore: store,
			prepareStampedCommit: execution.prepareStampedCommit,
			agentExecutor: new FakeAgentExecutor(),
		});
		await start(runtime, execution);
		expect(execution.inspectionOverview().mapProgress.work).toEqual({
			total: 4,
			queued: 0,
			active: 0,
			completed: 4,
		});
	});

	it("resolves event(path) inside emit() payloads", async () => {
		const ast = mustParse(
			chart({
				kind: "chart",
				id: "event-emit-test",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							task: t`Produce envelope`,
							reply: z.strictObject({
								envelope: z.strictObject({
									kind: z.string(),
									score: z.number(),
								}),
							}),
						}),
						emit: [emit({ event: "OUTCOME", payload: event("envelope") })],
						transitions: { ANSWERED: "done" },
					},
					done: final(),
				},
			}),
		);
		const store = new MemoryLogStore();
		const execution = BranchExecution.fresh(ast, "main", store);
		const agents = new FakeAgentExecutor({
			work: [{ type: "ANSWERED", output: { envelope: { kind: "ok", score: 42 } } }],
		});
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			chartDir: process.cwd(),
			workDir: process.cwd(),
			logStore: store,
			prepareStampedCommit: execution.prepareStampedCommit,
			agentExecutor: agents,
		});
		await start(runtime, execution);
		const snapshot = await store.captureSnapshot("main");
		const records = (await store.readRecords({ snapshot })).items;
		const emitted = records.find((r) => r.type === "emit" && r.event === "OUTCOME");
		expect(emitted).toBeDefined();
		expect(emitted && emitted.type === "emit" ? emitted.payload : null).toEqual({
			kind: "ok",
			score: 42,
		});
	});
});
