import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { actionUidKey } from "../packages/hyperchart/src/core/action_uid.js";
import {
	actor,
	agent,
	arg,
	chart,
	final,
	key,
	map,
	message,
	protocol,
	receive,
	reply,
	resume,
	send,
	t,
} from "../packages/hyperchart/src/core/dsl.js";
import type { DurableLogRecord } from "../packages/hyperchart/src/core/durable_events.js";
import { type ResumeRequest, renderPendingActionInvocation } from "../packages/hyperchart/src/core/machine.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/core/normalize.js";
import {
	type BranchProjection,
	createBranchProjection,
	projectBranch,
} from "../packages/hyperchart/src/core/projection.js";
import type { AgentReentryCst, ChartAst, ChartCst, OnReenterCst } from "../packages/hyperchart/src/core/types.js";
import {
	loadBranchProjection,
	prepareProjectionCheckpoint,
	projectionContractForAst,
} from "../packages/hyperchart/src/execution/projection_restore.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { JsonlLogStore } from "../packages/hyperchart/src/runtime/generic/log_store.js";
import { withRunStorage } from "../packages/hyperchart/src/runtime/generic/run_paths.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";
import { startChartRuntime } from "./helpers/execution.js";
import { collectHistoryRecords } from "./helpers/history.js";
import { seedMemoryLogStore } from "./helpers/memory_log_store.js";

type Replies = Record<string, string[]>;
type SeenInvoke = readonly [state: string, resume: ResumeRequest | undefined];

const REMARK = { resume: t`Redo ${key()}` };
const REMARK_0: ResumeRequest = { message: "Redo 0" };

const tempDirs: string[] = [];
afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function parsed(config: unknown): ChartAst {
	const normalized = normalizeChartConfig(config as ChartCst);
	if (!normalized.ok) {
		throw new Error(normalized.diagnostics.map((entry) => entry.message).join("\n"));
	}
	return normalized.ast;
}

/** Drive the real execution loop and return every agent dispatch in order. */
async function run(options: {
	ast: ChartAst;
	replies: Replies;
	/** Continue this branch of an existing run instead of starting a new one. */
	store?: JsonlLogStore;
	args?: Record<string, unknown>;
}): Promise<{ seen: SeenInvoke[]; records: readonly DurableLogRecord[]; store: JsonlLogStore }> {
	const workDir = await mkdtemp(join(tmpdir(), "hyperchart-map-reentry-"));
	tempDirs.push(workDir);
	const store = options.store ?? new JsonlLogStore(join(workDir, "log.jsonl"));
	if (options.store === undefined) {
		await store.initializeRootBranch();
	}
	const executor = new FakeAgentExecutor(
		Object.fromEntries(
			Object.entries(options.replies).map(([state, events]) => [state, events.map((type) => ({ type }))]),
		),
	);
	const runtime = withRunStorage(
		{ kind: "jsonl", rootDir: workDir, layout: "sha256" },
		() =>
			new ChartRuntime({
				ast: options.ast,
				branchId: store.branchId,
				runId: "run",
				logStore: store,
				agentExecutor: executor,
				workDir,
				chartDir: workDir,
			}),
	);
	try {
		const state = await startChartRuntime(runtime, options.ast, store, options.args);
		expect(state.projection.failure).toBeUndefined();
		expect(state.projection.activeLeaves).toEqual(["done"]);
	} finally {
		await runtime.dispose();
	}
	return {
		seen: executor.starts.map((effect) => [effect.actionUid.state, effect.resume] as const),
		records: await collectHistoryRecords(store, store.branchId),
		store,
	};
}

function resumesOf(seen: readonly SeenInvoke[], state: string): (ResumeRequest | undefined)[] {
	return seen.filter(([path]) => path === state).map(([, request]) => request);
}

/** Re-chain an edited record list, so inserted session references form a valid linear history. */
function rechain(records: readonly DurableLogRecord[]): DurableLogRecord[] {
	return records.map((record, index) => ({ ...record, seqId: index + 1, parentId: index === 0 ? null : index }));
}

