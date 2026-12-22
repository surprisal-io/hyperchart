import { describe, expect, it } from "vitest";
import {
	actor,
	actorPool,
	agent,
	callBatch,
	compound,
	createBranchProjection,
	final,
	failed,
	json,
	map,
	message,
	messageInput,
	normalizeChartConfig,
	parallel,
	projectBranch,
	protocol,
	receive,
	reply,
	t,
	tsImport,
	z,
} from "../packages/hyperchart/src/index.js";
import { arg, chart, event, input, item, key, result } from "../packages/hyperchart/src/core/dsl.js";
import { loop, start } from "./helpers/execution.js";
import type {
	ChartAst,
	ChartCst,
	DurableLogRecord,
	GuardOutcome,
	MachineEvent,
} from "../packages/hyperchart/src/index.js";
import { failOnPullEvents, MockRuntime } from "./mock_runtime.js";

// The acceptance suite for the engine's core promise: a crashed run restarts from its log
// without re-running any completed work, and a log keeps applying to a modified chart as long
// as its facts still make sense there.

function make(config: ChartCst): ChartAst {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(`gauntlet chart should be valid: ${JSON.stringify(result.diagnostics)}`);
	}
	return result.ast;
}

type AgentReply = string | { type: string; output?: unknown };

type LiveOptions = {
	logs?: readonly DurableLogRecord[];
	args?: Readonly<Record<string, unknown>>;
	// state path → successive replies of its agent (rejections retry from the same queue)
	agents?: Record<string, AgentReply[]>;
	// successive validator verdicts
	verdicts?: GuardOutcome[];
	fireTimers?: boolean;
};

// Drives a full live run: scripted agent replies, verdicts and timers, every appended record
// collected — the returned log is exactly what a durable store would hold afterwards.
async function runLive(ast: ChartAst, options: LiveOptions = {}) {
	const agents = new Map(Object.entries(options.agents ?? {}).map(([state, replies]) => [state, [...replies]]));
	const verdicts = [...(options.verdicts ?? [])];
	const events: MachineEvent[] = [];
	const appended: DurableLogRecord[] = [];
	const appendBoundaries: number[] = [];
	const runtime = new MockRuntime({
		ast,
		logs: options.logs ?? [],
		events,
		onRunEffects(effects) {
			for (const effect of effects) {
				switch (effect.kind) {
					case "agent": {
						const reply = agents.get(effect.actionUid.state)?.shift();
						if (reply !== undefined) {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: typeof reply === "string" ? { type: reply } : reply },
							});
						}
						break;
					}
					case "validate": {
						const outcome = verdicts.shift();
						if (outcome === undefined) {
							throw new Error("unexpected validate effect");
						}
						events.push({ kind: "validated", effectId: effect.id, outcome });
						break;
					}
					case "timer":
						if (options.fireTimers) {
							events.push({ kind: "timer", effectId: effect.id });
						}
						break;
					case "durable_records": {
						let seqId = (options.logs?.at(-1)?.seqId ?? 0) + appended.length;
						let parentId = seqId === 0 ? null : seqId;
						const records = effect.records.map((draft) => {
							const record = {
								...draft,
								seqId: ++seqId,
								parentId,
								branchId: "main",
								timestamp: Date.now(),
							} as DurableLogRecord;
							parentId = record.seqId;
							return record;
						});
						appended.push(...records);
						appendBoundaries.push((options.logs?.length ?? 0) + appended.length);
						events.push({ kind: "durable_records_added", effectId: effect.id, records });
						break;
					}
					case "actor_create":
					case "actor_enqueue":
					case "actor_broadcast":
					case "actor_reply":
						events.push({
							kind: "actor_effect",
							effectId: effect.id,
							operation: effect.kind.slice("actor_".length) as "create" | "enqueue" | "broadcast" | "reply",
							ok: true,
						});
						break;
					case "cancel":
						break;
					case "user":
						break;
				}
			}
		},
	});
	const state = await (options.args === undefined ? loop(runtime) : start(runtime, options.args));
	return { state, runtime, log: [...(options.logs ?? []), ...appended], appendBoundaries };
}

