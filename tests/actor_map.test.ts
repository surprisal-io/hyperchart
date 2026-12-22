import assert from "node:assert/strict";
import { describe, expect, it } from "vitest";
import {
	actor,
	actorInput,
	actorKey,
	actorMap,
	agent,
	arg,
	broadcast,
	call,
	callAll,
	chart,
	compound,
	createBranchProjection,
	event,
	explainReplay,
	final,
	hyperchartSource,
	input,
	inspectChartAst,
	item,
	json,
	key,
	map,
	message,
	messageInput,
	normalizeChartConfig,
	projectBranch,
	protocol,
	receive,
	refs,
	reply,
	result,
	self,
	send,
	t,
	z,
	type AgentEffect,
	type DurableLogRecord,
	type Effect,
	type MachineEvent,
	type Runtime,
} from "../packages/hyperchart/src/index.js";
import { hyperchartRunFromInspectResult, hyperchartRunFromRuntime } from "../packages/hyperchart/src/host/adapters.js";
import { overviewOnly } from "../packages/hyperchart/src/inspect/run_inspect.js";
import { createAsyncQueue } from "../packages/hyperchart/src/utils/async_queue.js";
import { loop } from "./helpers/execution.js";

function parsed(input: unknown) {
	const result = normalizeChartConfig(input);
	assert(result.ok, result.diagnostics.map((entry) => `${entry.code}: ${entry.message}`).join("\n"));
	return result.ast;
}

class ActorMapRuntime implements Runtime {
	readonly branchId = "main";
	readonly records: DurableLogRecord[] = [];
	readonly effects: Effect[] = [];
	readonly dispatchedAgents: AgentEffect[] = [];
	readonly queue = createAsyncQueue<MachineEvent>();
	private readonly initialArgs: Readonly<Record<string, unknown>>;

	constructor(
		readonly ast: ReturnType<typeof parsed>,
		args: Readonly<Record<string, unknown>>,
		private readonly onAgent: (
			effect: AgentEffect,
		) => { type: string; output?: unknown } | Promise<{ type: string; output?: unknown }>,
		private readonly options: { failBroadcast?: string } = {},
	) {
		this.initialArgs = args;
	}

	async runEffects(effects: Effect[]): Promise<void> {
		this.effects.push(...effects);
		for (const effect of effects) {
			if (effect.kind === "durable_records") {
				let seqId = this.records.at(-1)?.seqId ?? 0;
				let parentId = seqId === 0 ? null : seqId;
				const records = effect.records.map((draft) => {
					const record = {
						...draft,
						seqId: ++seqId,
						parentId,
						branchId: this.branchId,
						timestamp: Date.now(),
					} as DurableLogRecord;
					parentId = record.seqId;
					return record;
				});
				this.records.push(...records);
				this.queue.send({ kind: "durable_records_added", effectId: effect.id, records });
			} else if (effect.kind === "actor_create") {
				this.queue.send({ kind: "actor_effect", effectId: effect.id, operation: "create", ok: true });
			} else if (effect.kind === "actor_enqueue") {
				this.queue.send({ kind: "actor_effect", effectId: effect.id, operation: "enqueue", ok: true });
			} else if (effect.kind === "actor_broadcast") {
				this.queue.send({
					kind: "actor_effect",
					effectId: effect.id,
					operation: "broadcast",
					ok: this.options.failBroadcast === undefined,
					...(this.options.failBroadcast === undefined ? {} : { error: this.options.failBroadcast }),
				});
			} else if (effect.kind === "actor_reply") {
				this.queue.send({ kind: "actor_effect", effectId: effect.id, operation: "reply", ok: true });
			} else if (effect.kind === "agent") {
				this.dispatchedAgents.push(effect);
				const result = this.onAgent(effect);
				if (result instanceof Promise) {
					void result.then((event) => {
						this.queue.send({
							kind: "agent",
							effectId: effect.id,
							outcome: { kind: "completed", event },
						});
					});
				} else {
					this.queue.send({
						kind: "agent",
						effectId: effect.id,
						outcome: { kind: "completed", event: result },
					});
				}
			}
		}
	}

	eventsQueue() {
		return this.queue;
	}

	async loadAst() {
		return this.ast;
	}

	async loadProjection() {
		const logs = await this.loadLogs();
		return projectBranch(createBranchProjection(this.ast), this.ast, logs);
	}

	async loadLogs(): Promise<DurableLogRecord[]> {
		if (this.records.length === 0) {
			this.records.push({
				type: "args",
				args: this.initialArgs,
				seqId: 1,
				parentId: null,
				branchId: this.branchId,
				timestamp: Date.now(),
			} as DurableLogRecord);
		}
		return [...this.records];
	}

	async loadCheckpoint() {
		return undefined;
	}

	async saveCheckpoint() {}
}