/** Follow each invoke of `state` with a session_ref named after its visit, unless that visit is skipped. */
function withSessionRefs(
	records: readonly DurableLogRecord[],
	state: string,
	skipVisits: readonly number[] = [],
): DurableLogRecord[] {
	let visit = 0;
	return rechain(
		records.flatMap((record): DurableLogRecord[] => {
			if (record.type !== "state_action" || record.kind !== "invoke" || record.actionUid.state !== state) {
				return [record];
			}
			visit++;
			return skipVisits.includes(visit)
				? [record]
				: [record, { ...record, type: "session_ref", index: visit, file: `session-${visit}` } as DurableLogRecord];
		}),
	);
}

/** The resume request each invoke of `state` renders with when the log is replayed up to it. */
function replayedResumes(ast: ChartAst, records: readonly DurableLogRecord[], state: string) {
	const projection = createBranchProjection(ast);
	const seen: (ResumeRequest | undefined)[] = [];
	for (const record of records) {
		projectBranch(projection, ast, [record]);
		if (record.type === "state_action" && record.kind === "invoke" && record.actionUid.state === state) {
			seen.push(pendingResume(ast, projection, state));
		}
	}
	return seen;
}

function pendingResume(ast: ChartAst, projection: BranchProjection, state: string): ResumeRequest | undefined {
	const pending = projection.pendingActions.find((entry) => entry.actionUid.state === state);
	if (pending?.phase !== "running") {
		throw new Error(`${state} is not running`);
	}
	const effect = renderPendingActionInvocation(ast, projection, pending);
	if (effect.kind !== "agent") {
		throw new Error(`${state} is not an agent`);
	}
	return effect.resume;
}

/** items#key: work -> check, and check may return to work; gate may enter the whole map again. */
function batchAst(options: { reentry?: AgentReentryCst; onReenter?: OnReenterCst } = {}): ChartAst {
	return parsed(
		chart({
			kind: "chart",
			id: "batch-chart",
			args: { items: {} },
			initial: "items",
			states: {
				items: map({
					over: arg("items"),
					...(options.onReenter === undefined ? {} : { onReenter: options.onReenter }),
					initial: "work",
					onDone: "gate",
					states: {
						work: {
							kind: "state",
							action: agent("worker", options.reentry === undefined ? {} : { reentry: options.reentry }),
							transitions: { WORKED: "check" },
						},
						check: { kind: "state", action: agent("checker"), transitions: { AGAIN: "work", OK: "finished" } },
						finished: final(),
					},
				}),
				gate: { kind: "state", action: agent("gate"), transitions: { AGAIN: "items", PASS: "done" } },
				done: final(),
			},
		}),
	);
}

const TWO_BATCHES: Replies = {
	"items#0.work": ["WORKED", "WORKED", "WORKED", "WORKED"],
	"items#0.check": ["AGAIN", "OK", "AGAIN", "OK"],
	gate: ["AGAIN", "PASS"],
};
const ONE_ITEM = { items: { 0: "a" } };

function secondSpawn(records: readonly DurableLogRecord[]): DurableLogRecord {
	const spawned = records.filter((record) => record.type === "spawned")[1];
	if (spawned === undefined) {
		throw new Error("expected a second spawn");
	}
	return spawned;
}