async function replay(ast: ChartAst, log: readonly DurableLogRecord[]) {
	const runtime = new MockRuntime({ ast, logs: log, events: failOnPullEvents() });
	const state = await loop(runtime);
	return { state, runtime };
}

function paramChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-params",
			initial: "plan",
			states: {
				plan: {
					kind: "state",
					action: agent("planner", { task: t`Plan ${arg("topic")}.` }),
					transitions: { PLAN_READY: "build" },
				},
				build: {
					kind: "state",
					action: agent("builder", { task: t`Build ${arg("topic")} following ${json(result("plan", "steps"))}.` }),
					transitions: { BUILT: "done" },
				},
				done: final(),
			},
		}),
	);
}

function twoStepChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-linear",
			initial: "first",
			states: {
				first: { kind: "state", action: agent("first-worker"), transitions: { FIRST_DONE: "second" } },
				second: { kind: "state", action: agent("second-worker"), transitions: { SECOND_DONE: "done" } },
				done: final(),
			},
		}),
	);
}

function validatedChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-validated",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: agent("coder", { validation: { guard: tsImport("./checks.js", "testsPass") } }),
					transitions: { DONE: "done" },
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
			id: "gauntlet-timed",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: agent("slowpoke"),
					after: { delayMs: 500, target: "escalated" },
					transitions: { DONE: "done" },
				},
				done: final(),
				escalated: final(),
			},
		}),
	);
}

function nestedChart(): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-nested",
			initial: "review",
			states: {
				review: compound({
					initial: "analyze",
					onDone: "deploy",
					states: {
						analyze: { kind: "state", action: agent("analyzer"), transitions: { OK: "fix" } },
						fix: { kind: "state", action: agent("fixer"), transitions: { OK: "verified" } },
						verified: final(),
					},
					transitions: { ESCALATE: "escalate" },
				}),
				deploy: final(),
				escalate: final(),
			},
		}),
	);
}

function parallelChart(): ChartAst {
	const region = (worker: string) =>
		compound({
			initial: "scan",
			states: {
				scan: { kind: "state" as const, action: agent(worker), transitions: { OK: "ok" } },
				ok: final(),
			},
		});
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-parallel",
			initial: "audit",
			states: {
				audit: parallel({
					states: { security: region("security-bot"), perf: region("perf-bot") },
					onDone: "merge",
					transitions: { ESCALATE: "escalate" },
				}),
				merge: final(),
				escalate: final(),
			},
		}),
	);
}

function mapChart(concurrency?: number): ChartAst {
	return make(
		chart({
			kind: "chart",
			id: "gauntlet-map",
			initial: "plan",
			states: {
				plan: {
					kind: "state",
					action: agent("planner"),
					transitions: { PLAN_READY: "chapters" },
				},
				chapters: map({
					over: result("plan", "chapters"),
					...(concurrency === undefined ? {} : { concurrency }),
					initial: "author",
					onDone: "done",
					states: {
						author: {
							kind: "state",
							action: agent("author", { task: t`Write ${key()}: ${item("title")}` }),
							transitions: { AUTHORED: "written" },
						},
						written: final(),
					},
					transitions: { ESCALATE: "escalate" },
				}),
				done: final(),
				escalate: final(),
			},
		}),
	);
}

const MAP_PLAN_REPLY: AgentReply = {
	type: "PLAN_READY",
	output: { chapters: { intro: { title: "Intro" }, body: { title: "Body" } } },
};

type Scenario = {
	name: string;
	ast: () => ChartAst;
	options: LiveOptions;
	finalLeaves: string[];
};

