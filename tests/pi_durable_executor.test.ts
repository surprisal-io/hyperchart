import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
	createAssistantMessageEventStream,
	type Api,
	type AssistantMessage,
	type Context as TranscriptContext,
	type Model,
	type Provider,
	type SimpleStreamOptions,
	type StreamOptions,
} from "@earendil-works/pi-ai";
import { createModels } from "@earendil-works/pi-ai/models";
import { defineTool, UsageDoc, type ConversationId } from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
	agent,
	artifact,
	chart,
	final,
	normalizeChartConfig,
	parallel,
	z,
	type ChartAst,
	type ChartCst,
} from "@surprisal/hyperchart";
import { ChartRuntime, MemoryLogStore, SchemaRegistry } from "@surprisal/hyperchart/runtime";
import type {
	HyperchartSessionProgress,
	HyperchartSessionProgressFile,
	SessionProgressPatch,
	SessionProgressSink,
} from "@surprisal/hyperchart/sessions";
import {
	markFinishStrict,
	openStandaloneDurableHarness,
	parseModelRef,
	PiDurableAgentExecutor,
	readDurableSessionTranscript,
	usageFromDurableState,
	withSamplingParams,
} from "@surprisal/pi-durable-hyperchart";
import { start } from "./helpers/execution.js";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hyperchart-pi-durable-"));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

function parseChart(config: ChartCst): ChartAst {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(JSON.stringify(result.diagnostics));
	}
	return result.ast;
}

const TEST_MODEL: Model<Api> = {
	id: "mock-model",
	name: "Mock Model",
	api: "openai-completions",
	provider: "mock",
	baseUrl: "https://mock.invalid",
	reasoning: false,
	input: ["text"],
	cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 128_000,
	maxTokens: 4096,
};

function makeAssistantMessage(
	content: AssistantMessage["content"],
	stopReason: AssistantMessage["stopReason"] = "stop",
	extra: Partial<AssistantMessage> = {},
): AssistantMessage {
	return {
		role: "assistant",
		content,
		api: TEST_MODEL.api,
		provider: TEST_MODEL.provider,
		model: TEST_MODEL.id,
		usage: {
			input: 10,
			output: 5,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 15,
			cost: { input: 0.001, output: 0.002, cacheRead: 0, cacheWrite: 0, total: 0.003 },
		},
		stopReason,
		timestamp: Date.now(),
		...extra,
	};
}

type MockResponder = (
	context: TranscriptContext,
	options: StreamOptions | SimpleStreamOptions | undefined,
	callIndex: number,
) => Promise<AssistantMessage> | AssistantMessage;

function createMockModels(respond: MockResponder) {
	let calls = 0;
	const seenPayloads: unknown[] = [];
	const provider: Provider<Api> = {
		id: "mock",
		name: "Mock Provider",
		auth: {
			apiKey: {
				name: "MOCK_API_KEY",
				resolve: async () => ({ auth: { apiKey: "mock-key" } }),
			},
		},
		getModels: () => [TEST_MODEL],
		stream: (model, context, options) => dispatch(model, context, options),
		streamSimple: (model, context, options) => dispatch(model, context, options),
	};

	function dispatch(_model: Model<Api>, context: TranscriptContext, options?: StreamOptions | SimpleStreamOptions) {
		const stream = createAssistantMessageEventStream();
		const index = calls++;
		void (async () => {
			try {
				if (options?.onPayload !== undefined) {
					const systemTools = context.messages
						.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system")
						.flatMap((msg) => msg.toolsAdded ?? []);
					const offeredTools = context.tools ?? systemTools;
					const basePayload = {
						model: TEST_MODEL.id,
						tools: offeredTools.map((tool) => ({
							type: "function",
							function: { name: tool.name, parameters: tool.parameters },
						})),
					};
					const transformed = await options.onPayload(basePayload, TEST_MODEL);
					seenPayloads.push(transformed ?? basePayload);
				}
				const message = await respond(context, options, index);
				if (options?.signal?.aborted) {
					const aborted = makeAssistantMessage([], "aborted", { errorMessage: "Aborted" });
					stream.push({ type: "error", reason: "aborted", error: aborted });
					return;
				}
				stream.push({ type: "start", partial: message });
				if (message.stopReason === "error") {
					stream.push({ type: "error", reason: "error", error: message });
					return;
				}
				stream.push({
					type: "done",
					reason: message.stopReason === "toolUse" ? "toolUse" : message.stopReason === "length" ? "length" : "stop",
					message,
				});
			} catch (error) {
				const errMsg = makeAssistantMessage([], "error", {
					errorMessage: error instanceof Error ? error.message : String(error),
				});
				stream.push({ type: "error", reason: "error", error: errMsg });
			}
		})();
		return stream;
	}

	const models = createModels();
	models.setProvider(provider);
	return {
		models,
		getCallCount: () => calls,
		seenPayloads,
	};
}