describe("agent reentry inside a map", () => {
	it("resumes within one spawn and starts fresh on a new spawn of the same key", async () => {
		const { seen } = await run({ ast: batchAst({ reentry: REMARK }), replies: TWO_BATCHES, args: ONE_ITEM });

		expect(resumesOf(seen, "items#0.work")).toEqual([undefined, REMARK_0, undefined, REMARK_0]);
	});

	it("tracks each key on its own", async () => {
		const { seen } = await run({
			ast: batchAst({ reentry: REMARK }),
			replies: {
				"items#0.work": ["WORKED", "WORKED", "WORKED"],
				"items#0.check": ["AGAIN", "OK", "OK"],
				"items#1.work": ["WORKED", "WORKED", "WORKED"],
				"items#1.check": ["OK", "AGAIN", "OK"],
				gate: ["AGAIN", "PASS"],
			},
			args: { items: { 0: "a", 1: "b" } },
		});

		expect(resumesOf(seen, "items#0.work")).toEqual([undefined, REMARK_0, undefined]);
		expect(resumesOf(seen, "items#1.work")).toEqual([undefined, undefined, { message: "Redo 1" }]);
	});

	it("names only a session recorded in the current spawn", async () => {
		const ast = batchAst({ reentry: REMARK });
		const { records } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });

		expect(replayedResumes(ast, withSessionRefs(records, "items#0.work"), "items#0.work")).toEqual([
			undefined,
			{ ...REMARK_0, session: "session-1" },
			undefined,
			{ ...REMARK_0, session: "session-3" },
		]);
		// Visit 3 left no session: visit 4 must not fall back to one from the first spawn.
		expect(replayedResumes(ast, withSessionRefs(records, "items#0.work", [3]), "items#0.work")).toEqual([
			undefined,
			{ ...REMARK_0, session: "session-1" },
			undefined,
			REMARK_0,
		]);
	});

	it("scopes a nested action to the current spawn of every enclosing map", async () => {
		const ast = parsed(
			chart({
				kind: "chart",
				id: "nested-chart",
				args: { groups: {}, items: {} },
				initial: "groups",
				states: {
					groups: map({
						over: arg("groups"),
						initial: "outline",
						onDone: "gate",
						states: {
							outline: {
								kind: "state",
								action: agent("outliner", { reentry: { resume: "Revise the outline" } }),
								transitions: { OUTLINED: "items" },
							},
							items: map({
								over: arg("items"),
								initial: "work",
								onDone: "route",
								states: {
									work: {
										kind: "state",
										action: agent("worker", { reentry: REMARK }),
										transitions: { WORKED: "check" },
									},
									check: {
										kind: "state",
										action: agent("checker"),
										transitions: { AGAIN: "work", OK: "finished" },
									},
									finished: final(),
								},
							}),
							route: { kind: "state", action: agent("router"), transitions: { AGAIN: "outline", OK: "finished" } },
							finished: final(),
						},
					}),
					gate: { kind: "state", action: agent("gate"), transitions: { AGAIN: "groups", PASS: "done" } },
					done: final(),
				},
			}),
		);
		// Group g enters its inner map twice inside the first outer spawn, and once in the second.
		const { seen } = await run({
			ast,
			replies: {
				"groups#g.outline": ["OUTLINED", "OUTLINED", "OUTLINED"],
				"groups#g.items#0.work": ["WORKED", "WORKED", "WORKED", "WORKED", "WORKED", "WORKED"],
				"groups#g.items#0.check": ["AGAIN", "OK", "AGAIN", "OK", "AGAIN", "OK"],
				"groups#g.route": ["AGAIN", "OK", "OK"],
				gate: ["AGAIN", "PASS"],
			},
			args: { groups: { g: 1 }, items: { 0: "a" } },
		});

		expect(resumesOf(seen, "groups#g.items#0.work")).toEqual([
			undefined,
			REMARK_0,
			undefined,
			REMARK_0,
			undefined,
			REMARK_0,
		]);
		// The inner spawns leave the outer instance's own reentry alone; the new outer spawn ends it.
		expect(resumesOf(seen, "groups#g.outline")).toEqual([undefined, { message: "Revise the outline" }, undefined]);
	});
});

