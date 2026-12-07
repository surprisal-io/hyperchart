import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
	actor,
	agent,
	call,
	callBatch,
	chart,
	compound,
	createBranchProjection,
	explainReplay,
	final,
	gate,
	hyperchartSource,
	hyperchartStateSources,
	inspectChartAst,
	map,
	message,
	normalizeChartConfig,
	parallel,
	projectBranch,
	protocol,
	receive,
	refs,
	reply,
	script,
	send,
	sendBatch,
	t,
	tsImport,
	user,
	z,
} from "../packages/hyperchart/src/index.js";
import type {
	AgentEffect,
	CancelEffect,
	ChartAst,
	ChartCst,
	DurableLogRecord,
	MachineEvent,
	TimerEffect,
} from "../packages/hyperchart/src/index.js";
import { arg, result } from "../packages/hyperchart/src/core/dsl.js";
import { allowedEvents, allowedEventsForAction } from "../packages/hyperchart/src/core/projection.js";
import { BranchExecution } from "../packages/hyperchart/src/execution/branch_execution.js";
import { findRewindMatch } from "../packages/hyperchart/src/execution/rewind.js";
import { hyperchartRunFromInspectResult, hyperchartRunFromRuntime } from "../packages/hyperchart/src/host/adapters.js";
import { graphInput } from "../packages/hyperchart/src/react/components/inspector/graph/graphInput.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { JsonlLogStore } from "../packages/hyperchart/src/runtime/generic/log_store.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import { buildRunView } from "../packages/pi-hyperchart/src/tui/run_view.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";
import { loop, start } from "./helpers/execution.js";
import { collectHistoryRecords } from "./helpers/history.js";
import { MockRuntime } from "./mock_runtime.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hyperchart-compound-after-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function make(config: ChartCst): ChartAst {
	const parsed = normalizeChartConfig(config);
	if (!parsed.ok) {
		throw new Error(`Expected valid chart, got diagnostics: ${JSON.stringify(parsed.diagnostics)}`);
	}
	return parsed.ast;
}

function makeStamper(startTimestamp = 1000, stepMs = 10, startSeq = 1) {
	let seqId = startSeq;
	let parentId: number | null = startSeq === 1 ? null : startSeq - 1;
	let timestamp = startTimestamp;
	return {
		stamp(
			drafts: readonly import("../packages/hyperchart/src/index.js").DurableRecordDraft[],
			effectId: string,
			overrideTimestamp?: number,
		): { event: MachineEvent; records: DurableLogRecord[] } {
			const records = drafts.map((draft) => {
				const ts = overrideTimestamp ?? timestamp;
				timestamp += stepMs;
				const record = {
					...draft,
					seqId: seqId++,
					parentId,
					branchId: "main",
					timestamp: ts,
				} as DurableLogRecord;
				parentId = record.seqId;
				return record;
			});
			return { event: { kind: "durable_records_added", effectId, records }, records };
		},
	};
}

function expectCleanReplay(ast: ChartAst, log: readonly DurableLogRecord[]): void {
	const replay = explainReplay(ast, log);
	expect(replay.broken).toBeUndefined();
	expect(replay.skipped).toEqual([]);
	expect(replay.stale).toEqual([]);
}