function createMemoryProgressSink(): {
	sink: SessionProgressSink;
	patches: Array<{ effectId: string; patch: SessionProgressPatch }>;
	sessions: Map<string, HyperchartSessionProgress>;
} {
	const patches: Array<{ effectId: string; patch: SessionProgressPatch }> = [];
	const sessions = new Map<string, HyperchartSessionProgress>();
	const sink: SessionProgressSink = {
		async readSessionProgress(): Promise<HyperchartSessionProgressFile> {
			return {
				version: 1,
				updatedAt: Date.now(),
				sessions: Object.fromEntries(sessions),
			};
		},
		async patchSessionProgress(actionUid, effectId, patch, branchId = "main") {
			patches.push({ effectId, patch });
			const key = `${branchId}:${actionUid.state}:${effectId}`;
			const prev = sessions.get(key);
			const next: HyperchartSessionProgress = {
				actionKey: `${actionUid.chart}:${actionUid.state}:${actionUid.action}`,
				actionUid,
				branchId,
				invokeSeqId: 1,
				visit: 1,
				actionName: patch.actionName ?? prev?.actionName ?? actionUid.action,
				status: patch.status ?? prev?.status ?? "starting",
				startedAt: prev?.startedAt ?? Date.now(),
				lastActivityAt: Date.now(),
				turnCount: patch.turnCount ?? prev?.turnCount ?? 0,
				toolCount: patch.toolCount ?? prev?.toolCount ?? 0,
				...(patch.sessionId !== undefined
					? { sessionId: patch.sessionId }
					: prev?.sessionId !== undefined
						? { sessionId: prev.sessionId }
						: {}),
				...(patch.tokenCount !== undefined
					? { tokenCount: patch.tokenCount }
					: prev?.tokenCount !== undefined
						? { tokenCount: prev.tokenCount }
						: {}),
			};
			sessions.set(key, next);
			return next;
		},
	};
	return { sink, patches, sessions };
}

