import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { type AgentEffect, createMachine, stepMachine } from "../packages/hyperchart/src/core/machine.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import {
	type ActionUID,
	type ChartAst,
	type ChartCst,
	agent,
	artifact,
	chart,
	failed,
	final,
	key,
	map,
	normalizeChartConfig,
	script,
	t,
	visit,
	z,
} from "../packages/hyperchart/src/index.js";
import type { AgentExecutor, EmitAgentOutcome } from "../packages/hyperchart/src/runtime/generic/agent_executor.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import { withRunStorage } from "../packages/hyperchart/src/runtime/generic/run_paths.js";
import { start } from "./helpers/execution.js";

const node = process.execPath;
const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(prefix = "hyperchart-clear-outputs-"): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function parseChart(config: ChartCst): ChartAst {
	const normalized = normalizeChartConfig(config);
	if (!normalized.ok) {
		throw new Error(normalized.diagnostics.map((d) => d.message).join("\n"));
	}
	return normalized.ast;
}

function callbackAgent(onStart: (effect: AgentEffect, emit: EmitAgentOutcome) => void | Promise<void>): AgentExecutor {
	return {
		start(effect, emit) {
			void Promise.resolve(onStart(effect, emit));
		},
		async cancel(_actionUid: ActionUID) {},
		async dispose() {},
	};
}

function createRuntime(options: {
	ast: ChartAst;
	workDir: string;
	storeRoot: string;
	logStore: MemoryLogStore;
	agentExecutor: AgentExecutor;
}): ChartRuntime {
	const storage = {
		kind: "jsonl" as const,
		rootDir: options.storeRoot,
		layout: "sha256" as const,
	};
	return withRunStorage(
		storage,
		() =>
			new ChartRuntime({
				ast: options.ast,
				branchId: "main",
				runId: "run",
				logStore: options.logStore,
				agentExecutor: options.agentExecutor,
				workDir: options.workDir,
				chartDir: options.workDir,
			}),
	);
}