async function waitUntil(predicate: () => boolean | Promise<boolean>, timeoutMs = 2000): Promise<void> {
	const started = Date.now();
	while (!(await predicate())) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

describe("compound.after normalization and diagnostics", () => {
	it("normalizes compound after and preserves delayMs and target on CompoundStateAst", () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-after-basic",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "draft",
						states: {
							draft: { kind: "state", action: agent("writer"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const pipeline = ast.states.pipeline;
		expect(pipeline?.kind).toBe("compound");
		if (pipeline?.kind === "compound") {
			expect(pipeline.after).toEqual({ delayMs: 500, target: "timedOut" });
		}
	});

	it("rejects unknown after target on compound with UNKNOWN_AFTER_TARGET", () => {
		const result = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "compound-after-unknown-target",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "missing" },
					}),
					done: final(),
				},
			}),
		);

		expect(result.ok).toBe(false);
		expect(result.diagnostics.map((d) => d.code)).toContain("UNKNOWN_AFTER_TARGET");
	});

	it("rejects non-positive and non-integer delayMs on compound and action states", () => {
		for (const badDelay of [0, -5, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			const compoundResult = normalizeChartConfig(
				chart({
					kind: "chart",
					id: "bad-compound-delay",
					initial: "pipeline",
					states: {
						pipeline: compound({
							initial: "work",
							states: {
								work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
								finished: final(),
							},
							onDone: "done",
							after: { delayMs: badDelay, target: "timedOut" },
						}),
						timedOut: final(),
						done: final(),
					},
				}),
			);
			expect(compoundResult.ok).toBe(false);
			expect(compoundResult.diagnostics.map((d) => d.code)).toContain("INVALID_AFTER");

			const actionResult = normalizeChartConfig(
				chart({
					kind: "chart",
					id: "bad-action-delay",
					initial: "work",
					states: {
						work: {
							kind: "state",
							action: agent("worker"),
							after: { delayMs: badDelay, target: "timedOut" },
							transitions: { DONE: "done" },
						},
						timedOut: final(),
						done: final(),
					},
				}),
			);
			expect(actionResult.ok).toBe(false);
			expect(actionResult.diagnostics.map((d) => d.code)).toContain("INVALID_AFTER");
		}
	});

	it("rejects after with UNSUPPORTED_AFTER on parallel, map, parallel region, final, and messaging states", () => {
		const PingProtocol = protocol({
			PING: message({ input: z.object({}).strict(), reply: z.object({ ok: z.boolean() }).strict() }),
		});
		const Pinger = actor({
			input: z.object({}).strict(),
			protocol: PingProtocol,
			initial: "idle",
			states: {
				idle: { ...receive({ on: { PING: "ack" } }), after: { delayMs: 100, target: "ack" } } as never,
				ack: { ...reply({ target: "idle", output: { ok: true } }), after: { delayMs: 100, target: "idle" } } as never,
			},
		});
		const pinger = Pinger({});

		const parallelRes = normalizeChartConfig({
			kind: "chart",
			id: "after-parallel",
			initial: "fanout",
			states: {
				fanout: {
					...parallel({
						states: {
							a: compound({
								initial: "work",
								states: {
									work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
									done: final(),
								},
							}),
						},
						onDone: "done",
					}),
					after: { delayMs: 100, target: "timedOut" },
				},
				timedOut: final(),
				done: final(),
			},
		});
		expect(parallelRes.ok).toBe(false);
		expect(parallelRes.diagnostics.map((d) => d.code)).toContain("UNSUPPORTED_AFTER");

		const mapRes = normalizeChartConfig({
			kind: "chart",
			id: "after-map",
			initial: "items",
			states: {
				items: {
					...map({
						over: arg("items"),
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
							done: final(),
						},
						onDone: "done",
					}),
					after: { delayMs: 100, target: "timedOut" },
				},
				timedOut: final(),
				done: final(),
			},
		});
		expect(mapRes.ok).toBe(false);
		expect(mapRes.diagnostics.map((d) => d.code)).toContain("UNSUPPORTED_AFTER");

		const regionRes = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "after-region",
				initial: "fanout",
				states: {
					fanout: parallel({
						states: {
							a: compound({
								initial: "work",
								states: {
									work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
									done: final(),
								},
								after: { delayMs: 100, target: "a" },
							}),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);
		expect(regionRes.ok).toBe(false);
		expect(regionRes.diagnostics.map((d) => d.code)).toContain("UNSUPPORTED_AFTER");

		const finalRes = normalizeChartConfig({
			kind: "chart",
			id: "after-final",
			initial: "done",
			states: {
				done: { ...final(), after: { delayMs: 100, target: "other" } },
				other: final(),
			},
		});
		expect(finalRes.ok).toBe(false);
		expect(finalRes.diagnostics.map((d) => d.code)).toContain("UNSUPPORTED_AFTER");

		const messagingRes = normalizeChartConfig({
			kind: "chart",
			id: "after-messaging",
			actors: { pinger },
			initial: "s1",
			states: {
				s1: { ...send({ to: pinger, event: "PING", input: {}, target: "s2" }), after: { delayMs: 10, target: "done" } },
				s2: {
					...sendBatch({ to: pinger, event: "PING", inputs: [{}], target: "s3" }),
					after: { delayMs: 10, target: "done" },
				},
				s3: { ...call({ to: pinger, event: "PING", input: {}, target: "s4" }), after: { delayMs: 10, target: "done" } },
				s4: {
					...callBatch({ to: pinger, event: "PING", inputs: [{}], target: "done" }),
					after: { delayMs: 10, target: "done" },
				},
				done: final(),
			},
		});
		expect(messagingRes.ok).toBe(false);
		expect(messagingRes.diagnostics.filter((d) => d.code === "UNSUPPORTED_AFTER")).toHaveLength(6);
	});

	it("validates required inputs and dominance along compound.after edges", () => {
		const missingInput = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "compound-after-input",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: {
						kind: "state",
						input: { reason: z.string() },
						action: agent("handler"),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		expect(missingInput.ok).toBe(false);
		expect(missingInput.diagnostics.map((d) => d.code)).toContain("MISSING_INPUT");

		const nonDominated = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "compound-after-dominance",
				initial: "prepare",
				states: {
					prepare: {
						kind: "state",
						action: agent("prep", { reply: z.object({ id: z.string() }) }),
						transitions: { READY: "pipeline" },
					},
					pipeline: compound({
						initial: "work",
						states: {
							work: {
								kind: "state",
								action: agent("worker", { reply: z.object({ draft: z.string() }) }),
								transitions: { DONE: "finished" },
							},
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: {
						kind: "state",
						action: agent("handler", {
							task: t`prep=${result("prepare", "id")} draft=${result("pipeline.work", "draft")}`,
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		expect(nonDominated.ok).toBe(false);
		expect(nonDominated.diagnostics.map((d) => d.code)).toContain("NON_DOMINATED_REF");
	});
});

describe("compound.after execution semantics", () => {
	it("does not restart the compound timer across descendant transitions and loops", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-loop-timer",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "draft",
						states: {
							draft: { kind: "state", action: agent("writer"), transitions: { DRAFTED: "review" } },
							review: { kind: "state", action: agent("reviewer"), transitions: { FIX: "draft", PASS: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 100);
		const events: MachineEvent[] = [];
		const timers: TimerEffect[] = [];
		const cancels: CancelEffect[] = [];
		const recorded: DurableLogRecord[] = [];
		let reviewCount = 0;

		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "timer") {
						timers.push(effect);
					} else if (effect.kind === "cancel") {
						cancels.push(effect);
					} else if (effect.kind === "agent") {
						if (effect.actionUid.state === "pipeline.draft") {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "DRAFTED" } },
							});
						} else if (effect.actionUid.state === "pipeline.review") {
							reviewCount++;
							if (reviewCount === 1) {
								events.push({
									kind: "agent",
									effectId: effect.id,
									outcome: { kind: "completed", event: { type: "FIX" } },
								});
							} else {
								// Second review visit hangs until the original compound timer fires.
								const compoundTimer = timers[0];
								if (compoundTimer !== undefined) {
									events.push({ kind: "timer", effectId: compoundTimer.id });
								}
							}
						}
					}
				}
			},
		});

		const finalState = await loop(runtime);

		expect(finalState.projection.activeLeaves).toEqual(["timedOut"]);
		expect(finalState.projection.compoundTimers).toEqual({});
		expect(reviewCount).toBe(2);
		// Exactly ONE TimerEffect, anchored on the first invoke inside the compound (1000 + 500);
		// the firing names that invoke.
		const firstInvoke = recorded.find((r) => r.type === "state_action" && r.kind === "invoke");
		expect(firstInvoke?.timestamp).toBe(1000);
		expect(timers).toHaveLength(1);
		expect(timers[0]?.firesAt).toBe(1500);
		const firedRecords = recorded.filter((r) => r.type === "state_timer");
		expect(firedRecords).toHaveLength(1);
		expect(firedRecords[0]?.anchorSeqId).toBe(firstInvoke?.seqId);
		expect(cancels.map((c) => c.actionUid.state)).toEqual(["pipeline.review"]);
		expectCleanReplay(ast, recorded);
	});

	it("cancels the timer on onDone exit so a late timer event does not fire", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-ondone-cancel",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "publish",
						after: { delayMs: 500, target: "timedOut" },
					}),
					publish: { kind: "state", action: agent("publisher"), transitions: { PUBLISHED: "done" } },
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 10);
		const events: MachineEvent[] = [];
		const recorded: DurableLogRecord[] = [];
		const cancels: CancelEffect[] = [];
		let savedTimerId: string | undefined;

		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "timer") {
						savedTimerId = effect.id;
					} else if (effect.kind === "cancel") {
						cancels.push(effect);
					} else if (effect.kind === "agent") {
						if (effect.actionUid.state === "pipeline.work") {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "DONE" } },
							});
						} else if (effect.actionUid.state === "publish") {
							// Fire the stale compound timer while publish is running, then complete publish.
							if (savedTimerId !== undefined) {
								events.push({ kind: "timer", effectId: savedTimerId });
							}
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "PUBLISHED" } },
							});
						}
					}
				}
			},
		});

		const finalState = await loop(runtime);

		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(cancels).toEqual([]);
		expect(recorded.filter((r) => r.type === "state_timer" && r.kind === "fired")).toEqual([]);
		expectCleanReplay(ast, recorded);
	});

	it("cancels the timer on compound transition exit and starts a fresh timer on re-entry", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-reenter-timer",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						transitions: { ABORT: "recover" },
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					recover: { kind: "state", action: agent("helper"), transitions: { RETRY: "pipeline" } },
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 100);
		const events: MachineEvent[] = [];
		const timers: TimerEffect[] = [];
		const recorded: DurableLogRecord[] = [];
		let visit = 0;

		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "timer") {
						timers.push(effect);
					} else if (effect.kind === "agent") {
						if (effect.actionUid.state === "pipeline.work") {
							visit++;
							if (visit === 1) {
								events.push({
									kind: "agent",
									effectId: effect.id,
									outcome: { kind: "completed", event: { type: "ABORT" } },
								});
							} else {
								// Deliver stale timer from visit 1 (must be ignored), then complete visit 2.
								const firstTimer = timers[0];
								if (firstTimer !== undefined) {
									events.push({ kind: "timer", effectId: firstTimer.id });
								}
								events.push({
									kind: "agent",
									effectId: effect.id,
									outcome: { kind: "completed", event: { type: "DONE" } },
								});
							}
						} else if (effect.actionUid.state === "recover") {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "RETRY" } },
							});
						}
					}
				}
			},
		});

		const finalState = await loop(runtime);

		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(timers).toHaveLength(2);
		const [firstTimer, secondTimer] = timers;
		expect(firstTimer).toBeDefined();
		expect(secondTimer).toBeDefined();
		expect(firstTimer?.id).not.toBe(secondTimer?.id);
		expect(secondTimer?.firesAt).toBeGreaterThan(firstTimer?.firesAt ?? Number.POSITIVE_INFINITY);
		expect(recorded.filter((r) => r.type === "state_timer")).toHaveLength(0);
		expectCleanReplay(ast, recorded);
	});

	it("cancels running agent and running script process inside nested parallel on expiry", async () => {
		const dir = await makeTempDir();
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-cancel-agent-and-script",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "fanout",
						states: {
							fanout: parallel({
								states: {
									agentBranch: compound({
										initial: "work",
										states: {
											work: { kind: "state", action: agent("slow-agent"), transitions: { DONE: "done" } },
											done: final(),
										},
									}),
									scriptBranch: compound({
										initial: "run",
										states: {
											run: {
												kind: "state",
												action: script(process.execPath, ["-e", "setTimeout(() => {}, 30000)"]),
												transitions: { DONE: "done" },
											},
											done: final(),
										},
									}),
								},
								onDone: "finished",
							}),
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 80, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const store = new MemoryLogStore();
		const executor = new FakeAgentExecutor({ "pipeline.fanout.agentBranch.work": [undefined] });
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: executor,
			chartDir: dir,
			workDir: dir,
		});

		const startedAt = Date.now();
		try {
			const state = await start(runtime);
			expect(state.projection.activeLeaves).toEqual(["timedOut"]);
		} finally {
			await runtime.dispose();
		}

		// Completed well before the 30s script timeout and cancelled the hanging agent.
		expect(Date.now() - startedAt).toBeLessThan(5_000);
		expect(executor.cancels.map((uid) => uid.state)).toContain("pipeline.fanout.agentBranch.work");

		const log = await collectHistoryRecords(store, "main");
		expect(log.some((r) => r.type === "state_timer" && r.kind === "fired" && r.state === "pipeline")).toBe(true);
		expectCleanReplay(ast, log);
	});

	it("cancels nested map instances, waiting user()/gate(), and in-flight validate on expiry", async () => {
		// 1. Nested map inside timed compound
		const mapChart = make(
			chart({
				kind: "chart",
				id: "compound-cancel-map",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "items",
						states: {
							items: map({
								over: arg("items"),
								initial: "work",
								states: {
									work: { kind: "state", action: agent("worker"), transitions: { DONE: "done" } },
									done: final(),
								},
								onDone: "finished",
							}),
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 100, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const cancels: CancelEffect[] = [];
			const recorded: DurableLogRecord[] = [];
			let compoundTimerId: string | undefined;
			let spawnedAgents = 0;

			const runtime = new MockRuntime({
				ast: mapChart,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							compoundTimerId = effect.id;
						} else if (effect.kind === "cancel") {
							cancels.push(effect);
						} else if (effect.kind === "agent") {
							spawnedAgents++;
							if (spawnedAgents === 2 && compoundTimerId !== undefined) {
								events.push({ kind: "timer", effectId: compoundTimerId });
							}
						}
					}
				},
			});
			const finalState = await start(runtime, { items: ["a", "b"] });
			expect(finalState.projection.activeLeaves).toEqual(["timedOut"]);
			expect(cancels.map((c) => c.actionUid.state).sort()).toEqual(["pipeline.items#0.work", "pipeline.items#1.work"]);
			expectCleanReplay(mapChart, recorded);
		}

		// 2. Waiting user() and gate() inside timed compound
		const interactiveChart = make(
			chart({
				kind: "chart",
				id: "compound-cancel-gates",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "fanout",
						states: {
							fanout: parallel({
								states: {
									human: compound({
										initial: "ask",
										states: {
											ask: {
												kind: "state",
												action: user({ prompt: "Approve?", options: ["YES"] }),
												transitions: { YES: "done" },
											},
											done: final(),
										},
									}),
									host: compound({
										initial: "wait",
										states: {
											wait: {
												kind: "state",
												action: gate({ event: "WAIT", payload: {} }),
												transitions: { OK: "done" },
											},
											done: final(),
										},
									}),
								},
								onDone: "finished",
							}),
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 100, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const recorded: DurableLogRecord[] = [];
			let compoundTimerId: string | undefined;
			let openedCount = 0;
			let fired = false;

			const runtime = new MockRuntime({
				ast: interactiveChart,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
							for (const rec of stamped.records) {
								if ((rec.type === "user_interaction" || rec.type === "gate") && rec.kind === "opened") {
									openedCount++;
								}
							}
						} else if (effect.kind === "timer") {
							compoundTimerId = effect.id;
						}
					}
					// Both waits are open and the deadline is armed: expire it.
					if (!fired && openedCount === 2 && compoundTimerId !== undefined) {
						fired = true;
						events.push({ kind: "timer", effectId: compoundTimerId });
					}
				},
			});
			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["timedOut"]);
			expect(finalState.projection.openUserInteractions).toEqual({});
			expect(finalState.projection.pendingActions).toEqual([]);
			expectCleanReplay(interactiveChart, recorded);
		}

		// 3. In-progress validation inside timed compound
		const guardedChart = make(
			chart({
				kind: "chart",
				id: "compound-cancel-validate",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: {
								kind: "state",
								action: agent("worker", { validation: { guard: tsImport("./check.ts", "check") } }),
								transitions: { DONE: "finished" },
							},
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 100, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const cancels: CancelEffect[] = [];
			const recorded: DurableLogRecord[] = [];
			let compoundTimerId: string | undefined;
			let validateEffectId: string | undefined;

			const runtime = new MockRuntime({
				ast: guardedChart,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							compoundTimerId = effect.id;
						} else if (effect.kind === "agent") {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "DONE" } },
							});
						} else if (effect.kind === "validate") {
							validateEffectId = effect.id;
							// Fire compound deadline while validation is in progress, then deliver late verdict.
							if (compoundTimerId !== undefined) {
								events.push({ kind: "timer", effectId: compoundTimerId });
							}
						} else if (effect.kind === "cancel") {
							cancels.push(effect);
							if (validateEffectId !== undefined) {
								events.push({ kind: "validated", effectId: validateEffectId, outcome: true });
							}
						}
					}
				},
			});
			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["timedOut"]);
			expect(cancels.map((c) => c.actionUid.state)).toEqual(["pipeline.work"]);
			expect(recorded.filter((r) => r.type === "state_action" && r.kind === "validated")).toEqual([]);
			expectCleanReplay(guardedChart, recorded);
		}
	});

	it("skips a firing that belongs to an earlier visit of a re-entered compound", () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-stale-firing",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						transitions: { ABORT: "recover" },
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					recover: { kind: "state", action: agent("helper"), transitions: { RETRY: "pipeline" } },
					timedOut: final(),
					done: final(),
				},
			}),
		);
		const workNode = ast.states["pipeline.work"];
		const recoverNode = ast.states.recover;
		if (workNode?.kind !== "state" || recoverNode?.kind !== "state") {
			throw new Error("expected action states");
		}
		const base = (seqId: number, timestamp: number) => ({
			seqId,
			parentId: seqId === 1 ? null : seqId - 1,
			branchId: "main",
			timestamp,
		});
		const invokeWork = (seqId: number, timestamp: number): DurableLogRecord => ({
			type: "state_action",
			kind: "invoke",
			actionUid: workNode.action.uid,
			sessionId: `sess-${seqId}`,
			definition: workNode.action,
			...base(seqId, timestamp),
		});
		const reentered: DurableLogRecord[] = [
			invokeWork(1, 1000),
			{
				type: "state_action",
				kind: "complete",
				actionUid: workNode.action.uid,
				event: { type: "ABORT" },
				...base(2, 1100),
			},
			{
				type: "state_action",
				kind: "invoke",
				actionUid: recoverNode.action.uid,
				sessionId: "sess-3",
				definition: recoverNode.action,
				...base(3, 1110),
			},
			{
				type: "state_action",
				kind: "complete",
				actionUid: recoverNode.action.uid,
				event: { type: "RETRY" },
				...base(4, 1200),
			},
			invokeWork(5, 1210),
		];

		// The second visit is anchored on its own invoke, not on the first one.
		const second = projectBranch(createBranchProjection(ast), ast, reentered);
		expect(second.compoundTimers).toEqual({ pipeline: { state: "pipeline", seqId: 5, startedAt: 1210 } });

		// A firing of the first visit's deadline lands after re-entry: it must not end the second visit.
		const staleLog: DurableLogRecord[] = [
			...reentered,
			{ type: "state_timer", kind: "fired", state: "pipeline", anchorSeqId: 1, ...base(6, 1500) },
		];
		expect(projectBranch(createBranchProjection(ast), ast, staleLog).activeLeaves).toEqual(["pipeline.work"]);
		const staleReplay = explainReplay(ast, staleLog);
		expect(staleReplay.broken).toBeUndefined();
		expect(staleReplay.skipped.map((entry) => entry.seqId)).toEqual([6]);

		// The second visit's own firing does.
		const liveLog: DurableLogRecord[] = [
			...reentered,
			{ type: "state_timer", kind: "fired", state: "pipeline", anchorSeqId: 5, ...base(6, 1710) },
		];
		expect(projectBranch(createBranchProjection(ast), ast, liveLog).activeLeaves).toEqual(["timedOut"]);
	});

	it("resolves races in both directions by journal order (timer wins vs completion wins)", () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-race",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);
		const workNode = ast.states["pipeline.work"];
		if (workNode?.kind !== "state") {
			throw new Error("expected action state");
		}
		const base = (seqId: number, parentId: number | null, timestamp: number) => ({
			seqId,
			parentId,
			branchId: "main",
			timestamp,
		});
		const invokeRec: DurableLogRecord = {
			type: "state_action",
			kind: "invoke",
			actionUid: workNode.action.uid,
			sessionId: "sess-1",
			definition: workNode.action,
			...base(1, null, 1010),
		};

		// Direction 1: Timer wins, late completion is skipped and does not resume pipeline.
		const timerWinsLog: DurableLogRecord[] = [
			invokeRec,
			{ type: "state_timer", kind: "fired", state: "pipeline", anchorSeqId: 1, ...base(2, 1, 1510) },
			{
				type: "state_action",
				kind: "complete",
				actionUid: workNode.action.uid,
				event: { type: "DONE" },
				...base(3, 2, 1515),
			},
		];
		const proj1 = projectBranch(createBranchProjection(ast), ast, timerWinsLog);
		expect(proj1.activeLeaves).toEqual(["timedOut"]);
		const replay1 = explainReplay(ast, timerWinsLog);
		expect(replay1.broken).toBeUndefined();
		expect(replay1.skipped.map((s) => s.seqId)).toEqual([3]);

		// Direction 2: Completion wins, late timer firing is skipped and does not move to timedOut.
		const completeWinsLog: DurableLogRecord[] = [
			invokeRec,
			{
				type: "state_action",
				kind: "complete",
				actionUid: workNode.action.uid,
				event: { type: "DONE" },
				...base(2, 1, 1495),
			},
			{ type: "state_timer", kind: "fired", state: "pipeline", anchorSeqId: 1, ...base(3, 2, 1510) },
		];
		const proj2 = projectBranch(createBranchProjection(ast), ast, completeWinsLog);
		expect(proj2.activeLeaves).toEqual(["done"]);
		const replay2 = explainReplay(ast, completeWinsLog);
		expect(replay2.broken).toBeUndefined();
		expect(replay2.skipped.map((s) => s.seqId)).toEqual([3]);
	});
});