describe("PiDurableAgentExecutor", () => {
	it("completes a typed Hyperchart agent state, streams progress, records usage, and reads transcript", async () => {
		const dir = await makeTempDir();
		const ReplySchema = z.object({ answer: z.number().int() });
		const registry = new SchemaRegistry();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-basic",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("solver", { task: "Compute 6 * 7", reply: ReplySchema }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{ type: "thinking", thinking: "Six times seven is forty-two." },
					{ type: "text", text: "Done calculating." },
					{ type: "toolCall", id: "call_1", name: "finish", arguments: { event: "DONE", output: { answer: 42 } } },
				],
				"toolUse",
			),
		);

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
			schemaRegistry: registry,
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
				schemaRegistry: registry,
			});

			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.work).toEqual({ answer: 42 });
			expect(mock.getCallCount()).toBe(1);

			const sessionEntry = [...progress.sessions.values()][0];
			expect(sessionEntry?.status).toBe("completed");
			expect(sessionEntry?.sessionId).toBeDefined();
			expect(sessionEntry?.tokenCount).toBe(15);

			const conversationId = Number(sessionEntry?.sessionId) as ConversationId;
			const transcript = await readDurableSessionTranscript(standalone.harness, conversationId);
			expect(transcript).toBeDefined();
			expect(transcript?.some((m) => m.role === "user")).toBe(true);
			expect(transcript?.some((m) => m.role === "reasoning" && m.text?.includes("forty-two"))).toBe(true);
			expect(
				transcript?.some((m) => m.role === "tool" && m.toolName === "finish" && m.toolStatus === "completed"),
			).toBe(true);

			const usageDoc = await standalone.harness.snapshot(UsageDoc, conversationId, BACKGROUND_CONTEXT);
			expect(usageFromDurableState(usageDoc)).toMatchObject({
				totalTokens: 15,
				inputTokens: 10,
				outputTokens: 5,
			});
		} finally {
			await executor.dispose();
		}
	});

	it("terminates immediately on rejected finish and recovers via durable nudge in the same conversation", async () => {
		const dir = await makeTempDir();
		const ReplySchema = z.object({ score: z.number().min(1) });
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-rejected-finish",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("reviewer", { task: "Score the work", reply: ReplySchema }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const seenUserCounts: number[] = [];
		const mock = createMockModels((context, _opts, callIndex) => {
			seenUserCounts.push(context.messages.filter((m) => m.role === "user").length);
			if (callIndex === 0) {
				// Invalid event name -> finish rejects and terminates turn immediately
				return makeAssistantMessage(
					[{ type: "toolCall", id: "bad_1", name: "finish", arguments: { event: "NOPE", output: { score: 5 } } }],
					"toolUse",
				);
			}
			// Second turn (durable nudge from Hyperchart on the same conversation) succeeds
			return makeAssistantMessage(
				[{ type: "toolCall", id: "ok_2", name: "finish", arguments: { event: "DONE", output: { score: 9 } } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.work).toEqual({ score: 9 });
			expect(mock.getCallCount()).toBe(2);
			// Same conversation retained the first user message when nudged on turn 2
			expect(seenUserCounts).toEqual([1, 2]);
		} finally {
			await executor.dispose();
		}
	});

	it("terminates a parallel tool round containing finish + another tool without an extra model turn", async () => {
		const dir = await makeTempDir();
		let sideEffectRan = false;
		const pingTool = defineTool({
			name: "ping",
			description: "Record a side effect",
			parameters: obj({ tag: str() }),
			async execute(args) {
				sideEffectRan = args.tag === "ok";
				return { output: [{ type: "text", text: "pong" }] };
			},
		});

		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-parallel-round",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { task: "Ping and finish" }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{ type: "toolCall", id: "p1", name: "ping", arguments: { tag: "ok" } },
					{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } },
				],
				"toolUse",
			),
		);

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({ customTools: [pingTool] }),
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(sideEffectRan).toBe(true);
			// TerminateRoundTask ended the round immediately after [ping, finish]
			expect(mock.getCallCount()).toBe(1);
		} finally {
			await executor.dispose();
		}
	});

	it("nudges on missing artifact and succeeds once the artifact is written", async () => {
		const dir = await makeTempDir();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-artifacts",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("writer", {
							task: "Write report.json",
							artifacts: { report: artifact("report.json", z.object({ ok: z.boolean() })) },
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const mock = createMockModels(async (_ctx, _opts, callIndex) => {
			if (callIndex === 1) {
				await writeFile(join(dir, "report.json"), JSON.stringify({ ok: true }), "utf8");
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: `f_${callIndex}`, name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(mock.getCallCount()).toBe(2);
		} finally {
			await executor.dispose();
		}
	});

	it("applies strictFinish and samplingParams through beforeProviderRequest hook", async () => {
		const dir = await makeTempDir();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-provider-hooks",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { task: "Finish deterministically", reply: z.object({ ok: z.boolean() }) }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE", output: { ok: true } } }],
				"toolUse",
			),
		);

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({
				strictFinish: true,
				samplingParams: { temperature: 0, seed: 7 },
			}),
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(mock.seenPayloads).toHaveLength(1);
			const payload = mock.seenPayloads[0] as {
				temperature?: number;
				seed?: number;
				tools?: Array<{ function?: { name?: string; strict?: boolean } }>;
			};
			expect(payload.temperature).toBe(0);
			expect(payload.seed).toBe(7);
			expect(payload.tools?.find((t) => t.function?.name === "finish")?.function?.strict).toBe(true);
		} finally {
			await executor.dispose();
		}
	});

	it("isolates concurrent parallel branches sharing a single Harness with distinct finish schemas", async () => {
		const dir = await makeTempDir();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "durable-concurrent-shared-harness",
				initial: "fanout",
				states: {
					fanout: parallel({
						onDone: "done",
						states: {
							left: {
								kind: "compound",
								initial: "a",
								states: {
									a: {
										kind: "state",
										action: agent("left", { task: "LEFT", reply: z.object({ side: z.literal("left") }) }),
										transitions: { LEFT_DONE: "end" },
									},
									end: final(),
								},
							},
							right: {
								kind: "compound",
								initial: "b",
								states: {
									b: {
										kind: "state",
										action: agent("right", { task: "RIGHT", reply: z.object({ side: z.literal("right") }) }),
										transitions: { RIGHT_DONE: "end" },
									},
									end: final(),
								},
							},
						},
					}),
					done: final(),
				},
			}),
		);

		const mock = createMockModels(async (context) => {
			await new Promise((resolve) => setTimeout(resolve, 15));
			const userText = JSON.stringify(context.messages);
			if (userText.includes("LEFT")) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "fl", name: "finish", arguments: { event: "LEFT_DONE", output: { side: "left" } } }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "fr", name: "finish", arguments: { event: "RIGHT_DONE", output: { side: "right" } } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results["fanout.left.a"]).toEqual({ side: "left" });
			expect(finished.projection.results["fanout.right.b"]).toEqual({ side: "right" });
		} finally {
			// ownsHarness: false leaves the shared host Harness open
			await executor.dispose();
			await standalone.close();
		}
	});

	it("aborts in-flight durable conversation on cancel without emitting a stale outcome", async () => {
		const dir = await makeTempDir();
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		const mock = createMockModels(
			(_ctx, options) =>
				new Promise<AssistantMessage>((resolve) => {
					startedResolve?.();
					options?.signal?.addEventListener("abort", () => {
						resolve(makeAssistantMessage([], "aborted", { errorMessage: "Cancelled" }));
					});
				}),
		);

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const outcomes: unknown[] = [];
		const actionUid = { chart: "cancel-test", state: "work", action: "worker" };
		try {
			executor.start(
				{
					kind: "agent",
					id: "cancel-test:work:worker:1:1",
					actionUid,
					sessionId: "sess-cancel",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Wait forever",
					events: ["DONE"],
				},
				(outcome) => outcomes.push(outcome),
			);
			await started;
			await executor.cancel(actionUid);
			expect(outcomes).toEqual([]);
		} finally {
			await executor.dispose();
		}
	});

	it("recovers a pre-committed finish across SQLite Harness reopen without another model call", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "durable.sqlite");
		const actionUid = { chart: "sqlite-recover", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "sqlite-recover:work:worker:1:1",
			actionUid,
			sessionId: "sess-sqlite-1",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Say hello",
			events: ["DONE"],
		};

		// First process runs to completion and writes conversation + finish result to SQLite
		const mock1 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_sql", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			registry: first.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const firstOutcome = await new Promise((resolve) => exec1.start(effect, resolve));
		expect(firstOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
		expect(mock1.getCallCount()).toBe(1);
		await exec1.dispose();

		// Second process reopens the same SQLite file and replays the same AgentEffect -> recovers without LLM call
		const mock2 = createMockModels(() => {
			throw new Error("Should not call model when finish was already committed");
		});
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const exec2 = new PiDurableAgentExecutor({
			harness: second.harness,
			registry: second.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const recovered = await new Promise((resolve) => exec2.start(effect, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock2.getCallCount()).toBe(0);
		} finally {
			await exec2.dispose();
		}
	});

	it("starts a fresh conversation on recovery restart and supports live steer()", async () => {
		const dir = await makeTempDir();
		let releaseTool: (() => void) | undefined;
		let toolStartedResolve: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			toolStartedResolve = resolve;
		});
		const waitTool = defineTool({
			name: "wait_step",
			description: "Wait for steer",
			parameters: obj({}),
			async execute() {
				toolStartedResolve?.();
				await new Promise<void>((resolve) => {
					releaseTool = resolve;
				});
				return { output: [{ type: "text", text: "resumed" }] };
			},
		});

		let sawSteer = false;
		const mock = createMockModels((context, _opts, callIndex) => {
			if (callIndex === 0) {
				return makeAssistantMessage([{ type: "toolCall", id: "w1", name: "wait_step", arguments: {} }], "toolUse");
			}
			sawSteer = JSON.stringify(context.messages).includes("focus on edge cases");
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			registry: standalone.registry,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
			resolveSessionOverrides: () => ({ customTools: [waitTool] }),
		});

		const actionUid = { chart: "steer-test", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "steer-test:work:worker:1:1",
			actionUid,
			sessionId: "sess-steer",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Work",
			events: ["DONE"],
		};

		try {
			const donePromise = new Promise((resolve) => executor.start(effect, resolve));
			await toolStarted;
			const steered = await executor.steer("steer-test:work:worker", "focus on edge cases");
			expect(steered).toEqual({ actionName: "worker", invokeSeqId: 1 });
			releaseTool?.();
			expect(await donePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(sawSteer).toBe(true);
			const firstSessionId = [...progress.sessions.values()][0]?.sessionId;

			// Restart recovery creates a brand-new ConversationId (attempt: 1)
			const restartOutcome = await new Promise((resolve) =>
				executor.start(
					{
						...effect,
						id: "steer-test:work:worker:1:2",
						recovery: {
							mode: "restart",
							scope: "validation",
							nudgeAttempt: 0,
							restartAttempt: 1,
							failure: { kind: "validation", message: "Try fresh" },
						},
					},
					resolve,
				),
			);
			expect(restartOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			const secondSessionId = [...progress.sessions.values()].at(-1)?.sessionId;
			expect(secondSessionId).toBeDefined();
			expect(secondSessionId).not.toBe(firstSessionId);
		} finally {
			await executor.dispose();
		}
	});

	it("parses model references and transforms provider payloads cleanly", () => {
		expect(parseModelRef("openai/gpt-5")).toEqual({ provider: "openai", modelId: "gpt-5" });
		expect(parseModelRef("openrouter/anthropic/claude-opus-4")).toEqual({
			provider: "openrouter",
			modelId: "anthropic/claude-opus-4",
		});
		expect(() => parseModelRef("missing-slash")).toThrow(/Invalid model reference/);
		expect(
			markFinishStrict({
				tools: [
					{ type: "function", function: { name: "bash" } },
					{ type: "function", function: { name: "finish" } },
				],
			}),
		).toEqual({
			tools: [
				{ type: "function", function: { name: "bash" } },
				{ type: "function", function: { name: "finish", strict: true } },
			],
		});
		expect(withSamplingParams({ model: "x" }, { temperature: 0.2 })).toEqual({ model: "x", temperature: 0.2 });
	});
});