describe("clear_outputs on fresh invoke", () => {
	it("clears stale unpinned declared outputs left on disk before a fresh invoke, while preserving scratch files", async () => {
		const workDir = await tempDir();
		const storeRoot = await tempDir("hyperchart-clear-store-");

		// Simulate stale output left behind by an abandoned attempt before a rewind, plus an unrelated scratch file.
		await writeFile(join(workDir, "batch-1.json"), JSON.stringify({ stale: true }), "utf8");
		await writeFile(join(workDir, "scratch.txt"), "keep-me", "utf8");

		const ast = parseChart(
			chart({
				kind: "chart",
				id: "clear-stale-after-rewind",
				initial: "generate",
				states: {
					generate: {
						kind: "state",
						action: agent("gen", {
							artifacts: {
								batch: artifact(t`batch-${visit("generate")}.json`, z.object({ stale: z.boolean() })),
							},
							validation: { onFail: "fail" },
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);

		let existedAtStart: boolean | undefined;
		const runtime = createRuntime({
			ast,
			workDir,
			storeRoot,
			logStore: new MemoryLogStore(),
			agentExecutor: callbackAgent(async (_effect, emit) => {
				existedAtStart = await readFile(join(workDir, "batch-1.json"), "utf8")
					.then(() => true)
					.catch(() => false);
				// Finish without writing a new file: admission must fail instead of accepting the stale file.
				emit({ kind: "completed", event: { type: "DONE" } });
			}),
		});
		try {
			const finalState = await start(runtime);
			expect(existedAtStart).toBe(false);
			expect(finalState.projection.failure).toBeDefined();
			expect(await readFile(join(workDir, "scratch.txt"), "utf8")).toBe("keep-me");
		} finally {
			await runtime.dispose();
		}
	});

	it("does not clear an unpinned output when resuming a pending action after a runtime restart", async () => {
		const workDir = await tempDir();
		const storeRoot = await tempDir("hyperchart-restart-store-");
		const logStore = new MemoryLogStore();

		const ast = parseChart(
			chart({
				kind: "chart",
				id: "keep-on-restart",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							artifacts: {
								out: artifact("draft.json", z.object({ v: z.number() })),
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);

		// First lifetime: agent writes draft.json and the runtime stops before completion.
		let releaseFirst!: () => void;
		const wroteDraft = new Promise<void>((resolve) => {
			releaseFirst = resolve;
		});
		const firstRuntime = createRuntime({
			ast,
			workDir,
			storeRoot,
			logStore,
			agentExecutor: callbackAgent(async () => {
				await writeFile(join(workDir, "draft.json"), JSON.stringify({ v: 42 }), "utf8");
				releaseFirst();
			}),
		});
		const firstRun = start(firstRuntime).catch(() => undefined);
		await wroteDraft;
		await firstRuntime.dispose();
		await firstRun;

		// Second lifetime (restart): restored pending action must keep draft.json on disk.
		let sawContentOnRestart: string | undefined;
		const secondRuntime = createRuntime({
			ast,
			workDir,
			storeRoot,
			logStore,
			agentExecutor: callbackAgent(async (_effect, emit) => {
				sawContentOnRestart = await readFile(join(workDir, "draft.json"), "utf8").catch(() => undefined);
				emit({ kind: "completed", event: { type: "DONE" } });
			}),
		});
		try {
			const state = await start(secondRuntime);
			expect(sawContentOnRestart).toBe(JSON.stringify({ v: 42 }));
			expect(state.projection.activeLeaves).toEqual(["done"]);
		} finally {
			await secondRuntime.dispose();
		}
	});

	it("does not clear an unpinned output on guard rejection retry", async () => {
		const workDir = await tempDir();
		const storeRoot = await tempDir("hyperchart-guard-retry-store-");

		const ast = parseChart(
			chart({
				kind: "chart",
				id: "keep-on-guard-retry",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							artifacts: {
								out: artifact("batch.json", z.object({ ok: z.boolean() })),
							},
							validation: {
								guard: script(node, [
									"-e",
									'const d = JSON.parse(require("node:fs").readFileSync("batch.json","utf8")); process.exit(d.ok ? 0 : 1)',
								]),
								onFail: { nudge: 1, restart: 0 },
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);

		let attempt = 0;
		let contentBeforeRetry: string | undefined;
		const runtime = createRuntime({
			ast,
			workDir,
			storeRoot,
			logStore: new MemoryLogStore(),
			agentExecutor: callbackAgent(async (_effect, emit) => {
				attempt += 1;
				if (attempt === 1) {
					await writeFile(join(workDir, "batch.json"), JSON.stringify({ ok: false }), "utf8");
				} else {
					contentBeforeRetry = await readFile(join(workDir, "batch.json"), "utf8").catch(() => undefined);
					await writeFile(join(workDir, "batch.json"), JSON.stringify({ ok: true }), "utf8");
				}
				emit({ kind: "completed", event: { type: "DONE" } });
			}),
		});
		try {
			const state = await start(runtime);
			expect(attempt).toBe(2);
			expect(contentBeforeRetry).toBe(JSON.stringify({ ok: false }));
			expect(state.projection.activeLeaves).toEqual(["done"]);
		} finally {
			await runtime.dispose();
		}
	});

	it("preserves a pinned output when re-entering the same state (reentry)", async () => {
		const workDir = await tempDir();
		const storeRoot = await tempDir("hyperchart-reentry-store-");

		const ast = parseChart(
			chart({
				kind: "chart",
				id: "keep-pinned-on-reentry",
				initial: "measure",
				states: {
					measure: {
						kind: "state",
						action: agent("measurer", {
							artifacts: {
								measure: artifact("measure.json", z.object({ v: z.number() })),
							},
						}),
						transitions: {
							RETRY: "measure",
							DONE: "done",
						},
					},
					done: final(),
					failed: failed(),
				},
			}),
		);

		let visitCount = 0;
		let contentOnSecondVisit: string | undefined;
		const runtime = createRuntime({
			ast,
			workDir,
			storeRoot,
			logStore: new MemoryLogStore(),
			agentExecutor: callbackAgent(async (_effect, emit) => {
				visitCount += 1;
				if (visitCount === 1) {
					await writeFile(join(workDir, "measure.json"), JSON.stringify({ v: 1 }), "utf8");
					emit({ kind: "completed", event: { type: "RETRY" } });
				} else {
					contentOnSecondVisit = await readFile(join(workDir, "measure.json"), "utf8").catch(() => undefined);
					emit({ kind: "completed", event: { type: "DONE" } });
				}
			}),
		});
		try {
			const state = await start(runtime);
			expect(visitCount).toBe(2);
			expect(contentOnSecondVisit).toBe(JSON.stringify({ v: 1 }));
			expect(state.projection.activeLeaves).toEqual(["done"]);
		} finally {
			await runtime.dispose();
		}
	});

	it("in a map, clears only freshly invoked items and leaves restored running neighbors untouched", () => {
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "map-rewind-neighbor",
				initial: "seed",
				states: {
					seed: {
						kind: "state",
						action: script(node, ["-e", "process.exit(0)"]),
						transitions: { SEEDED: "work" },
					},
					work: map({
						over: { kind: "result", state: "seed" },
						initial: "run",
						states: {
							run: {
								kind: "state",
								action: agent("worker", {
									artifacts: {
										out: artifact(t`o-${key("work")}.json`),
									},
								}),
								transitions: { DONE: "done" },
							},
							done: final(),
						},
						onDone: "finish",
					}),
					finish: final(),
					failed: failed(),
				},
			}),
		);

		const seedNode = ast.states.seed;
		const runNode = ast.states["work.run"];
		if (seedNode?.kind !== "state" || runNode?.kind !== "state") {
			throw new Error("Unexpected AST shape");
		}

		// Rewind snapshot: `work` spawned [a, b], `work#a.run` is already running (from prior lifetime),
		// and `work#b.run` has not been invoked yet.
		const restored = projectBranch(createBranchProjection(ast), ast, [
			{
				seqId: 1,
				parentId: null,
				branchId: "main",
				timestamp: 1,
				type: "state_action",
				kind: "invoke",
				actionUid: seedNode.action.uid,
				sessionId: "s-seed",
				definition: seedNode.action,
			},
			{
				seqId: 2,
				parentId: 1,
				branchId: "main",
				timestamp: 2,
				type: "state_action",
				kind: "complete",
				actionUid: seedNode.action.uid,
				event: { type: "SEEDED", output: { a: 1, b: 2 } },
			},
			{
				seqId: 3,
				parentId: 2,
				branchId: "main",
				timestamp: 3,
				type: "spawned",
				path: "work",
				instances: { a: 1, b: 2 },
			},
			{
				seqId: 4,
				parentId: 3,
				branchId: "main",
				timestamp: 4,
				type: "state_action",
				kind: "invoke",
				actionUid: {
					chart: ast.id,
					state: "work#a.run",
					action: runNode.action.uid.action,
				},
				sessionId: "s-a",
				definition: runNode.action,
			},
		]);

		const machine = createMachine(ast, restored);
		const onStart = stepMachine(machine, { kind: "start" });
		expect(onStart.kind).toBe("effect");
		if (onStart.kind !== "effect") {
			return;
		}
		// Neighbor `a` is restored running: MUST NOT emit clear_outputs for `o-a.json`.
		expect(onStart.effects.some((effect) => effect.kind === "clear_outputs")).toBe(false);

		// Commit the fresh invoke for `b`.
		const invokeB = onStart.effects.find(
			(effect) =>
				effect.kind === "durable_records" &&
				effect.records.some(
					(r) => r.type === "state_action" && r.kind === "invoke" && r.actionUid.state === "work#b.run",
				),
		);
		expect(invokeB?.kind).toBe("durable_records");
		if (invokeB?.kind !== "durable_records") {
			return;
		}

		const afterInvokeB = stepMachine(onStart.state, {
			kind: "durable_records_added",
			effectId: invokeB.id,
			records: invokeB.records.map((record, i) => ({
				...record,
				seqId: 5 + i,
				parentId: 4 + i,
				branchId: "main",
				timestamp: 5 + i,
			})),
		});
		expect(afterInvokeB.kind).toBe("effect");
		if (afterInvokeB.kind !== "effect") {
			return;
		}
		// Freshly invoked `b` MUST emit clear_outputs ONLY for `o-b.json`, before its agent effect.
		const clearEffects = afterInvokeB.effects.filter((effect) => effect.kind === "clear_outputs");
		expect(clearEffects).toHaveLength(1);
		expect(clearEffects[0]).toMatchObject({
			kind: "clear_outputs",
			actionUid: { state: "work#b.run" },
			artifacts: [{ path: "o-b.json" }],
		});
		const clearIdx = afterInvokeB.effects.findIndex((effect) => effect.kind === "clear_outputs");
		const agentBIdx = afterInvokeB.effects.findIndex(
			(effect) => effect.kind === "agent" && effect.actionUid.state === "work#b.run",
		);
		expect(clearIdx).toBeGreaterThanOrEqual(0);
		expect(agentBIdx).toBeGreaterThan(clearIdx);
	});
});