describe("reentry policies the map scope leaves unchanged", () => {
	it("map onReenter alone resumes on every later visit, across spawns", async () => {
		const ast = batchAst({ onReenter: resume(t`Map visit ${key()}`) });
		const { seen, records } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });
		const message = "Map visit 0";

		expect(resumesOf(seen, "items#0.work")).toEqual([undefined, { message }, { message }, { message }]);
		expect(replayedResumes(ast, withSessionRefs(records, "items#0.work"), "items#0.work")).toEqual([
			undefined,
			{ message, session: "session-1" },
			{ message, session: "session-2" },
			{ message, session: "session-3" },
		]);
	});

	it("map onReenter governs the new spawn when the action declares its own reentry too", async () => {
		const ast = batchAst({ reentry: REMARK, onReenter: resume(t`Map visit ${key()}`) });
		const { records } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });

		expect(replayedResumes(ast, withSessionRefs(records, "items#0.work"), "items#0.work")).toEqual([
			undefined,
			{ ...REMARK_0, session: "session-1" },
			{ message: "Map visit 0", session: "session-2" },
			{ ...REMARK_0, session: "session-3" },
		]);
	});

	it("agent reentry 'restart' still overrides map onReenter", async () => {
		const { seen } = await run({
			ast: batchAst({ reentry: "restart", onReenter: resume("Continue") }),
			replies: TWO_BATCHES,
			args: ONE_ITEM,
		});

		expect(resumesOf(seen, "items#0.work")).toEqual([undefined, undefined, undefined, undefined]);
	});

	it("an action outside the map resumes even though a map spawned between its visits", async () => {
		const ast = parsed(
			chart({
				kind: "chart",
				id: "outside-chart",
				args: { items: {} },
				initial: "plan",
				states: {
					plan: {
						kind: "state",
						action: agent("planner", { reentry: { resume: "Plan the next batch" } }),
						transitions: { PLANNED: "items" },
					},
					items: map({
						over: arg("items"),
						initial: "work",
						onDone: "gate",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { WORKED: "finished" } },
							finished: final(),
						},
					}),
					gate: { kind: "state", action: agent("gate"), transitions: { AGAIN: "plan", PASS: "done" } },
					done: final(),
				},
			}),
		);
		const { records } = await run({
			ast,
			replies: { plan: ["PLANNED", "PLANNED"], "items#0.work": ["WORKED", "WORKED"], gate: ["AGAIN", "PASS"] },
			args: ONE_ITEM,
		});

		expect(replayedResumes(ast, withSessionRefs(records, "plan"), "plan")).toEqual([
			undefined,
			{ message: "Plan the next batch", session: "session-1" },
		]);
	});

	it("a map-owned actor resumes between its messages and is new in the next spawn", async () => {
		const Jobs = protocol({ JOB: message({ input: z.object({}).strict() }) });
		const Worker = actor({
			input: z.object({}).strict(),
			protocol: Jobs,
			initial: "idle",
			states: {
				idle: receive({ on: { JOB: "work" } }),
				work: {
					kind: "state",
					action: agent("worker", { reentry: { resume: "Next job" } }),
					transitions: { WORKED: "settle" },
				},
				settle: reply({ target: "idle" }),
			},
		});
		const worker = Worker({});
		const ast = parsed(
			chart({
				kind: "chart",
				id: "map-actor-chart",
				args: { items: {} },
				initial: "items",
				states: {
					items: map({
						over: arg("items"),
						actors: { worker },
						initial: "first",
						onDone: "gate",
						states: {
							first: send({ to: worker, event: "JOB", input: {}, target: "second" }),
							second: send({ to: worker, event: "JOB", input: {}, target: "finished" }),
							finished: final(),
						},
					}),
					gate: { kind: "state", action: agent("gate"), transitions: { AGAIN: "items", PASS: "done" } },
					done: final(),
				},
			}),
		);
		const { seen } = await run({
			ast,
			replies: {
				"items#0.@worker.work": ["WORKED", "WORKED"],
				"items#0.@worker~2.work": ["WORKED", "WORKED"],
				gate: ["AGAIN", "PASS"],
			},
			args: ONE_ITEM,
		});

		expect(resumesOf(seen, "items#0.@worker.work")).toEqual([undefined, { message: "Next job" }]);
		expect(resumesOf(seen, "items#0.@worker~2.work")).toEqual([undefined, { message: "Next job" }]);
	});
});