describe("actorMap and parametrized agent()", () => {
	it("spawns dynamic per-key actors with distinct agent/model, supports dynamic peer DM, self-send, and clean replay", async () => {
		const ParticipantConfig = z.object({
			agent: z.string(),
			model: z.string(),
			thinking: z.string().optional(),
		});
		const InboxPayload = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("start"), topic: z.string() }),
			z.object({ kind: z.literal("tick") }),
			z.object({ kind: z.literal("dm"), from: z.string(), text: z.string() }),
		]);
		const ParticipantProtocol = protocol({
			INBOX: message({ input: InboxPayload }),
			SYNC: message({ input: z.object({}), reply: z.object({ actor: z.string() }) }),
		});

		const r = refs({
			args: {
				topic: "" as string,
				participants: {} as Record<string, z.infer<typeof ParticipantConfig>>,
			},
			actors: {
				participants: ParticipantProtocol,
			},
		});
		const participantsRef = r.actorRef("participants");

		const WorkReply = z.object({
			dmTo: z.string().optional(),
			dmText: z.string().optional(),
		});

		const Participant = actor({
			input: ParticipantConfig,
			protocol: ParticipantProtocol,
			initial: "idle",
			states: {
				idle: receive({ on: { INBOX: "work", SYNC: "sync_reply" } }),
				work: {
					kind: "state",
					action: agent(actorInput("agent"), {
						model: actorInput("model"),
						thinking: actorInput("thinking"),
						task: t`Actor ${actorKey()} received ${messageInput("INBOX", "kind")}`,
						reply: WorkReply,
						reentry: {
							resume: t`Actor ${actorKey()} next message: ${messageInput("INBOX", "kind")}`,
						},
					}),
					transitions: {
						SEND_DM: "send_dm",
						TICK_SELF: "tick_self",
						IDLE: "done_inbox",
					},
				},
				send_dm: send({
					to: participantsRef,
					key: result("work", "dmTo"),
					event: "INBOX",
					input: {
						kind: "dm" as const,
						from: actorKey(),
						text: result("work", "dmText"),
					},
					target: "done_inbox",
				}),
				tick_self: send({
					to: self(),
					event: "INBOX",
					input: { kind: "tick" as const },
					target: "done_inbox",
				}),
				done_inbox: reply({ target: "idle" }),
				sync_reply: reply({ target: "idle", output: { actor: actorKey() } }),
			},
		});

		const ast = parsed(
			r.chart({
				kind: "chart",
				id: "brainstorm-dynamic",
				actors: {
					participants: actorMap(Participant)(r.arg("participants")),
				},
				initial: "kickoff",
				states: {
					kickoff: map({
						over: r.arg("participants"),
						initial: "send_start",
						onDone: "sync_all",
						states: {
							send_start: send({
								to: participantsRef,
								key: key(),
								event: "INBOX",
								input: { kind: "start" as const, topic: r.arg("topic") },
								target: "sent",
							}),
							sent: final(),
						},
					}),
					sync_all: map({
						over: r.arg("participants"),
						initial: "sync_one",
						onDone: "sync_replies",
						states: {
							sync_one: call({
								to: participantsRef,
								key: key(),
								event: "SYNC",
								input: {},
								target: "synced",
							}),
							synced: final(),
						},
					}),
					sync_replies: map({
						over: r.arg("participants"),
						initial: "sync_one",
						onDone: "done",
						states: {
							sync_one: call({
								to: participantsRef,
								key: key(),
								event: "SYNC",
								input: {},
								target: "synced",
							}),
							synced: final(),
						},
					}),
					done: final(),
				},
			}),
		);

		const seenCalls: Array<{
			state: string;
			agent: string;
			model?: string;
			thinking?: string;
			task?: string;
			resumed: boolean;
		}> = [];
		const counts = new Map<string, number>();

		const runtime = new ActorMapRuntime(
			ast,
			{
				topic: "fractal-sql-viewer",
				participants: {
					architect: { agent: "delegate-arch", model: "claude-opus-5-5", thinking: "high" },
					skeptic: { agent: "delegate-skeptic", model: "gpt-5.5", thinking: "medium" },
					designer: { agent: "delegate-design", model: "gemini-4-neon" },
				},
			},
			(effect) => {
				const statePath = effect.actionUid.state;
				const n = (counts.get(statePath) ?? 0) + 1;
				counts.set(statePath, n);
				seenCalls.push({
					state: statePath,
					agent: effect.action.name,
					...(effect.action.model === undefined ? {} : { model: effect.action.model }),
					...(effect.action.thinking === undefined ? {} : { thinking: effect.action.thinking }),
					...(effect.task === undefined ? {} : { task: effect.task }),
					resumed: effect.resume !== undefined,
				});

				if (statePath === "@participants#architect.work" && n === 1) {
					return { type: "SEND_DM", output: { dmTo: "skeptic", dmText: "Thoughts on fractal zoom?" } };
				}
				if (statePath === "@participants#skeptic.work" && n === 2) {
					// Answering the DM from architect
					return { type: "SEND_DM", output: { dmTo: "architect", dmText: "Use CTE cards + popover." } };
				}
				if (statePath === "@participants#designer.work" && n === 1) {
					return { type: "TICK_SELF", output: {} };
				}
				return { type: "IDLE", output: {} };
			},
		);

		const finished = await loop(runtime);
		if (finished.projection.failure) {
			throw new Error(`Unexpected failure: ${JSON.stringify(finished.projection.failure)}`);
		}
		expect(finished.projection.activeLeaves).toEqual(["done"]);

		// Distinct resolved agent/model/thinking per dynamic actor
		expect(seenCalls.find((c) => c.state === "@participants#architect.work" && !c.resumed)).toMatchObject({
			agent: "delegate-arch",
			model: "claude-opus-5-5",
			thinking: "high",
			task: "Actor architect received start",
		});
		expect(seenCalls.find((c) => c.state === "@participants#skeptic.work" && !c.resumed)).toMatchObject({
			agent: "delegate-skeptic",
			model: "gpt-5.5",
			thinking: "medium",
			task: "Actor skeptic received start",
		});
		expect(seenCalls.find((c) => c.state === "@participants#designer.work" && !c.resumed)).toMatchObject({
			agent: "delegate-design",
			model: "gemini-4-neon",
			task: "Actor designer received start",
		});
		// Second invocation on skeptic/architect/designer resumed the same session
		expect(seenCalls.filter((c) => c.state === "@participants#skeptic.work")).toHaveLength(2);
		expect(seenCalls.filter((c) => c.state === "@participants#architect.work")).toHaveLength(2);
		expect(seenCalls.filter((c) => c.state === "@participants#designer.work")).toHaveLength(2);
		expect(seenCalls.some((c) => c.state === "@participants#skeptic.work" && c.resumed)).toBe(true);
		expect(seenCalls.some((c) => c.state === "@participants#designer.work" && c.resumed)).toBe(true);

		// Clean journal replay and zero stale/broken records
		const skipped: unknown[] = [];
		const replayed = projectBranch(createBranchProjection(ast), ast, runtime.records, [], skipped as never);
		expect(skipped).toEqual([]);
		expect(replayed.activeLeaves).toEqual(["done"]);
		const replayInfo = explainReplay(ast, runtime.records);
		expect(replayInfo.broken).toBeUndefined();
		expect(replayInfo.stale).toEqual([]);
		expect(replayInfo.skipped).toEqual([]);

		// Source generation and AST inspection work cleanly
		const source = hyperchartSource(ast);
		expect(source).toContain("actorMap(");
		expect(source).toContain("actorKey()");
		const inspected = inspectChartAst(ast);
		expect(inspected.actorDeclarations?.find((d) => d.declarationPath === "@participants")?.kind).toBe("actorMap");
		const staticParticipantWork = inspected.states.find((state) => state.id === "@participants.work");
		expect(staticParticipantWork?.model).toBe('{actorInput("model")}');
		expect(staticParticipantWork?.resolvedModel).toBeUndefined();
		expect(staticParticipantWork?.refs?.map((ref) => ref.preview)).toEqual(
			expect.arrayContaining(['actorInput("agent")', 'actorInput("model")', 'actorInput("thinking")']),
		);

		// The runtime Inspector projection targets the member each message actually reached.
		const run = hyperchartRunFromRuntime(inspected, ast, runtime.records);
		const stateById = new Map(run.states.map((state) => [state.id, state]));
		for (const member of ["architect", "skeptic", "designer"]) {
			expect(stateById.get(`kickoff#${member}.send_start`)?.actorMessageLink?.to).toBe(`@participants#${member}`);
			expect(stateById.get(`sync_all#${member}.sync_one`)?.actorMessageLink?.to).toBe(`@participants#${member}`);
		}
		expect(stateById.get("@participants#architect.send_dm")?.actorMessageLink).toMatchObject({
			to: "@participants#skeptic",
			key: "skeptic",
		});
		expect(stateById.get("@participants#architect.send_dm")?.taskPreview).toBe("INBOX → @participants#skeptic");
		expect(stateById.get("@participants#skeptic.send_dm")?.actorMessageLink?.to).toBe("@participants#architect");
		expect(stateById.get("@participants#designer.tick_self")?.actorMessageLink).toMatchObject({
			to: "@participants#designer",
			self: true,
		});
		for (const state of run.states.filter((candidate) => candidate.actorMessageLink !== undefined)) {
			if (state.status !== "pending") {
				expect(stateById.has(state.actorMessageLink?.to ?? "")).toBe(true);
			}
		}

		// Every agent visit records the agent, model, and thinking resolved for it,
		// and runtime state overlay preserves them even after overviewOnly strips visitHistory.
		expect(stateById.get("@participants#architect.work")?.visitHistory?.[0]?.invocation).toMatchObject({
			kind: "agent",
			agent: "delegate-arch",
			model: "claude-opus-5-5",
			thinking: "high",
		});
		expect(stateById.get("@participants#architect.work")).toMatchObject({
			agent: "delegate-arch",
			model: "claude-opus-5-5",
			resolvedModel: "claude-opus-5-5",
			thinking: "high",
		});
		expect(stateById.get("@participants#designer.work")?.visitHistory?.[0]?.invocation).toMatchObject({
			kind: "agent",
			agent: "delegate-design",
			model: "gemini-4-neon",
		});
		expect(stateById.get("@participants#designer.work")).toMatchObject({
			agent: "delegate-design",
			model: "gemini-4-neon",
			resolvedModel: "gemini-4-neon",
		});
		expect(stateById.get("@participants#designer.work")?.thinking).toBeUndefined();

		const bounded = overviewOnly(run, finished.projection);
		const boundedArchWork = bounded.states.find((state) => state.id === "@participants#architect.work");
		expect(boundedArchWork?.visitHistory).toBeUndefined();
		expect(boundedArchWork).toMatchObject({
			agent: "delegate-arch",
			model: "claude-opus-5-5",
			resolvedModel: "claude-opus-5-5",
			thinking: "high",
		});
	});

	it("fails fast when a dynamic send targets an unknown actorMap key", async () => {
		const P = protocol({ PING: message({ input: z.object({}) }) });
		const Worker = actor({
			input: z.object({ role: z.string() }),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "ack" } }),
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const ast = parsed(
			chart({
				kind: "chart",
				id: "unknown-key-chart",
				actors: { team },
				initial: "ping_missing",
				states: {
					ping_missing: send({
						to: team,
						key: "ghost",
						event: "PING",
						input: {},
						target: "done",
					}),
					done: final(),
				},
			}),
		);

		const runtime = new ActorMapRuntime(ast, { team: { alpha: { role: "a" } } }, () => ({ type: "DONE" }));
		const finished = await loop(runtime);
		expect(finished.projection.failure).toBeDefined();
		expect(String(finished.projection.failure?.error)).toContain("unknown key 'ghost'");
	});

	it("reports static diagnostics for missing/unexpected actorMap keys and misplaced actorKey()", () => {
		const P = protocol({ PING: message({ input: z.object({}) }) });
		const Worker = actor({
			input: z.object({}),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "ack" } }),
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const missingKey = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "missing-key",
				actors: { team },
				initial: "go",
				states: {
					go: send({ to: team, event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);
		expect(missingKey.ok).toBe(false);
		if (!missingKey.ok) {
			expect(missingKey.diagnostics.some((d) => d.code === "ACTOR_MAP_KEY_REQUIRED")).toBe(true);
		}

		const single = Worker({});
		const unexpectedKey = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "unexpected-key",
				actors: { single },
				initial: "go",
				states: {
					go: send({ to: single, key: "a", event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);
		expect(unexpectedKey.ok).toBe(false);
		if (!unexpectedKey.ok) {
			expect(unexpectedKey.diagnostics.some((d) => d.code === "UNEXPECTED_ACTOR_KEY")).toBe(true);
		}

		const BadWorker = actor({
			input: z.object({}),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "work" } }),
				work: {
					kind: "state",
					action: agent("a", { task: t`key is ${actorKey()}` }),
					transitions: { DONE: "ack" },
				},
				ack: reply({ target: "idle" }),
			},
		});
		const badSingle = BadWorker({});
		const keyOutsideMap = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "key-outside-map",
				actors: { badSingle },
				initial: "go",
				states: {
					go: send({ to: badSingle, event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);
		expect(keyOutsideMap.ok).toBe(false);
		if (!keyOutsideMap.ok) {
			expect(keyOutsideMap.diagnostics.some((d) => d.code === "ACTOR_KEY_OUTSIDE_MAP")).toBe(true);
		}
	});

	it("drains sibling actors in a compound scope until all are quiescent (peer-to-peer DMs without SYNC)", async () => {
		const ParticipantConfig = z.object({
			agent: z.string(),
			model: z.string().optional(),
		});
		const InboxMsg = z.discriminatedUnion("kind", [
			z.object({ kind: z.literal("start"), topic: z.string() }),
			z.object({ kind: z.literal("dm"), from: z.string(), text: z.string() }),
			z.object({ kind: z.literal("tick") }),
		]);
		const ParticipantProtocol = protocol({
			INBOX: message({ input: InboxMsg }),
		});
		const DmOut = z.object({ dmTo: z.string(), dmText: z.string() });
		const EmptyOut = z.object({});

		const r = refs<
			{ topic: string; participants: Record<string, z.infer<typeof ParticipantConfig>> },
			Record<string, never>,
			Record<string, never>,
			{ "discussion.kickoff": z.infer<typeof ParticipantConfig> },
			Record<string, never>,
			{ participants: typeof ParticipantProtocol }
		>();
		const participantsRef = r.actorRef("participants");

		const Participant = actor({
			input: ParticipantConfig,
			protocol: ParticipantProtocol,
			initial: "idle",
			states: {
				idle: receive({
					on: {
						INBOX: "work",
					},
				}),
				work: {
					kind: "state",
					reentry: { resume: "same_session" },
					action: agent(actorInput("agent"), {
						model: actorInput("model"),
						task: t`Actor ${actorKey()} received ${messageInput("INBOX", "kind")}`,
					}),
					transitions: {
						SEND_DM: { target: "send_dm", payload: DmOut },
						TICK_SELF: { target: "tick_self", payload: EmptyOut },
						IDLE: { target: "done_inbox", payload: EmptyOut },
					},
				},
				send_dm: send({
					to: participantsRef,
					key: result("work", "dmTo"),
					event: "INBOX",
					input: {
						kind: "dm" as const,
						from: actorKey(),
						text: result("work", "dmText"),
					},
					target: "done_inbox",
				}),
				tick_self: send({
					to: self(),
					event: "INBOX",
					input: { kind: "tick" as const },
					target: "done_inbox",
				}),
				done_inbox: reply({ target: "idle" }),
			},
		});

		const ast = parsed(
			r.chart({
				kind: "chart",
				id: "brainstorm-scope-drain",
				initial: "discussion",
				states: {
					discussion: compound({
						actors: {
							participants: actorMap(Participant)(r.arg("participants")),
						},
						initial: "kickoff",
						onDone: "synthesize",
						states: {
							kickoff: map({
								over: r.arg("participants"),
								initial: "send_start",
								onDone: "done",
								states: {
									send_start: send({
										to: participantsRef,
										key: key(),
										event: "INBOX",
										input: { kind: "start" as const, topic: r.arg("topic") },
										target: "sent",
									}),
									sent: final(),
								},
							}),
							done: final(),
						},
					}),
					synthesize: {
						kind: "state",
						action: agent("synthesizer", { task: "Synthesize" }),
						transitions: {
							DONE: "done",
						},
					},
					done: final(),
				},
			}),
		);

		const counts = new Map<string, number>();
		const transcript: string[] = [];
		let releaseSkepticDm!: () => void;
		const skepticHold = new Promise<void>((resolve) => {
			releaseSkepticDm = resolve;
		});

		const runtime = new ActorMapRuntime(
			ast,
			{
				topic: "scope-wide-drain",
				participants: {
					architect: { agent: "a", model: "m-arch" },
					skeptic: { agent: "s", model: "m-skeptic" },
					designer: { agent: "d", model: "m-design" },
				},
			},
			async (effect) => {
				const statePath = effect.actionUid.state;
				const n = (counts.get(statePath) ?? 0) + 1;
				counts.set(statePath, n);
				transcript.push(`${statePath}#${n}`);

				// architect finishes first and goes quiescent while skeptic is still busy,
				// then releases skeptic to DM architect back during scope drain.
				if (statePath === "discussion.@participants#architect.work" && n === 1) {
					setTimeout(() => releaseSkepticDm(), 15);
					return { type: "SEND_DM", output: { dmTo: "skeptic", dmText: "ping" } };
				}
				if (statePath === "discussion.@participants#skeptic.work" && n === 2) {
					await skepticHold;
					return { type: "SEND_DM", output: { dmTo: "architect", dmText: "pong" } };
				}
				if (statePath === "discussion.@participants#designer.work" && n === 1) {
					return { type: "TICK_SELF", output: {} };
				}
				if (statePath === "synthesize") {
					return { type: "DONE" };
				}
				return { type: "IDLE", output: {} };
			},
		);

		const finished = await loop(runtime);
		if (finished.projection.failure) {
			throw new Error(`Unexpected failure: ${JSON.stringify(finished.projection.failure)}`);
		}
		expect(finished.projection.activeLeaves).toEqual(["done"]);

		// Every participant handled its full peer-to-peer / self-tick sequence during built-in drain.
		expect(counts.get("discussion.@participants#architect.work")).toBe(2);
		expect(counts.get("discussion.@participants#skeptic.work")).toBe(2);
		expect(counts.get("discussion.@participants#designer.work")).toBe(2);
		expect(counts.get("synthesize")).toBe(1);

		// All three participants stopped strictly before synthesize ran.
		const stoppedRecords = runtime.records.filter(
			(record) => record.type === "actor_scope" && record.kind === "stopped",
		);
		expect(stoppedRecords.map((r) => (r.type === "actor_scope" ? r.occurrence : "")).sort()).toEqual([
			"discussion.@participants#architect",
			"discussion.@participants#designer",
			"discussion.@participants#skeptic",
		]);
		const lastStoppedSeq = Math.max(...stoppedRecords.map((r) => r.seqId));
		const synthesizeStart = runtime.records.find(
			(record) => record.type === "state_action" && record.kind === "invoke" && record.actionUid.state === "synthesize",
		);
		assert(synthesizeStart !== undefined, "expected synthesize state_action invoke");
		expect(synthesizeStart.seqId).toBeGreaterThan(lastStoppedSeq);

		// Verify architect stayed alive while quiescent during drain until skeptic's DM arrived and settled.
		const architectSettled = runtime.records.filter(
			(record) =>
				record.type === "actor_message" &&
				record.kind === "settled" &&
				record.occurrence === "discussion.@participants#architect",
		);
		expect(architectSettled).toHaveLength(2);
		const architectStopped = stoppedRecords.find(
			(record) => record.type === "actor_scope" && record.occurrence === "discussion.@participants#architect",
		);
		const secondSettled = architectSettled[1];
		assert(
			architectStopped !== undefined && secondSettled !== undefined,
			"expected architect stopped & settled records",
		);
		expect(architectStopped.seqId).toBeGreaterThan(secondSettled.seqId);

		// Clean journal replay and zero stale/broken records.
		const skipped: unknown[] = [];
		const replayed = projectBranch(createBranchProjection(ast), ast, runtime.records, [], skipped as never);
		expect(skipped).toEqual([]);
		expect(replayed.activeLeaves).toEqual(["done"]);
		const replayInfo = explainReplay(ast, runtime.records);
		expect(replayInfo.broken).toBeUndefined();
		expect(replayInfo.stale).toEqual([]);
		expect(replayInfo.skipped).toEqual([]);
	});

	it("preserves transition input bindings in inspectChartAst for actor workflow states", () => {
		const P = protocol({ PING: message({ input: z.object({}).strict() }) });
		const ReplySchema = z.object({ next: z.string(), waitSeconds: z.number().int() }).strict();
		const Worker = actor({
			input: z.object({}).strict(),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "work" } }),
				work: {
					kind: "state",
					action: agent("worker", { task: "Decide", reply: ReplySchema }),
					transitions: {
						ACT: { target: "route", input: { decision: event(), wait: event("waitSeconds") } },
						DONE: "ack",
					},
				},
				route: {
					kind: "state",
					input: { decision: ReplySchema, wait: z.number().int() },
					action: agent("worker", { task: t`Route ${input("wait")}` }),
					transitions: { DONE: "ack" },
				},
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const ast = parsed(
			chart({
				kind: "chart",
				id: "actor-transition-inputs",
				actors: { team },
				initial: "send_ping",
				states: {
					send_ping: send({ to: team, key: "a", event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);

		const inspected = inspectChartAst(ast);
		const workState = inspected.states.find((state) => state.id === "@team.work");
		expect(workState?.transitions).toEqual([
			{
				event: "ACT",
				target: "@team.route",
				input: { decision: "event()", wait: "event:waitSeconds" },
			},
			{
				event: "DONE",
				target: "@team.ack",
			},
		]);
	});

	it("keeps the after edge of an actor action state in inspectChartAst", () => {
		const P = protocol({ PING: message({ input: z.object({}).strict() }) });
		const Worker = actor({
			input: z.object({}).strict(),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "work" } }),
				work: {
					kind: "state",
					action: agent("worker", { task: "Work" }),
					after: { delayMs: 5000, target: "ack" },
					transitions: { DONE: "ack" },
				},
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const ast = parsed(
			chart({
				kind: "chart",
				id: "actor-after-edge",
				actors: { team },
				initial: "send_ping",
				states: {
					send_ping: send({ to: team, key: "a", event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);

		const workState = inspectChartAst(ast).states.find((state) => state.id === "@team.work");
		expect(workState?.transitions).toEqual([
			{ event: "DONE", target: "@team.ack" },
			{ event: "after:5000ms", target: "@team.ack" },
		]);
	});

	it("keeps the actorMap member key of messaging states in inspectChartAst", () => {
		const P = protocol({
			PING: message({ input: z.object({ who: z.string() }) }),
			ASK: message({ input: z.object({}), reply: z.object({ ok: z.boolean() }) }),
		});
		const Worker = actor({
			input: z.object({ role: z.string() }),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "ack", ASK: "answer" } }),
				ack: reply({ target: "idle" }),
				answer: reply({ target: "idle", output: { ok: true } }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const ast = parsed(
			chart({
				kind: "chart",
				id: "actor-map-message-keys",
				actors: { team },
				initial: "ping_literal",
				states: {
					ping_literal: send({ to: team, key: "b", event: "PING", input: { who: "b" }, target: "ping_dynamic" }),
					ping_dynamic: send({
						to: team,
						key: t`${arg("who")}`,
						event: "PING",
						input: { who: arg("who") },
						target: "ask",
					}),
					ask: call({ to: team, key: "b", event: "ASK", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);

		const inspected = inspectChartAst(ast);
		const byId = new Map(inspected.states.map((state) => [state.id, state]));
		expect(byId.get("ping_literal")).toMatchObject({
			task: "PING → @team#b",
			actorMessageLink: { kind: "send", to: "@team", event: "PING", key: "b" },
			actorMessageDefinition: { kind: "send", to: "@team", key: "b" },
		});
		expect(byId.get("ping_literal")?.refs).toBeUndefined();
		expect(byId.get("ping_dynamic")).toMatchObject({
			task: 'PING → @team#{arg("who")}',
			actorMessageLink: { key: '{arg("who")}' },
			actorMessageDefinition: { key: '{arg("who")}' },
			refs: [expect.objectContaining({ kind: "arg", name: "who" })],
		});
		expect(byId.get("ask")).toMatchObject({
			task: "ASK → @team#b",
			actorMessageLink: { kind: "call", key: "b" },
			actorMessageDefinition: { kind: "call", key: "b" },
		});

		const staticRun = hyperchartRunFromInspectResult(inspected);
		const staticPing = staticRun.states.find((state) => state.id === "ping_literal");
		expect(staticPing?.actorMessageDefinition?.key).toBe("b");
		expect(staticPing?.actorMessageLink?.key).toBe("b");
		const declaration = staticRun.actorDeclarations?.find((candidate) => candidate.declarationPath === "@team");
		expect(declaration).toMatchObject({ kind: "actorMap", inputSource: 'arg("team")' });
	});
	describe("empty actorMap", () => {
		const P = protocol({ PING: message({ input: z.object({}) }) });
		const Worker = actor({
			input: z.object({ role: z.string() }),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "ack" } }),
				ack: reply({ target: "idle" }),
			},
		});

		function pingEveryMember(team: ReturnType<ReturnType<typeof actorMap>>, over: Parameters<typeof map>[0]["over"]) {
			return map({
				over,
				initial: "ping",
				onDone: "done",
				states: {
					ping: send({ to: team, key: key(), event: "PING", input: {}, target: "sent" }),
					sent: final(),
				},
			});
		}

		async function runToEnd(ast: ReturnType<typeof parsed>, args: Readonly<Record<string, unknown>>) {
			const runtime = new ActorMapRuntime(ast, args, () => ({ type: "OK", output: {} }));
			const finished = await loop(runtime);
			expect(finished.projection.failure).toBeUndefined();
			const replayInfo = explainReplay(ast, runtime.records);
			expect(replayInfo.broken).toBeUndefined();
			expect(replayInfo.stale).toEqual([]);
			return { finished, runtime };
		}

		function createdOccurrences(records: readonly DurableLogRecord[]): string[] {
			return records
				.filter((record) => record.type === "actor_created")
				.map((record) => (record.type === "actor_created" ? record.occurrence : ""))
				.sort();
		}

		function stoppedOccurrences(records: readonly DurableLogRecord[]): string[] {
			return records
				.filter((record) => record.type === "actor_scope" && record.kind === "stopped")
				.map((record) => (record.type === "actor_scope" ? record.occurrence : ""))
				.sort();
		}

		function rootChart(id: string) {
			const team = actorMap(Worker)(arg("team"));
			return parsed(
				chart({
					kind: "chart",
					id,
					actors: { team },
					initial: "pings",
					states: { pings: pingEveryMember(team, arg("team")), done: final() },
				}),
			);
		}

		it("finishes a root run whose actorMap resolves to no members", async () => {
			const ast = rootChart("empty-root-actor-map");
			const { finished, runtime } = await runToEnd(ast, { team: {} });
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(createdOccurrences(runtime.records)).toEqual([]);
		});

		it("still stops every member of a non-empty root actorMap before finishing", async () => {
			const ast = rootChart("non-empty-root-actor-map");
			const { finished, runtime } = await runToEnd(ast, { team: { a: { role: "a" }, b: { role: "b" } } });
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(stoppedOccurrences(runtime.records)).toEqual(["@team#a", "@team#b"]);
		});

		it("joins a map whose instance-owned actorMap resolves to no members", async () => {
			const team = actorMap(Worker)(item("members"));
			const ast = parsed(
				chart({
					kind: "chart",
					id: "empty-map-owned-actor-map",
					initial: "groups",
					states: {
						groups: map({
							over: arg("groups"),
							actors: { team },
							initial: "pings",
							onDone: "done",
							states: { pings: pingEveryMember(team, item("members")), done: final() },
						}),
						done: final(),
					},
				}),
			);
			const { finished, runtime } = await runToEnd(ast, {
				groups: { empty: { members: {} }, full: { members: { x: { role: "x" } } } },
			});
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(createdOccurrences(runtime.records)).toEqual(["groups#full.@team#x"]);
			expect(stoppedOccurrences(runtime.records)).toEqual(["groups#full.@team#x"]);
		});

		it("leaves a compound whose actorMap resolves to no members", async () => {
			const team = actorMap(Worker)(arg("team"));
			const ast = parsed(
				chart({
					kind: "chart",
					id: "empty-compound-actor-map",
					initial: "scope",
					states: {
						scope: compound({
							actors: { team },
							initial: "pings",
							onDone: "done",
							states: { pings: pingEveryMember(team, arg("team")), done: final() },
						}),
						done: final(),
					},
				}),
			);
			const { finished, runtime } = await runToEnd(ast, { team: {} });
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(createdOccurrences(runtime.records)).toEqual([]);
		});
	});

	it("resolves dynamic actorMap send key and taskPreview pre-send from known args", async () => {
		const P = protocol({ PING: message({ input: z.object({}) }) });
		const Worker = actor({
			input: z.object({ role: z.string() }),
			protocol: P,
			initial: "idle",
			states: {
				idle: receive({ on: { PING: "ack" } }),
				ack: reply({ target: "idle" }),
			},
		});
		const team = actorMap(Worker)(arg("team"));
		const ast = parsed(
			chart({
				kind: "chart",
				id: "pre-send-dynamic-key",
				initial: "wait",
				actors: { team },
				states: {
					wait: { kind: "state", action: agent("gate"), transitions: { GO: "dispatch" } },
					dispatch: send({ to: team, key: arg("target"), event: "PING", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);
		let capturedRecords: DurableLogRecord[] | undefined;
		const runtime = new ActorMapRuntime(
			ast,
			{ team: { alpha: { role: "a" }, beta: { role: "b" } }, target: "beta" },
			() => {
				// Snapshot durable records while `wait` is running and `dispatch` has not enqueued yet.
				capturedRecords = [...runtime.records];
				return { type: "GO" };
			},
		);
		await loop(runtime);
		assert(capturedRecords !== undefined);
		const run = hyperchartRunFromRuntime(inspectChartAst(ast), ast, capturedRecords);
		const dispatch = run.states.find((state) => state.id === "dispatch");
		expect(dispatch?.status).toBe("pending");
		expect(dispatch?.actorMessageLink).toMatchObject({ to: "@team#beta", key: "beta" });
		expect(dispatch?.taskPreview).toBe("PING → @team#beta");
	});

	it("fails loudly when single-ref agent model or thinking resolves to a non-primitive object", async () => {
		const ast = parsed(
			chart({
				kind: "chart",
				id: "non-primitive-model",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { model: arg("badModel") }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const runtime = new ActorMapRuntime(ast, { badModel: { nested: true } }, () => ({ type: "DONE" }));
		await expect(loop(runtime)).rejects.toThrow(/non-primitive/);
	});

	describe("broadcast() and callAll()", () => {
		const MemberInput = z.object({ role: z.string() });
		const BroadcastProtocol = protocol({
			NOTICE: message({ input: z.object({ topic: z.string() }) }),
			PEER: message({ input: z.object({ from: z.string() }) }),
		});
		const AskProtocol = protocol({
			VOTE: message({
				input: z.object({ proposal: z.string() }),
				reply: z.object({ by: z.string(), verdict: z.string() }),
			}),
			PING: message({ input: z.object({}) }),
		});

		it("broadcasts to all actorMap members and supports literal/dynamic exclude", async () => {
			const Worker = actor({
				input: MemberInput,
				protocol: BroadcastProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { NOTICE: "handle", PEER: "ack_peer" } }),
					handle: {
						kind: "state",
						action: agent("member", { task: t`${actorKey()}:${messageInput("NOTICE", "topic")}` }),
						transitions: { OK: "ack" },
					},
					ack: reply({ target: "idle" }),
					ack_peer: reply({ target: "idle" }),
				},
			});
			const team = actorMap(Worker)(arg("team"));
			const ast = parsed(
				chart({
					kind: "chart",
					id: "broadcast-basic",
					actors: { team },
					initial: "announce",
					states: {
						announce: broadcast({
							to: team,
							exclude: arg("skip"),
							event: "NOTICE",
							input: { topic: "design" },
							target: "done",
						}),
						done: final(),
					},
				}),
			);

			const seenTasks: string[] = [];
			const runtime = new ActorMapRuntime(
				ast,
				{ team: { astra: { role: "arch" }, neon: { role: "min" }, opus: { role: "rev" } }, skip: "neon" },
				(effect) => {
					seenTasks.push(effect.task ?? "");
					return { type: "OK" };
				},
			);
			const finished = await loop(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(seenTasks.sort()).toEqual(["astra:design", "opus:design"]);

			const replayInfo = explainReplay(ast, runtime.records);
			expect(replayInfo.broken).toBeUndefined();
			expect(replayInfo.stale).toEqual([]);

			const inspected = inspectChartAst(ast);
			const announceSpec = inspected.states.find((state) => state.id === "announce");
			expect(announceSpec?.kind).toBe("broadcast");
			expect(announceSpec?.actorMessageDefinition?.exclude).toBe('{arg("skip")}');
			expect(announceSpec?.task).toBe('NOTICE → @team/* (except {arg("skip")})');
			expect(hyperchartSource(ast)).toContain("broadcast(");

			const run = hyperchartRunFromRuntime(inspected, ast, runtime.records);
			const announceRun = run.states.find((state) => state.id === "announce");
			expect(announceRun?.status).toBe("done");
			expect(announceRun?.visits).toBeUndefined();
			expect(announceRun?.actorMessageLink?.messages).toHaveLength(2);
		});

		it("supports broadcast({ exclude: self() }) from inside an actorMap member", async () => {
			const bound = refs<
				{ team: Record<string, { role: string }> },
				Record<never, never>,
				Record<never, never>,
				Record<never, never>,
				Record<never, never>,
				{ team: typeof BroadcastProtocol }
			>();
			const teamRef = bound.actorRef("team");
			const Peer = actor({
				input: MemberInput,
				protocol: BroadcastProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { NOTICE: "fanout", PEER: "record_peer" } }),
					fanout: broadcast({
						to: teamRef,
						exclude: self(),
						event: "PEER",
						input: { from: actorKey() },
						target: "ack_notice",
					}),
					record_peer: {
						kind: "state",
						action: agent("peer", { task: t`${actorKey()}<-${messageInput("PEER", "from")}` }),
						transitions: { OK: "ack_peer" },
					},
					ack_notice: reply({ target: "idle" }),
					ack_peer: reply({ target: "idle" }),
				},
			});

			const ast = parsed(
				bound.chart({
					kind: "chart",
					id: "broadcast-exclude-self",
					actors: { team: actorMap(Peer)(bound.arg("team")) },
					initial: "trigger",
					states: {
						trigger: send({ to: teamRef, key: "astra", event: "NOTICE", input: { topic: "go" }, target: "done" }),
						done: final(),
					},
				}),
			);

			const deliveries: string[] = [];
			const runtime = new ActorMapRuntime(
				ast,
				{ team: { astra: { role: "a" }, neon: { role: "n" }, opus: { role: "o" } } },
				(effect) => {
					deliveries.push(effect.task ?? "");
					return { type: "OK" };
				},
			);
			const finished = await loop(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(deliveries.sort()).toEqual(["neon<-astra", "opus<-astra"]);
			expect(explainReplay(ast, runtime.records).broken).toBeUndefined();
		});

		it("completes cleanly when broadcast() or callAll() resolves to zero targets", async () => {
			const Voter = actor({
				input: MemberInput,
				protocol: AskProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { VOTE: "decide", PING: "ack" } }),
					decide: {
						kind: "state",
						action: agent("voter", { reply: z.object({ by: z.string(), verdict: z.string() }) }),
						transitions: { OK: "send_vote" },
					},
					send_vote: reply({ output: result("decide"), target: "idle" }),
					ack: reply({ target: "idle" }),
				},
			});
			const team = actorMap(Voter)(arg("team"));
			const ast = parsed(
				chart({
					kind: "chart",
					id: "empty-broadcast-and-callall",
					actors: { team },
					initial: "bcast",
					states: {
						bcast: broadcast({ to: team, event: "PING", input: {}, target: "gather" }),
						gather: callAll({ to: team, event: "VOTE", input: { proposal: "p1" }, target: "done" }),
						done: final(),
					},
				}),
			);

			const runtime = new ActorMapRuntime(ast, { team: {} }, () => ({
				type: "OK",
				output: { by: "x", verdict: "yes" },
			}));
			const finished = await loop(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.gather).toEqual({});
			expect(runtime.records.filter((record) => record.type === "actor_broadcast_empty")).toHaveLength(2);
			expect(explainReplay(ast, runtime.records).broken).toBeUndefined();
		});

		it("collects Record<memberKey, ReplyOutput> from callAll() and exposes dot-path selectors", async () => {
			const Voter = actor({
				input: MemberInput,
				protocol: AskProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { VOTE: "decide", PING: "ack" } }),
					decide: {
						kind: "state",
						action: agent("voter", {
							task: t`${actorKey()}:${messageInput("VOTE", "proposal")}`,
							reply: z.object({ by: z.string(), verdict: z.string() }),
						}),
						transitions: { OK: "send_vote" },
					},
					send_vote: reply({ output: result("decide"), target: "idle" }),
					ack: reply({ target: "idle" }),
				},
			});
			const bound = refs<
				{ team: Record<string, { role: string }> },
				{ gather: Record<string, { by: string; verdict: string }> },
				Record<never, never>,
				Record<never, never>,
				Record<never, never>,
				{ team: typeof AskProtocol }
			>();
			const teamRef = bound.actorRef("team");
			const ast = parsed(
				bound.chart({
					kind: "chart",
					id: "call-all-votes",
					actors: { team: actorMap(Voter)(bound.arg("team")) },
					initial: "gather",
					states: {
						gather: callAll({
							to: teamRef,
							event: "VOTE",
							input: { proposal: "join-spine" },
							target: "summarize",
						}),
						summarize: {
							kind: "state",
							action: agent("mod", {
								task: t`astra=${bound.result("gather", "astra.verdict")} all=${json(bound.result("gather"))}`,
							}),
							transitions: { DONE: "done" },
						},
						done: final(),
					},
				}),
			);

			let summaryTask = "";
			const runtime = new ActorMapRuntime(
				ast,
				{ team: { opus: { role: "rev" }, astra: { role: "arch" }, neon: { role: "min" } } },
				(effect) => {
					if (effect.actionUid.state === "summarize") {
						summaryTask = effect.task ?? "";
						return { type: "DONE" };
					}
					const who = (effect.task ?? "").split(":")[0] ?? "";
					return { type: "OK", output: { by: who, verdict: `yes-${who}` } };
				},
			);
			const finished = await loop(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.gather).toEqual({
				astra: { by: "astra", verdict: "yes-astra" },
				neon: { by: "neon", verdict: "yes-neon" },
				opus: { by: "opus", verdict: "yes-opus" },
			});
			expect(summaryTask).toContain("astra=yes-astra");
			expect(summaryTask).toContain('"opus":{"by":"opus","verdict":"yes-opus"}');

			const replayInfo = explainReplay(ast, runtime.records);
			expect(replayInfo.broken).toBeUndefined();
			expect(replayInfo.stale).toEqual([]);

			const inspected = inspectChartAst(ast);
			const gatherSpec = inspected.states.find((state) => state.id === "gather");
			expect(gatherSpec?.kind).toBe("callAll");
			expect(gatherSpec?.reply).toMatchObject({ type: "object" });
			expect(hyperchartSource(ast)).toContain("callAll(");
		});

		it("rejects broadcast() and callAll() targeting non-actorMap, invalid reply, or exclude: self() outside actor", () => {
			const Plain = actor({
				input: MemberInput,
				protocol: AskProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { VOTE: "ack", PING: "ack" } }),
					ack: reply({ target: "idle" }),
				},
			});
			const single = Plain(arg("one"));
			const nonMapResult = normalizeChartConfig(
				chart({
					kind: "chart",
					id: "bad-broadcast-target",
					actors: { single },
					initial: "bcast",
					states: {
						bcast: broadcast({ to: single, exclude: self(), event: "PING", input: {}, target: "done" }),
						done: final(),
					},
				}),
				{ kind: "inline", id: "bad-broadcast-target" },
			);
			expect(nonMapResult.ok).toBe(false);
			if (!nonMapResult.ok) {
				const codes = nonMapResult.diagnostics.map((d) => d.code);
				expect(codes).toContain("ACTOR_MAP_REQUIRED");
				expect(codes).toContain("SELF_OUTSIDE_ACTOR");
			}

			const team = actorMap(Plain)(arg("team"));
			const voidCallAll = normalizeChartConfig(
				chart({
					kind: "chart",
					id: "bad-callall-void",
					actors: { team },
					initial: "ask",
					states: {
						ask: callAll({ to: team, event: "PING" as never, input: {}, target: "done" }),
						done: final(),
					},
				}),
				{ kind: "inline", id: "bad-callall-void" },
			);
			expect(voidCallAll.ok).toBe(false);
			if (!voidCallAll.ok) {
				expect(voidCallAll.diagnostics.map((d) => d.code)).toContain("INVALID_CALL_BATCH_REPLY");
			}
		});

		it("emits ActorBroadcastEffect (not ActorEnqueueEffect) and attributes validation failures to the producer state even on empty actorMap", async () => {
			const Worker = actor({
				input: MemberInput,
				protocol: BroadcastProtocol,
				initial: "idle",
				states: {
					idle: receive({ on: { NOTICE: "ack", PEER: "ack_peer" } }),
					ack: reply({ target: "idle" }),
					ack_peer: reply({ target: "idle" }),
				},
			});
			const team = actorMap(Worker)(arg("team"));
			const ast = parsed(
				chart({
					kind: "chart",
					id: "broadcast-effect-validation",
					actors: { team },
					initial: "announce",
					states: {
						announce: broadcast({ to: team, event: "NOTICE", input: { topic: "x" }, target: "done" }),
						done: final(),
					},
				}),
			);
			const runtime = new ActorMapRuntime(ast, { team: {} }, () => ({ type: "OK" }), {
				failBroadcast: "invalid topic",
			});
			const finished = await loop(runtime);
			const broadcastEffects = runtime.effects.filter((effect) => effect.kind === "actor_broadcast");
			const enqueueEffects = runtime.effects.filter((effect) => effect.kind === "actor_enqueue");
			expect(broadcastEffects).toHaveLength(1);
			expect(enqueueEffects).toHaveLength(0);
			expect(broadcastEffects[0]).toMatchObject({
				kind: "actor_broadcast",
				input: { topic: "x" },
				producerVisit: 1,
				targets: [],
			});
			expect(finished.projection.failure).toMatchObject({
				origin: "announce",
				error: "invalid topic",
			});
		});
	});
});