const SCENARIOS: Scenario[] = [
	{
		name: "linear two-step",
		ast: twoStepChart,
		options: { agents: { first: ["FIRST_DONE"], second: ["SECOND_DONE"] } },
		finalLeaves: ["done"],
	},
	{
		name: "validation cycle with a rejected round",
		ast: validatedChart,
		options: { agents: { work: ["DONE", "DONE"] }, verdicts: [{ ok: false, reason: "tests failing" }, true] },
		finalLeaves: ["done"],
	},
	{
		name: "deadline escalation",
		ast: timedChart,
		options: { fireTimers: true },
		finalLeaves: ["escalated"],
	},
	{
		name: "compound completed through onDone",
		ast: nestedChart,
		options: { agents: { "review.analyze": ["OK"], "review.fix": ["OK"] } },
		finalLeaves: ["deploy"],
	},
	{
		name: "parallel join",
		ast: parallelChart,
		options: { agents: { "audit.security.scan": ["OK"], "audit.perf.scan": ["OK"] } },
		finalLeaves: ["merge"],
	},
	{
		name: "parallel abort",
		ast: parallelChart,
		options: { agents: { "audit.security.scan": ["ESCALATE"] } },
		finalLeaves: ["escalate"],
	},
	{
		// The spawned fact replays the fan-out: instance paths, key/item rendering and the join
		// are all recomputed from the log without touching `over` again.
		name: "map fan-out and join",
		ast: mapChart,
		options: {
			agents: {
				plan: [MAP_PLAN_REPLY],
				"chapters#intro.author": ["AUTHORED"],
				"chapters#body.author": ["AUTHORED"],
			},
		},
		finalLeaves: ["done"],
	},
	{
		// One instance's FAILED bubbles to the map's own transitions and aborts ALL instances.
		name: "map abort",
		ast: mapChart,
		options: { agents: { plan: [MAP_PLAN_REPLY], "chapters#intro.author": ["ESCALATE"] } },
		finalLeaves: ["escalate"],
	},
	{
		// The args fact and result payloads replay from the log; the replay runtime has no
		// loadArgs at all.
		name: "parameter flow (args + results + input)",
		ast: paramChart,
		options: {
			args: { topic: "AI report" },
			agents: { plan: [{ type: "PLAN_READY", output: { steps: ["a", "b"] } }], build: ["BUILT"] },
		},
		finalLeaves: ["done"],
	},
];