describe("compound.after durability, resume, replay, checkpoints, and rewind", () => {
	it("continues counting from original entry on resume before expiry, and fires immediately on resume after expiry", async () => {
		const dir = await makeTempDir();
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-resume-durability",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "draft",
						states: {
							draft: { kind: "state", action: agent("writer"), transitions: { DRAFTED: "review" } },
							review: { kind: "state", action: agent("reviewer"), transitions: { PASS: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		// Run 1: enters pipeline at t = 10_000, draft finishes, review starts, then we stop.
		let currentTime = 10_000;
		vi.spyOn(Date, "now").mockImplementation(() => currentTime);
		const store = new JsonlLogStore(join(dir, "log.jsonl"));
		await store.initializeRootBranch();

		const executor1 = new FakeAgentExecutor({
			"pipeline.draft": [{ type: "DRAFTED" }],
			"pipeline.review": [undefined],
		});

		const runtime1 = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: executor1,
			chartDir: dir,
			workDir: dir,
			now: () => currentTime,
		});
		const run1Promise = start(runtime1).catch(() => undefined);
		await waitUntil(() => executor1.starts.some((s) => s.actionUid.state === "pipeline.review"));
		await runtime1.dispose();
		await run1Promise;

		const logAfterStop = await collectHistoryRecords(store, "main");
		// The deadline is anchored on the first invoke inside the compound; no timer fact is written.
		const startedFact = logAfterStop.find((r) => r.type === "state_action" && r.kind === "invoke");
		expect(startedFact?.timestamp).toBe(10_000);
		if (startedFact === undefined) {
			throw new Error("expected an invoke record");
		}
		expect(logAfterStop.some((r) => r.type === "state_timer")).toBe(false);

		// Verify checkpoint save & restore retains compoundTimers faithfully.
		const restoredWithCheckpoint = await BranchExecution.restore({
			ast,
			branchId: "main",
			store,
			saveCheckpoint: "always",
		});
		expect(restoredWithCheckpoint.inspectionProjection().compoundTimers).toEqual({
			pipeline: { state: "pipeline", seqId: startedFact.seqId, startedAt: 10_000 },
		});

		// Fork log into two branches to test resume BEFORE and AFTER expiry independently.
		const beforeBranch = "resume-before";
		const lastRecord = logAfterStop.at(-1);
		if (lastRecord === undefined) {
			throw new Error("expected non-empty log after stop");
		}
		const headSeq = lastRecord.seqId;
		await store.createBranch(beforeBranch, headSeq);
		await store.createBranch("resume-after", headSeq);

		// Case A: Resume BEFORE expiry (at t = 10_450 -> only 50ms remaining, NOT a fresh 500ms!).
		currentTime = 10_450;
		const executorBefore = new FakeAgentExecutor({ "pipeline.review": [undefined] });
		const runtimeBefore = new ChartRuntime({
			ast,
			branchId: beforeBranch,
			logStore: store.forBranch(beforeBranch),
			agentExecutor: executorBefore,
			chartDir: dir,
			workDir: dir,
			now: () => currentTime,
		});
		const realStartBefore = performance.now();
		try {
			const resumedState = await start(runtimeBefore);
			expect(resumedState.projection.activeLeaves).toEqual(["timedOut"]);
		} finally {
			await runtimeBefore.dispose();
		}
		const elapsedBefore = performance.now() - realStartBefore;
		// Remaining time was 50ms (10_500 - 10_450), not a restarted 500ms!
		expect(elapsedBefore).toBeLessThan(300);
		const logBefore = await collectHistoryRecords(store, beforeBranch);
		expect(logBefore.filter((r) => r.type === "state_timer")).toHaveLength(1);
		expectCleanReplay(ast, logBefore);

		// Case B: Resume AFTER expiry (at t = 15_000 -> already overdue by 4500ms -> fires immediately).
		currentTime = 15_000;
		const executorAfter = new FakeAgentExecutor({ "pipeline.review": [undefined] });
		const runtimeAfter = new ChartRuntime({
			ast,
			branchId: "resume-after",
			logStore: store.forBranch("resume-after"),
			agentExecutor: executorAfter,
			chartDir: dir,
			workDir: dir,
			now: () => currentTime,
		});
		const realStartAfter = performance.now();
		try {
			const resumedState = await start(runtimeAfter);
			expect(resumedState.projection.activeLeaves).toEqual(["timedOut"]);
		} finally {
			await runtimeAfter.dispose();
		}
		expect(performance.now() - realStartAfter).toBeLessThan(200);
		const logAfter = await collectHistoryRecords(store, "resume-after");
		expect(logAfter.filter((r) => r.type === "state_timer")).toHaveLength(1);
		expectCleanReplay(ast, logAfter);
	});

	it("detects removed compound after as broken when state_timer/fired is in the log", () => {
		const withAfter = make(
			chart({
				kind: "chart",
				id: "compound-replay-broken",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);
		const withoutAfter = make(
			chart({
				kind: "chart",
				id: "compound-replay-broken",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		const workNode = withAfter.states["pipeline.work"];
		if (workNode?.kind !== "state") {
			throw new Error("expected action state");
		}
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				actionUid: workNode.action.uid,
				sessionId: "sess-1",
				definition: workNode.action,
				seqId: 1,
				parentId: null,
				branchId: "main",
				timestamp: 1000,
			},
			{
				type: "state_timer",
				kind: "fired",
				state: "pipeline",
				anchorSeqId: 1,
				seqId: 2,
				parentId: 1,
				branchId: "main",
				timestamp: 1500,
			},
		];

		expectCleanReplay(withAfter, log);
		expect(projectBranch(createBranchProjection(withAfter), withAfter, log).activeLeaves).toEqual(["timedOut"]);
		const brokenReplay = explainReplay(withoutAfter, log);
		expect(brokenReplay.broken).toMatchObject({ seqId: 2, state: "pipeline" });
		expect(brokenReplay.broken?.error).toContain("without a compound deadline");
	});

	it("supports rewind before and after entering a timed compound", async () => {
		const dir = await makeTempDir();
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-rewind",
				initial: "prep",
				states: {
					prep: { kind: "state", action: agent("prep"), transitions: { READY: "pipeline" } },
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		let clock = 2000;
		vi.spyOn(Date, "now").mockImplementation(() => {
			clock += 10;
			return clock;
		});
		const store = new JsonlLogStore(join(dir, "rewind.jsonl"));
		await store.initializeRootBranch();
		const executor = new FakeAgentExecutor({
			prep: [{ type: "READY" }],
			"pipeline.work": [{ type: "DONE" }],
		});

		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: store,
			agentExecutor: executor,
			chartDir: dir,
			workDir: dir,
			now: () => clock,
		});
		try {
			await start(runtime);
		} finally {
			await runtime.dispose();
		}

		const beforeMatch = await findRewindMatch(store, { branchId: "main", state: "pipeline", mode: "before" }, ast);
		const afterMatch = await findRewindMatch(store, { branchId: "main", state: "pipeline", mode: "after" }, ast);

		if (beforeMatch.targetHeadSeqId === null || afterMatch.targetHeadSeqId === null) {
			throw new Error("expected concrete rewind targets");
		}
		await store.createBranch("before-group", beforeMatch.targetHeadSeqId);
		await store.createBranch("after-group", afterMatch.targetHeadSeqId);

		const beforeExec = await BranchExecution.restore({ ast, branchId: "before-group", store });
		const afterExec = await BranchExecution.restore({ ast, branchId: "after-group", store });

		// Before entering pipeline: no compound timer recorded yet.
		expect(beforeExec.inspectionProjection().compoundTimers).toEqual({});
		// Immediately after entering pipeline: compound timer is armed at original entry record.
		expect(afterExec.inspectionProjection().compoundTimers.pipeline).toMatchObject({
			state: "pipeline",
			seqId: afterMatch.recordSeqId,
		});
	});
});

describe("compound.after nesting", () => {
	it("runs compound after and child action after together and lets the earlier one win", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-and-action-after",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: {
								kind: "state",
								action: agent("worker"),
								after: { delayMs: 200, target: "fallback" },
								transitions: { DONE: "finished" },
							},
							fallback: {
								kind: "state",
								action: agent("fallback-worker"),
								transitions: { RECOVERED: "finished" },
							},
							finished: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "groupTimedOut" },
					}),
					groupTimedOut: final(),
					done: final(),
				},
			}),
		);

		// Case 1: Child action after (200ms) fires first -> moves to fallback inside pipeline, compound timer keeps running -> finishes cleanly.
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const timers: TimerEffect[] = [];
			const recorded: DurableLogRecord[] = [];
			const runtime = new MockRuntime({
				ast,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							timers.push(effect);
							if ("actionUid" in effect && effect.actionUid.state === "pipeline.work") {
								events.push({ kind: "timer", effectId: effect.id });
							}
						} else if (effect.kind === "agent" && effect.actionUid.state === "pipeline.fallback") {
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "RECOVERED" } },
							});
						}
					}
				},
			});
			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["done"]);
			expect(timers).toHaveLength(2);
			expectCleanReplay(ast, recorded);
		}

		// Case 2: Compound after fires before child action after -> exits whole compound to groupTimedOut.
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const cancels: CancelEffect[] = [];
			const recorded: DurableLogRecord[] = [];
			let compoundTimerId: string | undefined;
			const runtime = new MockRuntime({
				ast,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							if ("state" in effect && effect.state === "pipeline") {
								compoundTimerId = effect.id;
							} else if ("actionUid" in effect && compoundTimerId !== undefined) {
								// Both timers armed; fire compound timer first!
								events.push({ kind: "timer", effectId: compoundTimerId });
							}
						} else if (effect.kind === "cancel") {
							cancels.push(effect);
						}
					}
				},
			});
			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["groupTimedOut"]);
			expect(cancels.map((c) => c.actionUid.state)).toEqual(["pipeline.work"]);
			expectCleanReplay(ast, recorded);
		}
	});

	it("supports nested compound after inside outer compound after (inner exit keeps outer; outer exit clears both)", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "nested-compound-after",
				initial: "outer",
				states: {
					outer: compound({
						initial: "inner",
						states: {
							inner: compound({
								initial: "step",
								states: {
									step: { kind: "state", action: agent("step-worker"), transitions: { DONE: "innerDone" } },
									innerDone: final(),
								},
								onDone: "afterInner",
								after: { delayMs: 200, target: "innerTimedOut" },
							}),
							innerTimedOut: {
								kind: "state",
								action: agent("recovery-worker"),
								transitions: { RECOVERED: "outerDone" },
							},
							afterInner: final(),
							outerDone: final(),
						},
						onDone: "done",
						after: { delayMs: 500, target: "outerTimedOut" },
					}),
					outerTimedOut: final(),
					done: final(),
				},
			}),
		);

		// Inner fires -> exits inner to outer.innerTimedOut, outer timer stays intact, then outer fires!
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const timers: TimerEffect[] = [];
			const recorded: DurableLogRecord[] = [];
			let outerTimerId: string | undefined;

			const runtime = new MockRuntime({
				ast,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							timers.push(effect);
							if ("state" in effect && effect.state === "outer") {
								outerTimerId = effect.id;
							} else if ("state" in effect && effect.state === "outer.inner") {
								events.push({ kind: "timer", effectId: effect.id });
							}
						} else if (effect.kind === "agent" && effect.actionUid.state === "outer.innerTimedOut") {
							// Outer timer is STILL alive from original entry; fire it now.
							if (outerTimerId !== undefined) {
								events.push({ kind: "timer", effectId: outerTimerId });
							}
						}
					}
				},
			});

			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["outerTimedOut"]);
			expect(finalState.projection.compoundTimers).toEqual({});
			expect(timers.filter((t) => "state" in t && t.state === "outer")).toHaveLength(1);
			expect(timers.filter((t) => "state" in t && t.state === "outer.inner")).toHaveLength(1);
			expectCleanReplay(ast, recorded);
		}

		// Outer fires directly while inside inner -> clears BOTH outer and outer.inner timers.
		{
			const stamper = makeStamper(1000, 10);
			const events: MachineEvent[] = [];
			const recorded: DurableLogRecord[] = [];
			let outerTimerId: string | undefined;
			let innerTimerId: string | undefined;

			const runtime = new MockRuntime({
				ast,
				events,
				onRunEffects(effects) {
					for (const effect of effects) {
						if (effect.kind === "durable_records") {
							const stamped = stamper.stamp(effect.records, effect.id);
							recorded.push(...stamped.records);
							events.push(stamped.event);
						} else if (effect.kind === "timer") {
							if ("state" in effect && effect.state === "outer") {
								outerTimerId = effect.id;
							}
							if ("state" in effect && effect.state === "outer.inner") {
								innerTimerId = effect.id;
								if (outerTimerId !== undefined) {
									events.push({ kind: "timer", effectId: outerTimerId });
								}
							}
						}
					}
				},
			});

			const finalState = await loop(runtime);
			expect(finalState.projection.activeLeaves).toEqual(["outerTimedOut"]);
			expect(finalState.projection.compoundTimers).toEqual({});
			expect(innerTimerId).toBeDefined();
			expectCleanReplay(ast, recorded);
		}
	});

	it("supports compound after inside a map (per-instance timers and concurrency gating)", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-in-map",
				initial: "items",
				states: {
					items: map({
						over: arg("items"),
						concurrency: 1,
						initial: "group",
						states: {
							group: compound({
								initial: "work",
								states: {
									work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
									finished: final(),
								},
								onDone: "itemDone",
								after: { delayMs: 200, target: "itemTimedOut" },
							}),
							itemTimedOut: final(),
							itemDone: final(),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 10);
		const events: MachineEvent[] = [];
		const startedOrder: string[] = [];
		const recorded: DurableLogRecord[] = [];
		const timersByState = new Map<string, string>();

		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "timer" && "state" in effect) {
						startedOrder.push(effect.state);
						timersByState.set(effect.state, effect.id);
					} else if (effect.kind === "agent") {
						if (effect.actionUid.state === "items#0.group.work") {
							// With concurrency: 1, instance #1's compound timer must NOT have started yet!
							expect(startedOrder).toEqual(["items#0.group"]);
							// Time out instance #0.
							const timer0 = timersByState.get("items#0.group");
							if (timer0 !== undefined) {
								events.push({ kind: "timer", effectId: timer0 });
							}
						} else if (effect.actionUid.state === "items#1.group.work") {
							// Complete instance #1 normally via onDone.
							events.push({
								kind: "agent",
								effectId: effect.id,
								outcome: { kind: "completed", event: { type: "DONE" } },
							});
						}
					}
				}
			},
		});

		const finalState = await start(runtime, { items: ["first", "second"] });
		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(startedOrder).toEqual(["items#0.group", "items#1.group"]);
		expect(finalState.projection.compoundTimers).toEqual({});
		expectCleanReplay(ast, recorded);
	});

	it("supports a timed compound nested inside a parallel region without disturbing sibling regions", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-in-parallel-region",
				initial: "fanout",
				states: {
					fanout: parallel({
						states: {
							a: compound({
								initial: "scoped",
								states: {
									scoped: compound({
										initial: "work",
										states: {
											work: { kind: "state", action: agent("worker-a"), transitions: { DONE: "innerDone" } },
											innerDone: final(),
										},
										onDone: "regionDone",
										after: { delayMs: 100, target: "regionFallback" },
									}),
									regionFallback: final(),
									regionDone: final(),
								},
							}),
							b: compound({
								initial: "work",
								states: {
									work: { kind: "state", action: agent("worker-b"), transitions: { DONE: "regionDone" } },
									regionDone: final(),
								},
							}),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 10);
		const events: MachineEvent[] = [];
		const cancels: CancelEffect[] = [];
		const recorded: DurableLogRecord[] = [];
		let bEffectId: string | undefined;

		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "timer" && "state" in effect && effect.state === "fanout.a.scoped") {
						events.push({ kind: "timer", effectId: effect.id });
					} else if (effect.kind === "cancel") {
						cancels.push(effect);
						if (bEffectId !== undefined) {
							events.push({
								kind: "agent",
								effectId: bEffectId,
								outcome: { kind: "completed", event: { type: "DONE" } },
							});
						}
					} else if (effect.kind === "agent" && effect.actionUid.state === "fanout.b.work") {
						bEffectId = effect.id;
					}
				}
			},
		});

		const finalState = await loop(runtime);
		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(cancels.map((c) => c.actionUid.state)).toEqual(["fanout.a.scoped.work"]);
		expectCleanReplay(ast, recorded);
	});
});