describe("map reentry scope across replay, rewind and fork", () => {
	it("rewinds and forks take the scope of the history they continue from", async () => {
		const ast = batchAst({ reentry: REMARK });
		const { records, store } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });
		const workInvokes = records.filter(
			(record) =>
				record.type === "state_action" && record.kind === "invoke" && record.actionUid.state === "items#0.work",
		);
		const reentered = workInvokes[1];
		if (reentered === undefined) {
			throw new Error("expected a re-entry in the first spawn");
		}

		// Fork from the second spawn: its first visit is fresh although the ancestry holds two visits.
		await store.createBranch("fork", secondSpawn(records).seqId);
		const forked = await run({
			ast,
			store: store.forBranch("fork"),
			replies: { "items#0.work": ["WORKED", "WORKED"], "items#0.check": ["AGAIN", "OK"], gate: ["PASS"] },
		});
		expect(resumesOf(forked.seen, "items#0.work")).toEqual([undefined, REMARK_0]);

		// Rewind onto the pending re-entry of the first spawn: the later spawn is no longer in history.
		await store.moveBranch("main", reentered.seqId);
		const rewound = await run({
			ast,
			store,
			replies: { "items#0.work": ["WORKED"], "items#0.check": ["OK"], gate: ["PASS"] },
		});
		expect(resumesOf(rewound.seen, "items#0.work")).toEqual([REMARK_0]);
	});

	it("restores the same scope from a checkpoint at any point of the history as from a full replay", async () => {
		const ast = batchAst({ reentry: REMARK });
		const contract = projectionContractForAst(ast);
		const { records } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });
		const history = withSessionRefs(records, "items#0.work");
		const full = await loadBranchProjection({
			ast,
			branchId: "main",
			store: await seedMemoryLogStore(history),
			contract,
			saveCheckpoint: "never",
		});

		for (let length = 1; length <= history.length; length++) {
			const store = await seedMemoryLogStore(history);
			const stamped = await collectHistoryRecords(store, "main");
			const prefix = projectBranch(createBranchProjection(ast), ast, stamped.slice(0, length));
			await store.storeCheckpoint(prepareProjectionCheckpoint(prefix, contract));
			const restored = await loadBranchProjection({ ast, branchId: "main", store, contract });

			expect(restored.replayedRecords).toBe(history.length - length);
			expect(restored.projection).toEqual(full.projection);
		}
	});

	it("rebuilds the scope of a historical log instead of trusting its older checkpoint", async () => {
		const ast = batchAst({ reentry: REMARK });
		const contract = projectionContractForAst(ast);
		const { records } = await run({ ast, replies: TWO_BATCHES, args: ONE_ITEM });
		const all = withSessionRefs(records, "items#0.work");
		// The log stops while the first visit of the second spawn is running (invoke + session_ref).
		const store = await seedMemoryLogStore(all.slice(0, all.indexOf(secondSpawn(all)) + 3));
		const history = await collectHistoryRecords(store, "main");

		// What projector 10 stored there: the same head without spawn counts.
		const { mapSpawnVisits: _absent, ...projection } = projectBranch(createBranchProjection(ast), ast, history);
		const selectorKey = contract.selectorKey.replace(`:${contract.projectorVersion}:`, ":10:");
		expect(selectorKey).not.toBe(contract.selectorKey);
		await store.storeCheckpoint(
			prepareProjectionCheckpoint(projection as BranchProjection, { ...contract, projectorVersion: 10, selectorKey }),
		);

		const restored = await loadBranchProjection({ ast, branchId: "main", store, contract });
		expect(restored.checkpointHeadSeqId).toBeNull();
		expect(restored.replayedRecords).toBe(history.length);
		expect(restored.replay).toEqual({ skipped: [], stale: [], unpinned: [] });
		expect(pendingResume(ast, restored.projection, "items#0.work")).toBeUndefined();
		const uid = restored.projection.pendingActions[0]?.actionUid;
		expect(uid === undefined ? undefined : restored.projection.sessions[actionUidKey(uid)]).toBe("session-3");
	});
});