describe("replay gauntlet", () => {
	for (const scenario of SCENARIOS) {
		it(`${scenario.name}: full replay is silent and deterministic`, async () => {
			const ast = scenario.ast();
			const live = await runLive(ast, scenario.options);
			expect(live.state.projection.activeLeaves).toEqual(scenario.finalLeaves);
			expect(live.state.projection.pendingActions).toEqual([]);

			// Zero re-invocation: a completed log replays without a single effect — no agents, no
			// validators, no timers, no cancels, nothing appended.
			const first = await replay(ast, live.log);
			expect(first.runtime.effectBatches).toEqual([]);
			expect(JSON.stringify(first.state.projection)).toBe(JSON.stringify(live.state.projection));

			// Determinism: two replays of the same log produce byte-identical projections.
			const second = await replay(ast, live.log);
			expect(JSON.stringify(second.state.projection)).toBe(JSON.stringify(first.state.projection));
		});
	}

	it("crash mid-validation: the validator re-runs, the agent does not", async () => {
		const ast = validatedChart();
		const live = await runLive(ast, { agents: { work: ["DONE"] }, verdicts: [true] });
		// Cut the log right after the completion claim: the verdict never landed.
		const prefix = live.log.filter((record) => !(record.type === "state_action" && record.kind === "validated"));

		const resumed = await runLive(ast, { logs: prefix, verdicts: [true] });

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const kinds = resumed.runtime.effectBatches.flat().map((effect) => effect.kind);
		expect(kinds.filter((kind) => kind === "agent")).toEqual([]);
		expect(kinds.filter((kind) => kind === "validate")).toEqual(["validate"]);
	});

	it("crash mid-flight: only the unfinished step re-runs", async () => {
		const ast = twoStepChart();
		const live = await runLive(ast, { agents: { first: ["FIRST_DONE"], second: ["SECOND_DONE"] } });
		// Cut the log after second's invoke: the agent was running when the process died.
		const prefix = live.log.slice(0, 3);

		const resumed = await runLive(ast, { logs: prefix, agents: { second: ["SECOND_DONE"] } });

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const agentRuns = resumed.runtime.effectBatches
			.flat()
			.flatMap((effect) => (effect.kind === "agent" ? [effect.actionUid.state] : []));
		expect(agentRuns).toEqual(["second"]);
	});

	it("crash mid-fan-out: spawned instances are pinned, only unfinished ones re-run", async () => {
		const ast = mapChart(1);
		const live = await runLive(ast, {
			agents: {
				plan: [MAP_PLAN_REPLY],
				"chapters#intro.author": ["AUTHORED"],
				"chapters#body.author": ["AUTHORED"],
			},
		});
		expect(live.state.projection.activeLeaves).toEqual(["done"]);
		// Cut right after canonical-first body's completion: with concurrency 1,
		// intro was never even started.
		const cut = live.log.findIndex(
			(record) =>
				record.type === "state_action" && record.kind === "complete" && record.actionUid.state.includes("#body"),
		);
		const prefix = live.log.slice(0, cut + 1);

		const resumed = await runLive(ast, { logs: prefix, agents: { "chapters#intro.author": ["AUTHORED"] } });

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const agentRuns = resumed.runtime.effectBatches
			.flat()
			.flatMap((effect) => (effect.kind === "agent" ? [effect.actionUid.state] : []));
		expect(agentRuns).toEqual(["chapters#intro.author"]);
		// The fan-out is a fact: resuming does not re-resolve `over` — no second spawned record.
		expect(resumed.log.filter((record) => record.type === "spawned")).toHaveLength(1);
	});

	it("modified chart: a step added inside the map body re-opens every logged instance", async () => {
		const v1 = mapChart();
		const live = await runLive(v1, {
			agents: {
				plan: [MAP_PLAN_REPLY],
				"chapters#intro.author": ["AUTHORED"],
				"chapters#body.author": ["AUTHORED"],
			},
		});
		expect(live.state.projection.activeLeaves).toEqual(["done"]);

		// v2 routes AUTHORED into a brand-new per-instance review step.
		const v2 = make(
			chart({
				kind: "chart",
				id: "gauntlet-map",
				initial: "plan",
				states: {
					plan: {
						kind: "state",
						action: agent("planner"),
						transitions: { PLAN_READY: "chapters" },
					},
					chapters: map({
						over: result("plan", "chapters"),
						initial: "author",
						onDone: "done",
						states: {
							author: {
								kind: "state",
								action: agent("author", { task: t`Write ${key()}: ${item("title")}` }),
								transitions: { AUTHORED: "review" },
							},
							review: {
								kind: "state",
								action: agent("map-reviewer"),
								transitions: { OK: "written" },
							},
							written: final(),
						},
						transitions: { ESCALATE: "escalate" },
					}),
					done: final(),
					escalate: final(),
				},
			}),
		);
		const resumed = await runLive(v2, {
			logs: live.log,
			agents: { "chapters#intro.review": ["OK"], "chapters#body.review": ["OK"] },
		});

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const agentRuns = resumed.runtime.effectBatches
			.flat()
			.flatMap((effect) => (effect.kind === "agent" ? [effect.actionUid.state] : []));
		// The spawn fact and both AUTHORED completions were reused as-is; only the new step ran.
		expect(agentRuns.sort()).toEqual(["chapters#body.review", "chapters#intro.review"]);
	});

	it("modified chart: the logged prefix is reused, the new route continues live", async () => {
		const v1 = make(
			chart({
				kind: "chart",
				id: "gauntlet-evolve",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const live = await runLive(v1, { agents: { work: ["DONE"] } });
		expect(live.state.projection.activeLeaves).toEqual(["done"]);

		// v2 reroutes DONE into a brand-new review step.
		const v2 = make(
			chart({
				kind: "chart",
				id: "gauntlet-evolve",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "review" } },
					review: { kind: "state", action: agent("reviewer"), transitions: { OK: "done" } },
					done: final(),
				},
			}),
		);
		const resumed = await runLive(v2, { logs: live.log, agents: { review: ["OK"] } });

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const agentRuns = resumed.runtime.effectBatches
			.flat()
			.flatMap((effect) => (effect.kind === "agent" ? [effect.actionUid.state] : []));
		// work's DONE fact was reused as-is; only the new step actually ran.
		expect(agentRuns).toEqual(["review"]);
	});

	it("modified chart: validation added later does not rewrite pinned invocation semantics", async () => {
		const v1 = make(
			chart({
				kind: "chart",
				id: "gauntlet-validate-later",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("coder"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const live = await runLive(v1, { agents: { work: ["DONE"] } });

		const v2 = make(
			chart({
				kind: "chart",
				id: "gauntlet-validate-later",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("coder", { validation: { guard: tsImport("./checks.js", "testsPass") } }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const resumed = await runLive(v2, { logs: live.log });

		expect(resumed.state.projection.activeLeaves).toEqual(["done"]);
		const kinds = resumed.runtime.effectBatches.flat().map((effect) => effect.kind);
		expect(kinds.filter((kind) => kind === "agent")).toEqual([]);
		expect(kinds.filter((kind) => kind === "validate")).toEqual([]);
	});

	it("transition input is replay-derived and rebinds under a changed chart", async () => {
		const makeInputChart = (bindingPath: "feedback" | "alternate") =>
			make(
				chart({
					kind: "chart",
					id: "gauntlet-inputs",
					initial: "gate",
					states: {
						gate: {
							kind: "state",
							action: agent("gate"),
							transitions: { BLOCK: { target: "fix", input: { feedback: event(bindingPath) } } },
						},
						fix: {
							kind: "state",
							input: { feedback: z.string() },
							action: agent("fixer", { task: t`Fix: ${input("feedback")}` }),
							transitions: { FIXED: "done" },
						},
						done: final(),
					},
				}),
			);

		const v1 = makeInputChart("feedback");
		const live = await runLive(v1, {
			agents: { gate: [{ type: "BLOCK", output: { feedback: "old", alternate: "new" } }], fix: ["FIXED"] },
		});
		expect(live.state.projection.inputs.fix).toEqual({ feedback: "old" });

		const v2 = makeInputChart("alternate");
		const replayed = await replay(v2, live.log);
		expect(replayed.state.projection.inputs.fix).toEqual({ feedback: "new" });
	});

	it("defaulted initial input renders without a binding", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "gauntlet-input-default",
				initial: "work",
				states: {
					work: {
						kind: "state",
						input: { feedback: z.string().default("none") },
						action: agent("worker", { task: t`Feedback: ${input("feedback")}` }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const live = await runLive(ast, { agents: { work: ["DONE"] } });
		const firstAgent = live.runtime.effectBatches.flat().find((effect) => effect.kind === "agent");
		expect(firstAgent?.kind === "agent" ? firstAgent.task : undefined).toBe("Feedback: none");
		expect(live.state.projection.inputs.work).toEqual({ feedback: "none" });
	});

	it("exhausted retry enters global failure without binding successor inputs", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "gauntlet-input-retry-failed",
				initial: "work",
				states: {
					work: {
						kind: "state",
						input: { feedback: z.string().default("keep") },
						action: agent("worker", {
							task: t`${input("feedback")}`,
							validation: { guard: tsImport("./checks.js", "testsPass"), onFail: "fail" },
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);
		const live = await runLive(ast, { agents: { work: ["DONE"] }, verdicts: [{ ok: false, reason: "no" }] });
		expect(live.state.projection.activeLeaves).toEqual(["work"]);
		expect(live.state.projection.failure).toMatchObject({ origin: "work" });
		expect(live.state.projection.inputs).toEqual({ work: { feedback: "keep" } });
	});

	it("materializes target defaults after an authored domain recovery event", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "gauntlet-input-retry-default-target",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker"),
						transitions: { DONE: "done", RECOVER: "recover" },
					},
					recover: {
						kind: "state",
						input: { feedback: z.string().default("fallback") },
						action: agent("fixer", { task: t`Fix: ${input("feedback")}` }),
						transitions: { FIXED: "done" },
					},
					done: final(),
				},
			}),
		);
		const live = await runLive(ast, {
			agents: { work: ["RECOVER"], recover: ["FIXED"] },
		});
		const recoverAgent = live.runtime.effectBatches
			.flat()
			.find((effect) => effect.kind === "agent" && effect.actionUid.state === "recover");
		expect(recoverAgent?.kind === "agent" ? recoverAgent.task : undefined).toBe("Fix: fallback");
		expect(live.state.projection.inputs.recover).toEqual({ feedback: "fallback" });
		expect(live.state.projection.activeLeaves).toEqual(["done"]);
	});

	it("transition input can drive a re-entered map fan-out", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "gauntlet-input-map",
				initial: "choose",
				states: {
					choose: {
						kind: "state",
						action: agent("chooser"),
						transitions: { GO: { target: "items", input: { items: event("items") } } },
					},
					items: map({
						input: { items: z.record(z.string(), z.object({ title: z.string() })) },
						over: input("items"),
						initial: "work",
						onDone: "gate",
						states: {
							work: {
								kind: "state",
								action: agent("worker", { task: t`Work ${key()}: ${item("title")}` }),
								transitions: { OK: "done" },
							},
							done: final(),
						},
					}),
					gate: {
						kind: "state",
						action: agent("gate"),
						transitions: { AGAIN: { target: "items", input: { items: event("items") } }, DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const live = await runLive(ast, {
			agents: {
				choose: [{ type: "GO", output: { items: { alpha: { title: "Alpha" } } } }],
				"items#alpha.work": ["OK"],
				gate: [{ type: "AGAIN", output: { items: { beta: { title: "Beta" } } } }, "DONE"],
				"items#beta.work": ["OK"],
			},
		});

		expect(live.state.projection.activeLeaves).toEqual(["done"]);
		expect(live.state.projection.inputs.items).toEqual({ items: { beta: { title: "Beta" } } });
		const spawned = live.log.filter((record) => record.type === "spawned");
		expect(spawned.map((record) => Object.keys(record.instances))).toEqual([["alpha"], ["beta"]]);
	});

	it("replays and resumes a looping pool callBatch with a fresh ordered result on every visit", async () => {
		const Work = protocol({
			WORK: message({ input: z.object({ id: z.number() }).strict(), reply: z.object({ id: z.number() }).strict() }),
		});
		const DirectWorker = actor({
			input: z.object({}).strict(),
			protocol: Work,
			initial: "idle",
			states: {
				idle: receive({ on: { WORK: "settle" } }),
				settle: reply({ target: "idle", output: messageInput("WORK") }),
			},
		});
		const Pool = actorPool({ concurrency: 2, worker: DirectWorker });
		const workers = Pool({});
		const Requests = z.object({ requests: z.array(z.object({ id: z.number() }).strict()) }).strict();
		const ast = make(
			chart({
				kind: "chart",
				id: "gauntlet-pool-loop-restart",
				actors: { workers },
				initial: "prepare",
				states: {
					prepare: {
						kind: "state",
						action: agent("prepare", { reply: Requests }),
						transitions: { READY: "batch" },
					},
					batch: callBatch({
						to: workers,
						event: "WORK",
						inputs: result("prepare", "requests"),
						target: "route",
					}),
					route: {
						kind: "state",
						action: agent("route", { task: t`Route ${json(result("batch"))}` }),
						transitions: { AGAIN: "prepare", DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const prepareReplies: AgentReply[] = [
			{ type: "READY", output: { requests: [{ id: 0 }, { id: 1 }] } },
			{ type: "READY", output: { requests: [{ id: 10 }, { id: 11 }] } },
		];
		const routeReplies: AgentReply[] = ["AGAIN", "DONE"];
		const live = await runLive(ast, { args: {}, agents: { prepare: prepareReplies, route: routeReplies } });
		expect(live.state.projection.results.batch).toEqual([{ id: 10 }, { id: 11 }]);
		expect(
			live.runtime.effectBatches
				.flat()
				.filter((effect) => effect.kind === "agent" && effect.actionUid.state === "route")
				.map((effect) => (effect.kind === "agent" ? effect.task : undefined)),
		).toEqual(['Route [{"id":0},{"id":1}]', 'Route [{"id":10},{"id":11}]']);
		let checkpointRoundTripped = createBranchProjection(ast);
		for (const record of live.log) {
			checkpointRoundTripped = structuredClone(checkpointRoundTripped);
			projectBranch(checkpointRoundTripped, ast, [record]);
		}
		expect(checkpointRoundTripped.results.batch).toEqual([{ id: 10 }, { id: 11 }]);
		expect(checkpointRoundTripped.actorPools["@workers"]).not.toHaveProperty("messages");
		expect((await replay(ast, live.log)).state.projection.results.batch).toEqual([{ id: 10 }, { id: 11 }]);

		const assignments = live.log.filter(
			(record): record is Extract<DurableLogRecord, { type: "actor_message"; kind: "accepted" }> =>
				record.type === "actor_message" && record.kind === "accepted",
		);
		expect(assignments.map((record) => record.messageId)).toEqual([
			"batch:message:1:0",
			"batch:message:1:1",
			"batch:message:2:0",
			"batch:message:2:1",
		]);
		expect(
			live.log
				.filter((record) => record.type === "actor_batch_call_resolved")
				.map((record) => (record.type === "actor_batch_call_resolved" ? record.callId : undefined)),
		).toEqual(["batch:call:1", "batch:call:2"]);

		let resumedInsideSecondBatch = false;
		for (const boundary of live.appendBoundaries.slice(0, -1)) {
			const prefix = live.log.slice(0, boundary);
			const completed = (state: string) =>
				prefix.filter(
					(record) => record.type === "state_action" && record.kind === "complete" && record.actionUid.state === state,
				).length;
			const secondBatchEnqueued = prefix.some(
				(record) => record.type === "actor_messages_enqueued" && record.messages[0]?.callId === "batch:call:2",
			);
			const secondBatchResolved = prefix.some(
				(record) => record.type === "actor_batch_call_resolved" && record.callId === "batch:call:2",
			);
			resumedInsideSecondBatch ||= secondBatchEnqueued && !secondBatchResolved;
			const restarted = await runLive(ast, {
				logs: prefix,
				agents: {
					prepare: prepareReplies.slice(completed("prepare")),
					route: routeReplies.slice(completed("route")),
				},
			});
			expect(restarted.state.projection.results.batch, `boundary ${boundary}`).toEqual([{ id: 10 }, { id: 11 }]);
			expect(restarted.state.projection.actorPools["@workers"]?.status, `boundary ${boundary}`).toBe("stopped");
		}
		expect(resumedInsideSecondBatch).toBe(true);
	});

	it("modified chart: a fact the chart cannot apply fails loud", async () => {
		const v1 = make(
			chart({
				kind: "chart",
				id: "gauntlet-breaking",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
					done: final(),
				},
			}),
		);
		const live = await runLive(v1, { agents: { work: ["DONE"] } });

		// v2 renamed the event: the logged DONE has no route anymore.
		const v2 = make(
			chart({
				kind: "chart",
				id: "gauntlet-breaking",
				initial: "work",
				states: {
					work: { kind: "state", action: agent("worker"), transitions: { SHIP: "done" } },
					done: final(),
				},
			}),
		);
		const runtime = new MockRuntime({ ast: v2, logs: live.log, events: failOnPullEvents() });

		await expect(loop(runtime)).rejects.toThrow("No transition for event type DONE in state work");
	});
});