describe("compound.after agent events, inspector, source, graph, typed refs, and backward compatibility", () => {
	it("does not expose compound after in allowedEvents, allowedEventsForAction, or AgentEffect.events", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-after-events",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { STEP_OK: "finished" } },
							finished: final(),
						},
						transitions: { ESCALATE: "escalated" },
						onDone: "done",
						after: { delayMs: 500, target: "timedOut" },
					}),
					escalated: final(),
					timedOut: final(),
					done: final(),
				},
			}),
		);

		expect(allowedEvents(ast, "pipeline.work")).toEqual(["STEP_OK", "ESCALATE"]);
		expect(allowedEventsForAction(ast, "pipeline.work")).toEqual(["STEP_OK", "ESCALATE"]);

		const stamper = makeStamper(1000, 10);
		const events: MachineEvent[] = [];
		const seenAgentEffects: AgentEffect[] = [];
		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						events.push(stamper.stamp(effect.records, effect.id).event);
					} else if (effect.kind === "agent") {
						seenAgentEffects.push(effect);
						events.push({
							kind: "agent",
							effectId: effect.id,
							outcome: { kind: "completed", event: { type: "STEP_OK" } },
						});
					}
				}
			},
		});
		await loop(runtime);
		expect(seenAgentEffects).toHaveLength(1);
		expect(seenAgentEffects[0]?.events).toEqual(["STEP_OK", "ESCALATE"]);
	});

	it("renders compound after in source, inspect AST, graph edges, runtime adapter, and typed refs()", () => {
		const { chart: typedChart } = refs<Record<string, never>, Record<string, never>>();
		const def = typedChart({
			kind: "chart",
			id: "compound-after-ui",
			initial: "pipeline",
			states: {
				pipeline: compound({
					initial: "work",
					states: {
						work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
						finished: final(),
					},
					onDone: "done",
					after: { delayMs: 500, target: "timedOut" },
				}),
				timedOut: final(),
				done: final(),
			},
		});

		const ast = make(def);

		// Source rendering
		const fullSource = hyperchartSource(ast);
		const stateSources = hyperchartStateSources(ast);
		expect(fullSource).toMatch(/after:\s*\{\s*delayMs:\s*500,\s*target:\s*"timedOut",?\s*\}/);
		expect(stateSources.pipeline).toMatch(/after:\s*\{\s*delayMs:\s*500,\s*target:\s*"timedOut",?\s*\}/);

		// Static inspection & Graph edges
		const inspected = inspectChartAst(ast);
		const pipelineInspect = inspected.states.find((s) => s.id === "pipeline");
		expect(pipelineInspect?.transitions).toContainEqual({ event: "after:500ms", target: "timedOut" });

		const staticRun = hyperchartRunFromInspectResult(inspected);
		const visibleIds = new Set(staticRun.states.map((s) => s.id));
		const graph = graphInput(staticRun, visibleIds);
		expect(graph.transitionEdges).toContainEqual({
			source: "pipeline",
			target: "timedOut",
			labels: ["after:500ms"],
		});

		// Runtime adapter marks cancelled descendant visit as timed_out
		const workNode = ast.states["pipeline.work"];
		if (workNode?.kind !== "state") {
			throw new Error("expected action state");
		}
		const log: DurableLogRecord[] = [
			{
				type: "state_action",
				kind: "invoke",
				actionUid: workNode.action.uid,
				sessionId: "sess-1",
				definition: workNode.action,
				seqId: 1,
				parentId: null,
				branchId: "main",
				timestamp: 1010,
			},
			{
				type: "state_timer",
				kind: "fired",
				state: "pipeline",
				anchorSeqId: 1,
				seqId: 2,
				parentId: 1,
				branchId: "main",
				timestamp: 1510,
			},
		];
		const runtimeRun = hyperchartRunFromRuntime(inspected, ast, log, {
			runId: "run-1",
			branchId: "main",
			status: "completed",
		});
		const workInfo = runtimeRun.states.find((s) => s.id === "pipeline.work");
		expect(workInfo?.visitHistory?.[0]).toMatchObject({
			status: "cancelled",
			endedReason: "timed_out",
			endedAt: 1510,
		});

		// TUI run view formats state_timer records cleanly
		const tuiView = buildRunView(ast, log, 2000);
		expect(tuiView.tail.map((entry) => entry.text)).toEqual(["invoke pipeline.work", "timer pipeline"]);
	});

	it("preserves backward compatibility: compounds without after emit no state_timer facts", async () => {
		const ast = make(
			chart({
				kind: "chart",
				id: "compound-without-after",
				initial: "pipeline",
				states: {
					pipeline: compound({
						initial: "work",
						states: {
							work: { kind: "state", action: agent("worker"), transitions: { DONE: "finished" } },
							finished: final(),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);

		const stamper = makeStamper(1000, 10);
		const events: MachineEvent[] = [];
		const recorded: DurableLogRecord[] = [];
		const runtime = new MockRuntime({
			ast,
			events,
			onRunEffects(effects) {
				for (const effect of effects) {
					if (effect.kind === "durable_records") {
						const stamped = stamper.stamp(effect.records, effect.id);
						recorded.push(...stamped.records);
						events.push(stamped.event);
					} else if (effect.kind === "agent") {
						events.push({
							kind: "agent",
							effectId: effect.id,
							outcome: { kind: "completed", event: { type: "DONE" } },
						});
					}
				}
			},
		});

		const finalState = await loop(runtime);
		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(recorded.filter((r) => r.type === "state_timer")).toEqual([]);
		expect(recorded.map((r) => (r.type === "state_action" ? r.kind : r.type))).toEqual(["invoke", "complete"]);
		expectCleanReplay(ast, recorded);
	});
});
