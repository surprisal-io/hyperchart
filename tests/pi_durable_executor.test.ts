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
import {
	AgentDoc,
	AssistantEntry,
	createRegistry,
	defineExtension,
	defineTool,
	Harness,
	hook,
	LiveDoc,
	MemoryStorage,
	SessionFailed,
	ToolResultEntry,
	ToolTask,
	UsageDoc,
	UserEntry,
	type ConversationId,
	type Storage,
} from "@earendil-works/pi-durable";
import { obj, str } from "@earendil-works/pi-schema";
import { afterEach, describe, expect, it } from "vitest";
import {
	agent,
	artifact,
	chart,
	final,
	normalizeChartConfig,
	parallel,
	tsImport,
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
	abortOrphanedHyperchartConversations,
	classifyDurableRunFailure,
	durableSessionKey,
	findCapturedFinishInEntries,
	HyperchartExtension,
	HyperchartInvocationDoc,
	HyperchartSessionsDoc,
	lookupDurableConversationId,
	markFinishStrict,
	openStandaloneDurableHarness,
	parseModelRef,
	PiDurableAgentExecutor,
	readAllConversationEntries,
	readDurableSessionTranscript,
	readFinishOutcome,
	recordDurableConversationId,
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
			const field = <K extends keyof Omit<HyperchartSessionProgress, "actionKey" | "actionUid">>(
				name: K,
			): HyperchartSessionProgress[K] | undefined =>
				Object.hasOwn(patch, name) ? (patch[name] as HyperchartSessionProgress[K] | undefined) : prev?.[name];
			const completedAt = field("completedAt");
			const sessionId = field("sessionId");
			const sessionAttempt = field("sessionAttempt");
			const role = field("role");
			const model = field("model");
			const thinking = field("thinking");
			const toolset = field("toolset");
			const tools = field("tools");
			const tokenCount = field("tokenCount");
			const currentTool = field("currentTool");
			const currentToolArgs = field("currentToolArgs");
			const currentToolStartedAt = field("currentToolStartedAt");
			const currentText = field("currentText");
			const currentReasoning = field("currentReasoning");
			const lastMessage = field("lastMessage");
			const error = field("error");
			const next: HyperchartSessionProgress = {
				actionKey: `${actionUid.chart}:${actionUid.state}:${actionUid.action}`,
				actionUid,
				branchId,
				invokeSeqId: 1,
				visit: 1,
				actionName: field("actionName") ?? actionUid.action,
				status: field("status") ?? "starting",
				startedAt: field("startedAt") ?? Date.now(),
				lastActivityAt: Date.now(),
				turnCount: field("turnCount") ?? 0,
				toolCount: field("toolCount") ?? 0,
				...(completedAt === undefined ? {} : { completedAt }),
				...(sessionId === undefined ? {} : { sessionId }),
				...(sessionAttempt === undefined ? {} : { sessionAttempt }),
				...(role === undefined ? {} : { role }),
				...(model === undefined ? {} : { model }),
				...(thinking === undefined ? {} : { thinking }),
				...(toolset === undefined ? {} : { toolset }),
				...(tools === undefined ? {} : { tools }),
				...(tokenCount === undefined ? {} : { tokenCount }),
				...(currentTool === undefined ? {} : { currentTool }),
				...(currentToolArgs === undefined ? {} : { currentToolArgs }),
				...(currentToolStartedAt === undefined ? {} : { currentToolStartedAt }),
				...(currentText === undefined ? {} : { currentText }),
				...(currentReasoning === undefined ? {} : { currentReasoning }),
				...(lastMessage === undefined ? {} : { lastMessage }),
				...(error === undefined ? {} : { error }),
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

		const pingExt = defineExtension({ name: "ping-ext", tools: [pingTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [pingExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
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

		const waitExt = defineExtension({ name: "wait-ext", tools: [waitTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [waitExt],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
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

			// Restart recovery creates a brand-new ConversationId (fresh sessionId minted by core)
			const restartOutcome = await new Promise((resolve) =>
				executor.start(
					{
						...effect,
						id: "steer-test:work:worker:1:2",
						sessionId: "sess-steer-restart-1",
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

	it("clears previous model, thinkingLevel, tools, and maxTurns via null when resuming a conversation", async () => {
		const dir = await makeTempDir();
		let pingCalls = 0;
		const pingTool = defineTool({
			name: "ping",
			description: "Ping",
			parameters: obj({}),
			async execute() {
				pingCalls += 1;
				return { output: [{ type: "text", text: "pong" }] };
			},
		});

		const mock = createMockModels((_context, _opts, callIndex) => {
			if (callIndex === 0) {
				// First attempt: finishes without calling finish so we can resume/nudge the same conversation
				return makeAssistantMessage([{ type: "text", text: "not done yet" }], "stop");
			}
			if (callIndex === 1) {
				// Second attempt (resumed): calls ping (proves `tools` allowlist was cleared)
				return makeAssistantMessage([{ type: "toolCall", id: "p1", name: "ping", arguments: {} }], "toolUse");
			}
			// Second round of resumed attempt: calls finish (proves `maxTurns: 1` was cleared)
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const pingExt = defineExtension({ name: "ping-ext", tools: [pingTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [pingExt],
		});

		let phase: "restricted" | "unrestricted" | "no-model" = "restricted";
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			sessionProgress: progress.sink,
			resolveSessionOverrides: () => {
				if (phase === "restricted") {
					return {
						model: "mock/mock-model",
						thinkingLevel: "high",
						tools: ["finish"],
						maxTurns: 1,
					};
				}
				if (phase === "unrestricted") {
					return {
						model: "mock/mock-model",
					};
				}
				return {};
			},
		});

		const actionUid = { chart: "configure-reset", state: "work", action: "worker" };
		const baseEffect = {
			kind: "agent" as const,
			id: "configure-reset:work:worker:1:1",
			actionUid,
			sessionId: "sess-configure-reset",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 1, restart: 0 } },
			task: "Work",
			events: ["DONE"],
		};

		try {
			const firstOutcome = await new Promise((resolve) => executor.start(baseEffect, resolve));
			expect(firstOutcome).toMatchObject({ kind: "failed", failure: { kind: "incomplete" } });

			const conversationId = Number([...progress.sessions.values()][0]?.sessionId) as ConversationId;
			const agentBefore = await standalone.harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT);
			expect(agentBefore?.model).toEqual({ provider: "mock", modelId: "mock-model" });
			expect(agentBefore?.thinkingLevel).toBe("high");
			expect(agentBefore?.tools).toEqual(["finish"]);
			expect(agentBefore?.maxTurns).toBe(1);

			phase = "unrestricted";
			const resumedOutcome = await new Promise((resolve) =>
				executor.start(
					{
						...baseEffect,
						id: "configure-reset:work:worker:1:2",
						recovery: {
							mode: "nudge",
							scope: "general",
							nudgeAttempt: 1,
							restartAttempt: 0,
							failure: { kind: "incomplete", message: "Finish the task" },
						},
					},
					resolve,
				),
			);
			expect(resumedOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(pingCalls).toBe(1);

			const agentAfterUnrestricted = await standalone.harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT);
			expect(agentAfterUnrestricted?.model).toEqual({ provider: "mock", modelId: "mock-model" });
			expect(agentAfterUnrestricted?.thinkingLevel).toBeUndefined();
			expect(agentAfterUnrestricted?.tools).toBeUndefined();
			expect(agentAfterUnrestricted?.maxTurns).toBeUndefined();

			// Also verify omitted `model` clears stored `model` via `null` on reconfigure
			phase = "no-model";
			const noModelOutcome = await new Promise((resolve) =>
				executor.start(
					{
						...baseEffect,
						id: "configure-reset:work:worker:1:3",
						recovery: {
							mode: "nudge",
							scope: "general",
							nudgeAttempt: 2,
							restartAttempt: 0,
							failure: { kind: "incomplete", message: "Retry without model" },
						},
					},
					resolve,
				),
			);
			expect(noModelOutcome).toMatchObject({ kind: "failed" });
			const agentAfterNoModel = await standalone.harness.snapshot(AgentDoc, conversationId, BACKGROUND_CONTEXT);
			expect(agentAfterNoModel?.model).toBeUndefined();
		} finally {
			await executor.dispose();
		}
	});

	it("classifies external abort as non-retryable runtime failure without nudging", async () => {
		const dir = await makeTempDir();
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		const mock = createMockModels((_context, options) => {
			startedResolve?.();
			return new Promise<AssistantMessage>((resolve) => {
				options?.signal?.addEventListener(
					"abort",
					() => resolve(makeAssistantMessage([], "aborted", { errorMessage: "Aborted externally" })),
					{ once: true },
				);
			});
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
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
		});

		const ast = parseChart({
			kind: "chart",
			id: "external-abort-chart",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: agent("worker", { task: "Long task", onFail: { nudge: 2, restart: 0 } }),
					transitions: { DONE: "done" },
				},
				done: final(),
			},
		});

		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: executor,
			workDir: dir,
			chartDir: dir,
		});
		try {
			const settled = start(runtime);
			await started;
			const conversationId = Number([...progress.sessions.values()][0]?.sessionId) as ConversationId;
			const conversation = await standalone.harness.conversation(conversationId, BACKGROUND_CONTEXT);
			expect(conversation).toBeDefined();
			await conversation?.abort(BACKGROUND_CONTEXT);

			const finished = await settled;
			expect(finished.projection.failure).toBeDefined();
			expect(finished.projection.failure?.error).toMatch(/aborted/i);
			// External abort must NOT trigger Hyperchart nudge retries.
			expect(mock.getCallCount()).toBe(1);
			const session = [...progress.sessions.values()][0];
			expect(session?.status).toBe("failed");
			const failedPatch = progress.patches.filter((entry) => entry.patch.status === "failed").at(-1);
			expect(failedPatch?.patch.error).toMatch(/aborted/i);
		} finally {
			await executor.dispose();
		}
	});

	it("classifies turn_limit as a non-retryable runtime failure and model_error as a provider failure", async () => {
		const dir = await makeTempDir();
		const stepTool = defineTool({
			name: "step",
			description: "Run one tool step",
			parameters: obj({}),
			async execute() {
				return { output: [{ type: "text", text: "stepped" }] };
			},
		});

		let mode: "turn_limit" | "rate_limit" | "bad_request" | "plain_text" = "turn_limit";
		const mock = createMockModels(() => {
			if (mode === "turn_limit") {
				return makeAssistantMessage([{ type: "toolCall", id: "s1", name: "step", arguments: {} }], "toolUse");
			}
			if (mode === "rate_limit") {
				return makeAssistantMessage([], "error", { errorMessage: "429 Too Many Requests: rate limit exceeded" });
			}
			if (mode === "bad_request") {
				return makeAssistantMessage([], "error", { errorMessage: "400 Invalid request payload" });
			}
			return makeAssistantMessage([{ type: "text", text: "Forgot to call finish" }], "stop");
		});

		const stepExt = defineExtension({ name: "step-ext", tools: [stepTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [stepExt],
			settings: { retry: { enabled: false } },
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => (mode === "turn_limit" ? { maxTurns: 1 } : {}),
		});

		const actionUid = { chart: "run-failure-chart", state: "work", action: "worker" };
		const makeEffect = (id: string, sessionId: string) => ({
			kind: "agent" as const,
			id,
			actionUid,
			sessionId,
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 1, restart: 0 } },
			task: "Do work",
			events: ["DONE"],
		});

		try {
			// 1. turn_limit -> hard non-retryable runtime failure (not provider)
			mode = "turn_limit";
			const turnLimitOutcome = await new Promise((resolve) =>
				executor.start(makeEffect("rf:1:1", "sess-turn-limit"), resolve),
			);
			expect(turnLimitOutcome).toEqual({
				kind: "failed",
				failure: {
					kind: "runtime",
					retryable: false,
					message: "Durable run reached turn limit (1 turn)",
				},
			});

			// 2. transient model_error -> retryable provider failure
			mode = "rate_limit";
			const transientOutcome = await new Promise((resolve) =>
				executor.start(makeEffect("rf:2:1", "sess-rate-limit"), resolve),
			);
			expect(transientOutcome).toEqual({
				kind: "failed",
				failure: {
					kind: "provider",
					retryable: true,
					message: "429 Too Many Requests: rate limit exceeded",
				},
			});

			// 3. non-transient model_error -> non-retryable provider failure
			mode = "bad_request";
			const badReqOutcome = await new Promise((resolve) =>
				executor.start(makeEffect("rf:3:1", "sess-bad-req"), resolve),
			);
			expect(badReqOutcome).toEqual({
				kind: "failed",
				failure: {
					kind: "provider",
					retryable: false,
					message: "400 Invalid request payload",
				},
			});

			// 4. Subsequent `done` turn in the same conversation after a prior failed run must NOT
			//    leak the stale `liveDoc.runFailure`; it classifies as `incomplete`.
			mode = "plain_text";
			const afterFailureOutcome = await new Promise((resolve) =>
				executor.start(
					{
						...makeEffect("rf:3:2", "sess-bad-req"),
						recovery: {
							mode: "nudge",
							scope: "general",
							nudgeAttempt: 1,
							restartAttempt: 0,
							failure: { kind: "provider", message: "Retry" },
						},
					},
					resolve,
				),
			);
			expect(afterFailureOutcome).toMatchObject({
				kind: "failed",
				failure: { kind: "incomplete", retryable: true },
			});
		} finally {
			await executor.dispose();
		}
	});

	it("classifies every RunFailureReason exhaustively", () => {
		expect(classifyDurableRunFailure({ reason: "model_error", detail: "upstream 503" })).toEqual({
			kind: "provider",
			message: "upstream 503",
		});
		expect(classifyDurableRunFailure({ reason: "model_error" }, "fallback err")).toEqual({
			kind: "provider",
			message: "fallback err",
		});
		expect(classifyDurableRunFailure({ reason: "aborted" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run was aborted",
		});
		expect(classifyDurableRunFailure({ reason: "reset" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable conversation was reset before answering",
		});
		expect(classifyDurableRunFailure({ reason: "turn_limit", detail: "3 turns" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run reached turn limit (3 turns)",
		});
		expect(classifyDurableRunFailure({ reason: "no_model", detail: "mock/missing" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "No model available: mock/missing",
		});
		expect(classifyDurableRunFailure({ reason: "faulted", detail: "boom" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run faulted: boom",
		});
		expect(classifyDurableRunFailure({ reason: "orphaned", detail: "missing_task" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run was orphaned (missing_task)",
		});
		expect(classifyDurableRunFailure({ reason: "interrupted", detail: "host stopped" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run was interrupted: host stopped",
		});
		expect(classifyDurableRunFailure({ reason: "restart_limit", detail: "5 restarts" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run exceeded restart limit: 5 restarts",
		});
		expect(classifyDurableRunFailure({ reason: "nothing_to_answer" })).toEqual({
			kind: "runtime",
			retryable: false,
			message: "Durable run had nothing to answer",
		});
	});

	it("keeps turnCount and toolCount monotonic past watch()'s 100-entry window and accumulates usage across nudge", async () => {
		const dir = await makeTempDir();
		const stepTool = defineTool({
			name: "step",
			description: "No-op step",
			parameters: obj({ n: str() }),
			async execute(args) {
				return { output: [{ type: "text", text: `step-${args.n}` }] };
			},
		});

		const firstRunSteps = 65; // 65 step calls + 1 finish = 66 turns, >130 entries (>100 watch window)
		const mock = createMockModels((_context, _opts, callIndex) => {
			if (callIndex < firstRunSteps) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: `s_${callIndex}`, name: "step", arguments: { n: String(callIndex) } }],
					"toolUse",
				);
			}
			if (callIndex === firstRunSteps) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_1", name: "finish", arguments: { event: "DONE" } }],
					"toolUse",
				);
			}
			if (callIndex === firstRunSteps + 1) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "s_nudge", name: "step", arguments: { n: "nudge" } }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_2", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const stepExt = defineExtension({ name: "step-ext", tools: [stepTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [stepExt],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
			resolveSessionOverrides: () => ({ maxTurns: 100 }),
		});

		const actionUid = { chart: "long-counters", state: "work", action: "worker" };
		const firstEffect = {
			kind: "agent" as const,
			id: "long-counters:work:worker:1:1",
			actionUid,
			sessionId: "sess-long-counters",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 1, restart: 0 } },
			task: "Run many steps",
			events: ["DONE"],
		};

		try {
			const firstOutcome = await new Promise((resolve) => executor.start(firstEffect, resolve));
			expect(firstOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });

			const firstPatches = progress.patches.filter((entry) => entry.effectId === firstEffect.id);
			let maxTurnsSeen = 0;
			let maxToolsSeen = 0;
			for (const { patch } of firstPatches) {
				if (patch.turnCount !== undefined) {
					expect(patch.turnCount).toBeGreaterThanOrEqual(maxTurnsSeen);
					maxTurnsSeen = patch.turnCount;
				}
				if (patch.toolCount !== undefined) {
					expect(patch.toolCount).toBeGreaterThanOrEqual(maxToolsSeen);
					maxToolsSeen = patch.toolCount;
				}
			}
			const firstSession = progress.sessions.get(`main:work:${firstEffect.id}`);
			expect(firstSession?.turnCount).toBe(66);
			expect(firstSession?.toolCount).toBe(66);
			expect(firstSession?.tokenCount).toBe(66 * 15);

			// Nudge in the same >130-entry conversation: counters must seed from full history
			// rather than dropping to watch()'s 50-entry initial window, and usage accumulates.
			const nudgeEffect = {
				...firstEffect,
				id: "long-counters:work:worker:1:2",
				recovery: {
					mode: "nudge" as const,
					scope: "validation" as const,
					nudgeAttempt: 1,
					restartAttempt: 0,
					failure: { kind: "validation" as const, message: "Add one more check" },
				},
			};
			const nudgeOutcome = await new Promise((resolve) => executor.start(nudgeEffect, resolve));
			expect(nudgeOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });

			const nudgePatches = progress.patches.filter(
				(entry) => entry.effectId === nudgeEffect.id && entry.patch.status !== "starting",
			);
			expect(nudgePatches.length).toBeGreaterThan(0);
			let nudgeTurnsSeen = 66;
			let nudgeToolsSeen = 66;
			for (const { patch } of nudgePatches) {
				if (patch.turnCount !== undefined) {
					expect(patch.turnCount).toBeGreaterThanOrEqual(nudgeTurnsSeen);
					nudgeTurnsSeen = patch.turnCount;
				}
				if (patch.toolCount !== undefined) {
					expect(patch.toolCount).toBeGreaterThanOrEqual(nudgeToolsSeen);
					nudgeToolsSeen = patch.toolCount;
				}
			}
			const nudgeSession = progress.sessions.get(`main:work:${nudgeEffect.id}`);
			expect(nudgeSession?.turnCount).toBe(68);
			expect(nudgeSession?.toolCount).toBe(68);
			expect(nudgeSession?.tokenCount).toBe(68 * 15);
		} finally {
			await executor.dispose();
		}
	});

	it("clears stale error and completedAt from SessionProgressSink on nudge", async () => {
		const dir = await makeTempDir();
		let releaseTool: (() => void) | undefined;
		let toolStartedResolve: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			toolStartedResolve = resolve;
		});
		const pauseTool = defineTool({
			name: "pause_step",
			description: "Pause mid-nudge",
			parameters: obj({}),
			async execute() {
				toolStartedResolve?.();
				await new Promise<void>((resolve) => {
					releaseTool = resolve;
				});
				return { output: [{ type: "text", text: "resumed" }] };
			},
		});

		const mock = createMockModels((_context, _opts, callIndex) => {
			if (callIndex === 0) {
				// First attempt ends without calling finish -> failed with error + completedAt
				return makeAssistantMessage([{ type: "text", text: "forgot finish" }], "stop");
			}
			if (callIndex === 1) {
				// Nudge attempt pauses mid-run so we can inspect live progress
				return makeAssistantMessage([{ type: "toolCall", id: "p1", name: "pause_step", arguments: {} }], "toolUse");
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const pauseExt = defineExtension({ name: "pause-ext", tools: [pauseTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [pauseExt],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
		});

		const actionUid = { chart: "nudge-progress", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "nudge-progress:work:worker:1:1",
			actionUid,
			sessionId: "sess-nudge-progress",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 1, restart: 0 } },
			task: "Complete the work",
			events: ["DONE"],
		};

		try {
			const firstOutcome = await new Promise((resolve) => executor.start(effect, resolve));
			expect(firstOutcome).toMatchObject({ kind: "failed" });
			const failedProgress = [...progress.sessions.values()][0];
			expect(failedProgress?.status).toBe("failed");
			expect(failedProgress?.error).toBeDefined();
			expect(failedProgress?.completedAt).toBeTypeOf("number");

			const nudgeDone = new Promise((resolve) =>
				executor.start(
					{
						...effect,
						recovery: {
							mode: "nudge",
							scope: "general",
							nudgeAttempt: 1,
							restartAttempt: 0,
							failure: { kind: "incomplete", message: "Call finish" },
						},
					},
					resolve,
				),
			);
			await toolStarted;
			const runningProgress = [...progress.sessions.values()][0];
			expect(runningProgress?.status).toBe("running");
			expect(runningProgress?.error).toBeUndefined();
			expect(runningProgress?.completedAt).toBeUndefined();

			releaseTool?.();
			expect(await nudgeDone).toEqual({ kind: "completed", event: { type: "DONE" } });
			const completedProgress = [...progress.sessions.values()][0];
			expect(completedProgress?.status).toBe("completed");
			expect(completedProgress?.error).toBeUndefined();
			expect(completedProgress?.completedAt).toBeTypeOf("number");
		} finally {
			await executor.dispose();
		}
	});

	it("marks active sessions cancelled in dispose() and surfaces abort failures as AggregateError", async () => {
		const dir = await makeTempDir();
		let toolStartedResolve: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			toolStartedResolve = resolve;
		});
		const hangTool = defineTool({
			name: "hang_step",
			description: "Hang until disposed",
			parameters: obj({}),
			async execute(_args, _api, context) {
				toolStartedResolve?.();
				await new Promise<void>((_resolve, reject) => {
					if (context.abortSignal?.aborted) {
						reject(new Error("aborted"));
						return;
					}
					context.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return { output: [{ type: "text", text: "never" }] };
			},
		});

		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "h1", name: "hang_step", arguments: {} }], "toolUse"),
		);
		const hangExt = defineExtension({ name: "hang-ext", tools: [hangTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [hangExt],
		});
		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
		});

		const outcomes: unknown[] = [];
		const actionUid = { chart: "dispose-progress", state: "work", action: "worker" };
		executor.start(
			{
				kind: "agent",
				id: "dispose-progress:work:worker:1:1",
				actionUid,
				sessionId: "sess-dispose-progress",
				action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "Hang forever",
				events: ["DONE"],
			},
			(outcome) => outcomes.push(outcome),
		);

		await toolStarted;
		const beforeDispose = [...progress.sessions.values()][0];
		expect(beforeDispose?.status).toBe("running");
		expect(beforeDispose?.completedAt).toBeUndefined();

		await executor.dispose();
		const afterDispose = [...progress.sessions.values()][0];
		expect(afterDispose?.status).toBe("cancelled");
		expect(afterDispose?.completedAt).toBeTypeOf("number");
		expect(afterDispose?.currentTool).toBeUndefined();
		expect(outcomes).toEqual([]);

		// Verify abort() failures during dispose() are reported as AggregateError instead of swallowed,
		// while still marking progress cancelled and closing owned resources.
		let secondStartedResolve: (() => void) | undefined;
		const secondStarted = new Promise<void>((resolve) => {
			secondStartedResolve = resolve;
		});
		const hangTool2 = defineTool({
			name: "hang_step_2",
			description: "Hang until disposed",
			parameters: obj({}),
			async execute(_args, _api, context) {
				secondStartedResolve?.();
				await new Promise<void>((_resolve, reject) => {
					if (context.abortSignal?.aborted) {
						reject(new Error("aborted"));
						return;
					}
					context.abortSignal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return { output: [{ type: "text", text: "never" }] };
			},
		});
		const mock2 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "h2", name: "hang_step_2", arguments: {} }], "toolUse"),
		);
		const hangExt2 = defineExtension({ name: "hang-ext-2", tools: [hangTool2] });
		const standalone2 = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock2.models,
			cwd: dir,
			extensions: [hangExt2],
		});
		const origCreate = standalone2.harness.createConversation.bind(standalone2.harness);
		const abortBoom = new Error("abort failed");
		standalone2.harness.createConversation = async (...args) => {
			const conv = await origCreate(...args);
			const origAbort = conv.abort.bind(conv);
			conv.abort = async (ctx) => {
				await origAbort(ctx);
				throw abortBoom;
			};
			return conv;
		};
		const progress2 = createMemoryProgressSink();
		const executor2 = new PiDurableAgentExecutor({
			harness: standalone2.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress2.sink,
		});
		const actionUid2 = { chart: "dispose-err", state: "work", action: "worker" };
		executor2.start(
			{
				kind: "agent",
				id: "dispose-err:work:worker:1:1",
				actionUid: actionUid2,
				sessionId: "sess-dispose-err",
				action: { uid: actionUid2, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "Hang forever",
				events: ["DONE"],
			},
			() => {},
		);
		await secondStarted;
		await expect(executor2.dispose()).rejects.toSatisfy(
			(err: unknown) => err instanceof AggregateError && err.errors.includes(abortBoom),
		);
		const afterErrDispose = [...progress2.sessions.values()][0];
		expect(afterErrDispose?.status).toBe("cancelled");
		expect(afterErrDispose?.completedAt).toBeTypeOf("number");
	});

	it("checks declared artifacts against overrides.cwd instead of executor workDir", async () => {
		const workDir = await makeTempDir();
		const overrideDir = await makeTempDir();

		const mock = createMockModels(async () => {
			await writeFile(join(overrideDir, "report.json"), JSON.stringify({ ok: true }));
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_cwd", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: workDir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({ cwd: overrideDir }),
		});

		const actionUid = { chart: "cwd-artifact", state: "work", action: "writer" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "cwd-artifact:work:writer:1:1",
						actionUid,
						sessionId: "sess-cwd-artifact",
						action: { uid: actionUid, kind: "agent", name: "writer", onFail: { nudge: 0, restart: 0 } },
						task: "Write report.json",
						events: ["DONE"],
						artifacts: [
							{
								name: "report",
								path: "report.json",
								shape: {
									kind: "jsonSchema",
									schema: {
										type: "object",
										properties: { ok: { const: true } },
										required: ["ok"],
										additionalProperties: false,
									},
								},
							},
						],
					},
					resolve,
				),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock.getCallCount()).toBe(1);
		} finally {
			await executor.dispose();
		}
	});

	it("fails with a runtime error when toolNames allowlist references unknown or unselected tools", async () => {
		const dir = await makeTempDir();
		const hiddenTool = defineTool({
			name: "secret_tool",
			description: "Only in unselected extension",
			parameters: obj({}),
			async execute() {
				return { output: [{ type: "text", text: "secret" }] };
			},
		});
		const extraExt = defineExtension({ name: "extra.ext", tools: [hiddenTool] });
		const mock = createMockModels(() => {
			throw new Error("Model should not be called when toolNames allowlist is invalid");
		});
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [extraExt],
		});

		let requestedTools: string[] = ["does_not_exist"];
		let requestedExtensions: readonly string[] | undefined;
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({
				tools: requestedTools,
				...(requestedExtensions === undefined ? {} : { extensions: requestedExtensions }),
			}),
		});

		const actionUid = { chart: "tool-allowlist", state: "work", action: "worker" };
		try {
			const unknownOutcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "tool-allowlist:work:worker:1:1",
						actionUid,
						sessionId: "sess-tool-unknown",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Work",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(unknownOutcome).toMatchObject({
				kind: "failed",
				failure: {
					kind: "runtime",
					retryable: false,
					message: expect.stringContaining("does_not_exist"),
				},
			});

			// A tool installed in Registry but excluded from this conversation's extensions must also fail.
			requestedTools = ["secret_tool"];
			requestedExtensions = [];
			const unselectedOutcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "tool-allowlist:work:worker:1:2",
						actionUid,
						sessionId: "sess-tool-unselected",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Work",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(unselectedOutcome).toMatchObject({
				kind: "failed",
				failure: {
					kind: "runtime",
					retryable: false,
					message: expect.stringContaining("secret_tool"),
				},
			});
			expect(mock.getCallCount()).toBe(0);
		} finally {
			await executor.dispose();
		}
	});

	it("refuses to resume a foreign ConversationId not registered in HyperchartSessionsDoc", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_res", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		// Simulate an unrelated user chat living in the same shared Harness.
		const foreignConversation = await standalone.harness.createConversation(
			{
				ownership: { kind: "ownerless" },
				agent: { instructions: "User personal chat", cwd: dir },
			},
			BACKGROUND_CONTEXT,
		);

		const progress = createMemoryProgressSink();
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
		});

		const actionUid = { chart: "resume-guard", state: "work", action: "worker" };
		try {
			const rejected = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-guard:work:worker:1:1",
						actionUid,
						sessionId: "sess-resume-foreign",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Work",
						events: ["DONE"],
						resume: { session: String(foreignConversation.id), message: "Continue" },
					},
					resolve,
				),
			);
			expect(rejected).toMatchObject({
				kind: "failed",
				failure: {
					kind: "runtime",
					retryable: false,
					message: expect.stringContaining("not registered in HyperchartSessionsDoc"),
				},
			});
			expect(mock.getCallCount()).toBe(0);
			const foreignAgent = await standalone.harness.snapshot(AgentDoc, foreignConversation.id, BACKGROUND_CONTEXT);
			expect(foreignAgent?.instructions).toBe("User personal chat");

			// Resuming a Hyperchart-owned conversation registered in HyperchartSessionsDoc still works.
			const initialOutcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-guard:work:worker:1:2",
						actionUid,
						sessionId: "sess-resume-owned",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "First pass",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(initialOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			const ownedSessionId = [...progress.sessions.values()].find((entry) => entry.sessionId !== undefined)?.sessionId;
			if (ownedSessionId === undefined) {
				throw new Error("Expected owned sessionId");
			}

			const resumedOutcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-guard:work:worker:1:3",
						actionUid,
						sessionId: "sess-resume-reentry",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Second pass",
						events: ["DONE"],
						resume: { session: ownedSessionId, message: "Continue owned conversation" },
					},
					resolve,
				),
			);
			expect(resumedOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock.getCallCount()).toBe(2);
		} finally {
			await executor.dispose();
		}
	});

	it("atomically creates a conversation and records its HyperchartSessionsDoc mapping in one commit", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_atom", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		let sawInit = false;
		let mappedImmediately: ConversationId | undefined;
		let standaloneCommitCalls = 0;
		const origCreate = standalone.harness.createConversation.bind(standalone.harness);
		const origCommit = standalone.harness.commit.bind(standalone.harness);
		standalone.harness.commit = ((...args: Parameters<typeof origCommit>) => {
			standaloneCommitCalls += 1;
			return origCommit(...args);
		}) as typeof standalone.harness.commit;
		standalone.harness.createConversation = async (options, ctx) => {
			sawInit = typeof options.init === "function";
			const conv = await origCreate(options, ctx);
			mappedImmediately = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-atomic"),
				BACKGROUND_CONTEXT,
			);
			return conv;
		};

		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "atomic-map", state: "work", action: "worker" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "atomic-map:work:worker:1:1",
						actionUid,
						sessionId: "sess-atomic",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Finish atomically",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(sawInit).toBe(true);
			expect(mappedImmediately).toBeTypeOf("number");
			expect(standaloneCommitCalls).toBe(0);
		} finally {
			await executor.dispose();
		}

		// Verify rollback atomicity: if init fails, neither conversation nor mapping is persisted.
		const failing = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		try {
			await expect(
				failing.harness.createConversation(
					{
						ownership: { kind: "ownerless" },
						init: async (tx, id) => {
							const doc = await tx.doc(HyperchartSessionsDoc);
							doc.conversations[durableSessionKey("main", "sess-rollback")] = id;
							throw new Error("boom in init");
						},
					},
					BACKGROUND_CONTEXT,
				),
			).rejects.toThrow("boom in init");

			const mapped = await lookupDurableConversationId(
				failing.harness,
				durableSessionKey("main", "sess-rollback"),
				BACKGROUND_CONTEXT,
			);
			expect(mapped).toBeUndefined();
			const existingConversations = await failing.harness.commit(
				(tx) => tx.scanConversations({}, 10),
				BACKGROUND_CONTEXT,
			);
			expect(existingConversations.items).toEqual([]);
		} finally {
			await failing.close();
		}
	});

	it("isolates HyperchartSessionsDoc mappings by branchId so forked branches get distinct conversations", async () => {
		expect(durableSessionKey("a:b", "c")).not.toBe(durableSessionKey("a", "b:c"));

		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_br", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		const mainExec = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const forkExec = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "fork-1",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "branch-key", state: "work", action: "worker" };
		const sharedEffect = {
			kind: "agent" as const,
			id: "branch-key:work:worker:1:1",
			actionUid,
			sessionId: "sess-forked",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Run on branch",
			events: ["DONE"],
		};

		try {
			const mainOutcome = await new Promise((resolve) => mainExec.start(sharedEffect, resolve));
			const forkOutcome = await new Promise((resolve) => forkExec.start(sharedEffect, resolve));
			expect(mainOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(forkOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock.getCallCount()).toBe(2);

			const mainId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-forked"),
				BACKGROUND_CONTEXT,
			);
			const forkId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("fork-1", "sess-forked"),
				BACKGROUND_CONTEXT,
			);
			expect(mainId).toBeTypeOf("number");
			expect(forkId).toBeTypeOf("number");
			expect(forkId).not.toBe(mainId);
		} finally {
			await mainExec.dispose();
			await forkExec.dispose();
			await standalone.close();
		}
	});

	it("only recovers finish recorded after the latest user input or reset", async () => {
		const dir = await makeTempDir();
		let calls = 0;
		const mock = createMockModels(() => {
			calls += 1;
			return makeAssistantMessage(
				[
					{
						type: "toolCall",
						id: `f_u_${calls}`,
						name: "finish",
						arguments: { event: calls === 1 ? "FIRST" : "SECOND" },
					},
				],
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
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "stale-finish", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "stale-finish:work:worker:1:1",
			actionUid,
			sessionId: "sess-stale-finish",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Complete turn",
			events: ["FIRST", "SECOND"],
		};

		try {
			const firstOutcome = await new Promise((resolve) => executor.start(effect, resolve));
			expect(firstOutcome).toEqual({ kind: "completed", event: { type: "FIRST" } });
			expect(calls).toBe(1);

			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-stale-finish"),
				BACKGROUND_CONTEXT,
			);
			expect(convId).toBeTypeOf("number");
			const conv = await standalone.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			expect(conv).toBeDefined();
			if (conv === undefined) {
				throw new Error("Expected conversation to exist");
			}

			// Immediately after turn 1, finish is after the latest UserEntry -> recoverable.
			const entriesAfterFirst = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			expect(await findCapturedFinishInEntries(entriesAfterFirst, effect)).toEqual({ type: "FIRST" });

			// Append a new UserEntry (simulating a reused conversation crashing before assistant replies).
			await conv.commit(async (tx) => {
				await tx.appendEntry(UserEntry, conv.id, {
					model: [{ role: "user", content: [{ type: "text", text: "New turn" }], timestamp: Date.now() }],
				});
			}, BACKGROUND_CONTEXT);

			const entriesAfterNewUser = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			expect(await findCapturedFinishInEntries(entriesAfterNewUser, effect)).toBeUndefined();

			// Re-running the executor on the same durable key for a new turn must NOT recover stale FIRST; it must call the model.
			const secondOutcome = await new Promise((resolve) =>
				executor.start({ ...effect, id: "stale-finish:work:worker:2:1" }, resolve),
			);
			expect(secondOutcome).toEqual({ kind: "completed", event: { type: "SECOND" } });
			expect(calls).toBe(2);

			// After reset (ResetEntry), earlier finish must also not be recovered.
			await conv.reset(undefined, BACKGROUND_CONTEXT);
			const entriesAfterReset = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			expect(await findCapturedFinishInEntries(entriesAfterReset, effect)).toBeUndefined();
		} finally {
			await executor.dispose();
		}
	});

	it("isolates two separate PiDurableAgentExecutors sharing one Harness with both identical and distinct events", async () => {
		const dir = await makeTempDir();
		let releaseA: (() => void) | undefined;
		let releaseB: (() => void) | undefined;
		let arrivedA: (() => void) | undefined;
		let arrivedB: (() => void) | undefined;
		const bothStarted = Promise.all([
			new Promise<void>((resolve) => {
				arrivedA = resolve;
			}),
			new Promise<void>((resolve) => {
				arrivedB = resolve;
			}),
		]);

		const finishSchemaFromContext = (context: TranscriptContext): unknown =>
			context.messages
				.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system")
				.flatMap((msg) => msg.toolsAdded ?? [])
				.find((tool) => tool.name === "finish")?.parameters;

		const seenSchemas = new Map<string, unknown>();
		const mock = createMockModels(async (context) => {
			const promptText = JSON.stringify(context.messages);
			if (promptText.includes("TASK_ALPHA_SAME")) {
				seenSchemas.set("TASK_ALPHA_SAME", finishSchemaFromContext(context));
				arrivedA?.();
				await new Promise<void>((resolve) => {
					releaseA = resolve;
				});
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_a1", name: "finish", arguments: { event: "DONE", output: { tag: "alpha" } } }],
					"toolUse",
				);
			}
			if (promptText.includes("TASK_BETA_SAME")) {
				seenSchemas.set("TASK_BETA_SAME", finishSchemaFromContext(context));
				arrivedB?.();
				await new Promise<void>((resolve) => {
					releaseB = resolve;
				});
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_b1", name: "finish", arguments: { event: "DONE", output: { count: 7 } } }],
					"toolUse",
				);
			}
			if (promptText.includes("TASK_EVENT_ONE")) {
				seenSchemas.set("TASK_EVENT_ONE", finishSchemaFromContext(context));
				arrivedA?.();
				await new Promise<void>((resolve) => {
					releaseA = resolve;
				});
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_e1", name: "finish", arguments: { event: "APPROVED" } }],
					"toolUse",
				);
			}
			seenSchemas.set("TASK_EVENT_TWO", finishSchemaFromContext(context));
			arrivedB?.();
			await new Promise<void>((resolve) => {
				releaseB = resolve;
			});
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_e2", name: "finish", arguments: { event: "REJECTED" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const installedNames = () =>
			standalone.registry
				.snapshot()
				.installed()
				.map((ext) => ext.name);
		expect(installedNames()).toEqual([HyperchartExtension.name]);

		const schemaRegistry = new SchemaRegistry();
		const schemaA = z.object({ tag: z.string() });
		const schemaB = z.object({ count: z.number().int() });
		const astA = parseChart(
			chart({
				kind: "chart",
				id: "shared-a",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker-a", { task: "TASK_ALPHA_SAME", reply: schemaA }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const astB = parseChart(
			chart({
				kind: "chart",
				id: "shared-b",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker-b", { task: "TASK_BETA_SAME", reply: schemaB }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const execA = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "branch-a",
			defaultModel: "mock/mock-model",
			schemaRegistry,
		});
		const execB = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "branch-b",
			defaultModel: "mock/mock-model",
			schemaRegistry,
		});

		try {
			// Part 1: Same event name ("DONE") with different reply schemas on two separate executors.
			const runtimeA = new ChartRuntime({
				ast: astA,
				branchId: "branch-a",
				logStore: new MemoryLogStore("branch-a"),
				agentExecutor: execA,
				workDir: dir,
				chartDir: dir,
				schemaRegistry,
			});
			const runtimeB = new ChartRuntime({
				ast: astB,
				branchId: "branch-b",
				logStore: new MemoryLogStore("branch-b"),
				agentExecutor: execB,
				workDir: dir,
				chartDir: dir,
				schemaRegistry,
			});

			const runA = start(runtimeA);
			const runB = start(runtimeB);
			await bothStarted;

			// Static architecture: Registry is never mutated at runtime (only HyperchartExtension).
			expect(installedNames()).toEqual([HyperchartExtension.name]);
			expect(JSON.stringify(seenSchemas.get("TASK_ALPHA_SAME"))).toContain('"tag"');
			expect(JSON.stringify(seenSchemas.get("TASK_ALPHA_SAME"))).not.toContain('"count"');
			expect(JSON.stringify(seenSchemas.get("TASK_BETA_SAME"))).toContain('"count"');
			expect(JSON.stringify(seenSchemas.get("TASK_BETA_SAME"))).not.toContain('"tag"');

			// Finish A first; B's HyperchartInvocationDoc and schema remain unaffected.
			releaseA?.();
			const finishedA = await runA;
			expect(finishedA.projection.failure).toBeUndefined();
			expect(finishedA.projection.results.work).toEqual({ tag: "alpha" });
			expect(installedNames()).toEqual([HyperchartExtension.name]);

			releaseB?.();
			const finishedB = await runB;
			expect(finishedB.projection.failure).toBeUndefined();
			expect(finishedB.projection.results.work).toEqual({ count: 7 });
			expect(installedNames()).toEqual([HyperchartExtension.name]);

			// Part 2: Distinct events ("APPROVED" vs "REJECTED") concurrently on the same two executors.
			const bothDistinctStarted = Promise.all([
				new Promise<void>((resolve) => {
					arrivedA = resolve;
				}),
				new Promise<void>((resolve) => {
					arrivedB = resolve;
				}),
			]);
			const actionUidA = { chart: "distinct", state: "work", action: "reviewer" };
			const actionUidB = { chart: "distinct", state: "work", action: "reviewer" };
			const effectA = {
				kind: "agent" as const,
				id: "distinct:work:reviewer:1:1",
				actionUid: actionUidA,
				sessionId: "same-session-id",
				action: { uid: actionUidA, kind: "agent" as const, name: "reviewer", onFail: { nudge: 0, restart: 0 } },
				task: "TASK_EVENT_ONE",
				events: ["APPROVED"],
			};
			const effectB = {
				kind: "agent" as const,
				id: "distinct:work:reviewer:1:1",
				actionUid: actionUidB,
				sessionId: "same-session-id",
				action: { uid: actionUidB, kind: "agent" as const, name: "reviewer", onFail: { nudge: 0, restart: 0 } },
				task: "TASK_EVENT_TWO",
				events: ["REJECTED"],
			};
			const outcomeAPromise = new Promise((resolve) => execA.start(effectA, resolve));
			const outcomeBPromise = new Promise((resolve) => execB.start(effectB, resolve));
			await bothDistinctStarted;

			expect(installedNames()).toEqual([HyperchartExtension.name]);
			expect(JSON.stringify(seenSchemas.get("TASK_EVENT_ONE"))).toContain('"APPROVED"');
			expect(JSON.stringify(seenSchemas.get("TASK_EVENT_ONE"))).not.toContain('"REJECTED"');
			expect(JSON.stringify(seenSchemas.get("TASK_EVENT_TWO"))).toContain('"REJECTED"');
			expect(JSON.stringify(seenSchemas.get("TASK_EVENT_TWO"))).not.toContain('"APPROVED"');

			releaseB?.();
			expect(await outcomeBPromise).toEqual({ kind: "completed", event: { type: "REJECTED" } });
			releaseA?.();
			expect(await outcomeAPromise).toEqual({ kind: "completed", event: { type: "APPROVED" } });
			expect(installedNames()).toEqual([HyperchartExtension.name]);
		} finally {
			await execA.dispose();
			await execB.dispose();
			await standalone.close();
		}
	});

	it("strips finish and isolates Hyperchart hooks from an unrelated user Conversation on a shared Harness", async () => {
		const dir = await makeTempDir();
		let holdStartedResolve: (() => void) | undefined;
		const holdStarted = new Promise<void>((resolve) => {
			holdStartedResolve = resolve;
		});
		let releaseHold: (() => void) | undefined;
		let secretToolCalls = 0;

		const holdTool = defineTool({
			name: "hold_hyperchart",
			description: "Holds the Hyperchart invocation open while a user conversation runs",
			parameters: obj({}),
			async execute() {
				holdStartedResolve?.();
				await new Promise<void>((resolve) => {
					releaseHold = resolve;
				});
				return { output: [{ type: "text", text: "released" }] };
			},
		});
		const secretTool = defineTool({
			name: "secret_custom",
			description: "Hyperchart invocation-only tool",
			parameters: obj({}),
			async execute() {
				secretToolCalls += 1;
				return { output: [{ type: "text", text: "secret-ok" }] };
			},
		});
		const stageExt = defineExtension({ name: "stage-ext", tools: [holdTool, secretTool] });

		const userPayloads: unknown[] = [];
		const userSystemMessages: Array<Extract<TranscriptContext["messages"][number], { role: "system" }>> = [];
		const emptyUserSystemMessages: Array<Extract<TranscriptContext["messages"][number], { role: "system" }>> = [];
		let userTurn = 0;
		let hcTurn = 0;
		const mock = createMockModels((context, options) => {
			const serialized = JSON.stringify(context.messages);
			if (serialized.includes("EMPTY_INSTRUCTIONS_PROMPT")) {
				emptyUserSystemMessages.push(
					...context.messages.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system"),
				);
				return makeAssistantMessage([{ type: "text", text: "empty-sys-ok" }], "stop");
			}
			if (serialized.includes("USER_CHAT_PROMPT")) {
				userTurn += 1;
				userSystemMessages.push(
					...context.messages.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system"),
				);
				if (userTurn === 1) {
					// User conversation attempts to call Hyperchart's finish and stage tool anyway.
					return makeAssistantMessage(
						[
							{ type: "toolCall", id: "u_fin", name: "finish", arguments: { event: "DONE" } },
							{ type: "toolCall", id: "u_sec", name: "secret_custom", arguments: {} },
						],
						"toolUse",
					);
				}
				// Because Hyperchart's afterTools hook must be a no-op for the user conversation,
				// the user conversation continues to turn 2 and produces a normal assistant answer.
				return makeAssistantMessage([{ type: "text", text: "user-chat-finished-normally" }], "stop");
			}
			hcTurn += 1;
			if (hcTurn === 1) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "hc_hold", name: "hold_hyperchart", arguments: {} }],
					"toolUse",
				);
			}
			if (hcTurn === 2) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "hc_sec", name: "secret_custom", arguments: {} }],
					"toolUse",
				);
			}
			void options;
			return makeAssistantMessage(
				[{ type: "toolCall", id: "hc_fin", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [stageExt],
			settings: { extensions: [HyperchartExtension] },
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({
				extensions: [stageExt],
				strictFinish: true,
				samplingParams: { temperature: 0.1 },
			}),
		});

		const actionUid = { chart: "user-iso", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "user-iso:work:worker:1:1",
			actionUid,
			sessionId: "sess-user-iso",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "HYPERCHART_TASK",
			events: ["DONE"],
		};

		try {
			let hcResolved = false;
			const hcOutcomePromise = new Promise((resolve) =>
				executor.start(effect, (outcome) => {
					hcResolved = true;
					resolve(outcome);
				}),
			);
			await holdStarted;

			// Registry stays static: only the host-installed stageExt and HyperchartExtension.
			expect(
				standalone.registry
					.snapshot()
					.installed()
					.map((ext) => ext.name),
			).toEqual([stageExt.name, HyperchartExtension.name]);

			// Create an ordinary user Conversation that inherits HyperchartExtension via settings.extensions.
			const payloadCountBeforeUser = mock.seenPayloads.length;
			const userConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "Ordinary user chat",
					},
				},
				BACKGROUND_CONTEXT,
			);
			const userSub = await userConv.submit({ type: "input", content: "USER_CHAT_PROMPT" }, BACKGROUND_CONTEXT);
			const userSettled = await userSub.wait(BACKGROUND_CONTEXT);
			await userConv.waitForIdle(BACKGROUND_CONTEXT);
			expect(userSettled.status).toBe("done");
			userPayloads.push(...mock.seenPayloads.slice(payloadCountBeforeUser));

			// beforeRequest must strip `finish` from toolsAdded completely.
			const userOfferedTools = userSystemMessages.flatMap((msg) => msg.toolsAdded ?? []).map((t) => t.name);
			expect(userOfferedTools).not.toContain("finish");

			// User chat's provider payload must NOT have Hyperchart's samplingParams or finish tool.
			expect(userPayloads.length).toBeGreaterThanOrEqual(1);
			for (const payload of userPayloads) {
				const record = payload as { temperature?: unknown; tools?: Array<{ function?: { name?: string } }> };
				expect(record.temperature).toBeUndefined();
				expect((record.tools ?? []).map((t) => t.function?.name)).not.toContain("finish");
			}
			// User chat continued past turn 1 (afterTools did not terminate its round) and answered normally.
			expect(userTurn).toBe(2);
			const userEntries = await readAllConversationEntries(userConv, BACKGROUND_CONTEXT);
			const userToolResults = userEntries
				.map((entry) => entry.model?.[0])
				.filter((msg): msg is Extract<NonNullable<typeof msg>, { role: "toolResult" }> => msg?.role === "toolResult");
			expect(userToolResults).toHaveLength(2);
			expect(userToolResults.every((msg) => msg.isError === true)).toBe(true);
			const finishToolResult = userToolResults.find((msg) => msg.toolName === "finish");
			expect(JSON.stringify(finishToolResult?.content)).toContain("finish tool is not enabled for this conversation");
			// Hyperchart's stage tool never ran for the user conversation, and Hyperchart was not completed!
			expect(secretToolCalls).toBe(0);
			expect(hcResolved).toBe(false);

			// User chat without instructions: stripping `finish` must also drop the resulting empty system message.
			const emptyConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
					},
				},
				BACKGROUND_CONTEXT,
			);
			const emptySub = await emptyConv.submit(
				{ type: "input", content: "EMPTY_INSTRUCTIONS_PROMPT" },
				BACKGROUND_CONTEXT,
			);
			expect((await emptySub.wait(BACKGROUND_CONTEXT)).status).toBe("done");
			expect(emptyUserSystemMessages).toEqual([]);

			// Now let Hyperchart finish normally.
			releaseHold?.();
			expect(await hcOutcomePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(secretToolCalls).toBe(1);
		} finally {
			releaseHold?.();
			await executor.dispose();
			await standalone.close();
		}
	});

	it("does not interfere with an unrelated user Conversation that defines its own finish tool", async () => {
		const dir = await makeTempDir();
		let userFinishCalls = 0;
		const userFinishTool = defineTool({
			name: "finish",
			description: "User-defined finish tool",
			parameters: obj({ summary: str() }),
			async execute(args) {
				userFinishCalls += 1;
				return { output: [{ type: "text", text: `user-finish:${args.summary}` }] };
			},
		});
		const userFinishExt = defineExtension({ name: "user-finish-ext", tools: [userFinishTool] });

		let userTurn = 0;
		const userOfferedFinishDescriptions: string[] = [];
		const mock = createMockModels((context) => {
			const serialized = JSON.stringify(context.messages);
			if (serialized.includes("USER_OWN_FINISH")) {
				userTurn += 1;
				const offeredFinish = context.messages
					.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system")
					.flatMap((msg) => msg.toolsAdded ?? [])
					.find((tool) => tool.name === "finish");
				if (offeredFinish !== undefined) {
					userOfferedFinishDescriptions.push(offeredFinish.description);
				}
				if (userTurn === 1) {
					return makeAssistantMessage(
						[{ type: "toolCall", id: "uf_1", name: "finish", arguments: { summary: "all good" } }],
						"toolUse",
					);
				}
				return makeAssistantMessage([{ type: "text", text: "user-turn-2-answer" }], "stop");
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "hc_f1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [userFinishExt],
			settings: { extensions: [userFinishExt] },
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({ extensions: [] }),
		});

		const actionUid = { chart: "own-finish", state: "work", action: "worker" };
		try {
			const userConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "User chat with custom finish tool",
					},
				},
				BACKGROUND_CONTEXT,
			);
			const userSub = await userConv.submit({ type: "input", content: "USER_OWN_FINISH" }, BACKGROUND_CONTEXT);
			expect((await userSub.wait(BACKGROUND_CONTEXT)).status).toBe("done");
			await userConv.waitForIdle(BACKGROUND_CONTEXT);

			expect(userOfferedFinishDescriptions).toEqual(["User-defined finish tool", "User-defined finish tool"]);
			expect(userFinishCalls).toBe(1);
			expect(userTurn).toBe(2);

			const hcOutcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "own-finish:work:worker:1:1",
						actionUid,
						sessionId: "sess-own-finish",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "HYPERCHART_OWN_FINISH",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(hcOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("restores the existing ConversationId on crash/reopen during a restart attempt without creating a duplicate", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "restart-crash.sqlite");
		const actionUid = { chart: "restart-crash", state: "work", action: "worker" };
		const restartEffect = {
			kind: "agent" as const,
			id: "restart-crash:work:worker:1:2",
			actionUid,
			sessionId: "sess-restart-1",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 1 } },
			task: "Complete after restart",
			events: ["DONE"],
			recovery: {
				mode: "restart" as const,
				scope: "validation" as const,
				nudgeAttempt: 0,
				restartAttempt: 1,
				failure: { kind: "validation" as const, message: "Try fresh" },
			},
		};
		const durableKey = durableSessionKey("main", restartEffect.sessionId);

		let holdStartedResolve: (() => void) | undefined;
		const holdStarted = new Promise<void>((resolve) => {
			holdStartedResolve = resolve;
		});
		const holdTool = defineTool({
			name: "hold_before_crash",
			description: "Simulates in-flight work before process crash",
			parameters: obj({}),
			async execute(_args, _api, context) {
				holdStartedResolve?.();
				await new Promise<void>((resolve) => {
					if (context.abortSignal?.aborted) {
						resolve();
						return;
					}
					context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { output: [{ type: "text", text: "aborted" }] };
			},
		});

		const mock1 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "h1", name: "hold_before_crash", arguments: {} }], "toolUse"),
		);
		const holdExt1 = defineExtension({ name: "hold-ext", tools: [holdTool] });
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [holdExt1],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		exec1.start(restartEffect, () => {});
		await holdStarted;
		const firstConvId = await lookupDurableConversationId(first.harness, durableKey, BACKGROUND_CONTEXT);
		expect(firstConvId).toBeTypeOf("number");
		await exec1.dispose();

		// Reopen SQLite and replay the exact same restart effect -> must reuse firstConvId, not create a duplicate.
		const mock2 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_r2", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const exec2 = new PiDurableAgentExecutor({
			harness: second.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		try {
			const outcome = await new Promise((resolve) => exec2.start(restartEffect, resolve));
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock2.getCallCount()).toBe(1);

			const secondConvId = await lookupDurableConversationId(second.harness, durableKey, BACKGROUND_CONTEXT);
			expect(secondConvId).toBe(firstConvId);

			const allConversations = await second.harness.commit((tx) => tx.scanConversations({}, 10), BACKGROUND_CONTEXT);
			expect(allConversations.items.map((item) => item.id)).toEqual([firstConvId]);
		} finally {
			await exec2.dispose();
		}
	});

	it("aborts a busy restored conversation first, recovers its committed finish, and skips configure/submit", async () => {
		const dir = await makeTempDir();
		let slowStartedResolve: (() => void) | undefined;
		const slowStarted = new Promise<void>((resolve) => {
			slowStartedResolve = resolve;
		});
		let finishCommittedResolve: (() => void) | undefined;
		const finishCommitted = new Promise<void>((resolve) => {
			finishCommittedResolve = resolve;
		});

		const preCrashExt = defineExtension({
			name: "pre-crash-tools",
			tools: [
				defineTool({
					name: "finish",
					description: "Pre-crash finish tool",
					parameters: obj({ event: str() }),
					async execute(args) {
						finishCommittedResolve?.();
						return {
							output: [{ type: "text", text: "Received." }],
							details: args,
						};
					},
				}),
				defineTool({
					name: "slow_sibling",
					description: "Blocks until conversation.abort() interrupts it",
					parameters: obj({}),
					async execute(_args, _api, context) {
						slowStartedResolve?.();
						await new Promise<void>((resolve) => {
							if (context.abortSignal?.aborted) {
								resolve();
								return;
							}
							context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
						});
						return { output: [{ type: "text", text: "stopped" }] };
					},
				}),
			],
		});

		let phase: "pre-crash" | "recovery" = "pre-crash";
		let recoveryModelCalls = 0;
		const mock = createMockModels(() => {
			if (phase === "recovery") {
				recoveryModelCalls += 1;
				throw new Error("Recovery must not invoke the model when finish is already committed");
			}
			return makeAssistantMessage(
				[
					{ type: "toolCall", id: "pre_fin", name: "finish", arguments: { event: "DONE" } },
					{ type: "toolCall", id: "pre_slow", name: "slow_sibling", arguments: {} },
				],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [preCrashExt],
		});

		const actionUid = { chart: "busy-restore", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "busy-restore:work:worker:1:1",
			actionUid,
			sessionId: "sess-busy-restore",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Finish task",
			events: ["DONE"],
		};
		const durableKey = durableSessionKey("main", effect.sessionId);

		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			loadDefinition: () => ({ name: "worker", systemPrompt: "post-recovery-instructions" }),
		});

		try {
			// Create a pre-existing busy conversation registered under durableKey where `finish`
			// has already committed its ToolResultEntry while `slow_sibling` is still running.
			const preConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "pre-crash-instructions",
						extensions: [preCrashExt],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await recordDurableConversationId(standalone.harness, durableKey, preConv.id, BACKGROUND_CONTEXT);
			await preConv.submit({ type: "input", content: "Original prompt", requestId: effect.id }, BACKGROUND_CONTEXT);
			await Promise.all([finishCommitted, slowStarted]);
			// Wait until finish's ToolResultEntry is actually committed in storage while slow_sibling keeps running.
			while (true) {
				const entries = await readAllConversationEntries(preConv, BACKGROUND_CONTEXT);
				if ((await findCapturedFinishInEntries(entries, effect)) !== undefined) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			phase = "recovery";
			const recovered = await new Promise((resolve) => executor.start(effect, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(recoveryModelCalls).toBe(0);

			// Because finish was recovered after abort(), configure() must NOT have been called.
			const agentDoc = await standalone.harness.snapshot(AgentDoc, preConv.id, BACKGROUND_CONTEXT);
			expect(agentDoc?.instructions).toBe("pre-crash-instructions");
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("returns undefined from steer() before task prompt submission, when idle, and during finishTurn without starting extra runs", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_s1", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		// Gate 1: pause right after `this.live.set(key, live)` on the initial "running" progress patch,
		// BEFORE conversation.submit(prompt) runs (`promptSubmitted === false`).
		let reachedBeforeSubmitResolve: (() => void) | undefined;
		const reachedBeforeSubmit = new Promise<void>((resolve) => {
			reachedBeforeSubmitResolve = resolve;
		});
		let releaseBeforeSubmit: (() => void) | undefined;
		let pausedBeforeSubmit = false;
		const baseProgress = createMemoryProgressSink();
		const gatedProgress: SessionProgressSink = {
			readSessionProgress: () => baseProgress.sink.readSessionProgress(),
			async patchSessionProgress(actionUid, effectId, patch, branchId) {
				const res = await baseProgress.sink.patchSessionProgress(actionUid, effectId, patch, branchId);
				if (!pausedBeforeSubmit && patch.status === "running" && patch.sessionId !== undefined) {
					pausedBeforeSubmit = true;
					reachedBeforeSubmitResolve?.();
					await new Promise<void>((resolve) => {
						releaseBeforeSubmit = resolve;
					});
				}
				return res;
			},
		};

		// Gate 2: pause right after submission settles + conversation is idle while `promptSubmitted` is still true
		// (exercises `whenIdle: "reject"` -> `ConversationIdle` -> `undefined`).
		let reachedIdleRaceResolve: (() => void) | undefined;
		const reachedIdleRace = new Promise<void>((resolve) => {
			reachedIdleRaceResolve = resolve;
		});
		let releaseIdleRace: (() => void) | undefined;

		// Gate 3: pause inside finishTurn() when reading UsageDoc (`promptSubmitted === false`, live still present).
		let reachedFinishTurnResolve: (() => void) | undefined;
		const reachedFinishTurn = new Promise<void>((resolve) => {
			reachedFinishTurnResolve = resolve;
		});
		let releaseFinishTurn: (() => void) | undefined;

		const originalCreateConversation = standalone.harness.createConversation.bind(standalone.harness);
		const originalSnapshot = standalone.harness.snapshot.bind(standalone.harness);
		const wrappedHarness = new Proxy(standalone.harness, {
			get(target, prop) {
				if (prop === "createConversation") {
					return async (...args: Parameters<typeof originalCreateConversation>) => {
						const conv = await originalCreateConversation(...args);
						const originalSubmit = conv.submit.bind(conv);
						return new Proxy(conv, {
							get(convTarget, convProp, convReceiver) {
								if (convProp === "submit") {
									return async (...submitArgs: Parameters<typeof originalSubmit>) => {
										const sub = await originalSubmit(...submitArgs);
										const draft = submitArgs[0];
										if (draft.type === "input" && draft.whenIdle === undefined) {
											const originalWait = sub.wait.bind(sub);
											return {
												...sub,
												async wait(ctx: Parameters<typeof originalWait>[0]) {
													const settled = await originalWait(ctx);
													await conv.waitForIdle(BACKGROUND_CONTEXT);
													reachedIdleRaceResolve?.();
													await new Promise<void>((resolve) => {
														releaseIdleRace = resolve;
													});
													return settled;
												},
											};
										}
										return sub;
									};
								}
								const value = Reflect.get(convTarget, convProp, convReceiver);
								return typeof value === "function" ? value.bind(convTarget) : value;
							},
						});
					};
				}
				if (prop === "snapshot") {
					return async (...args: unknown[]) => {
						const result = await (originalSnapshot as (...a: unknown[]) => Promise<unknown>)(...args);
						if (args[0] === UsageDoc) {
							reachedFinishTurnResolve?.();
							await new Promise<void>((resolve) => {
								releaseFinishTurn = resolve;
							});
						}
						return result;
					};
				}
				const value = Reflect.get(target, prop, target);
				return typeof value === "function" ? value.bind(target) : value;
			},
		});

		const executor = new PiDurableAgentExecutor({
			harness: wrappedHarness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: gatedProgress,
		});

		const actionUid = { chart: "steer-race", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "steer-race:work:worker:1:1",
			actionUid,
			sessionId: "sess-steer-race",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Single run",
			events: ["DONE"],
		};

		try {
			const donePromise = new Promise((resolve) => executor.start(effect, resolve));

			// 1) Before initial task prompt is submitted -> steer() returns undefined.
			await reachedBeforeSubmit;
			expect(await executor.steer("steer-race:work:worker", "too early")).toBeUndefined();
			releaseBeforeSubmit?.();

			// 2) Conversation is already idle while promptSubmitted is still true -> whenIdle: "reject" catches ConversationIdle.
			await reachedIdleRace;
			expect(await executor.steer("steer-race:work:worker", "after idle")).toBeUndefined();
			releaseIdleRace?.();

			// 3) Inside finishTurn() -> promptSubmitted already cleared -> steer() returns undefined.
			await reachedFinishTurn;
			expect(await executor.steer("steer-race:work:worker", "during finishTurn")).toBeUndefined();
			releaseFinishTurn?.();

			expect(await donePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
			// None of the three steer() calls started an extra model run.
			expect(mock.getCallCount()).toBe(1);
		} finally {
			releaseBeforeSubmit?.();
			releaseIdleRace?.();
			releaseFinishTurn?.();
			await executor.dispose();
			await standalone.close();
		}
	});

	it("runs finally cleanup and writes terminal SessionProgress strictly before calling emit()", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{ type: "text", text: "All done" },
					{ type: "toolCall", id: "f_ord", name: "finish", arguments: { event: "DONE" } },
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

		const baseProgress = createMemoryProgressSink();
		const asyncProgress: SessionProgressSink = {
			readSessionProgress: () => baseProgress.sink.readSessionProgress(),
			async patchSessionProgress(actionUid, effectId, patch, branchId) {
				await Promise.resolve();
				return baseProgress.sink.patchSessionProgress(actionUid, effectId, patch, branchId);
			},
		};

		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: asyncProgress,
		});

		const actionUid = { chart: "emit-order", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "emit-order:work:worker:1:1",
			actionUid,
			sessionId: "sess-emit-order",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Emit after cleanup",
			events: ["DONE"],
		};

		try {
			const installedBefore = standalone.registry
				.snapshot()
				.installed()
				.map((ext) => ext.name);
			let installedInsideEmit: string[] = [];
			let statusInsideEmit: string | undefined;
			let patchCountInsideEmit = 0;

			const outcome = await new Promise((resolve) =>
				executor.start(effect, (emitted) => {
					installedInsideEmit = standalone.registry
						.snapshot()
						.installed()
						.map((ext) => ext.name);
					statusInsideEmit = [...baseProgress.sessions.values()][0]?.status;
					patchCountInsideEmit = baseProgress.patches.length;
					resolve(emitted);
				}),
			);

			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(installedBefore).toEqual([HyperchartExtension.name]);
			expect(installedInsideEmit).toEqual([HyperchartExtension.name]);
			expect(
				standalone.registry
					.snapshot()
					.installed()
					.map((ext) => ext.name),
			).toEqual([HyperchartExtension.name]);
			expect(statusInsideEmit).toBe("completed");
			expect(baseProgress.patches.at(-1)?.patch.status).toBe("completed");

			// Wait briefly to confirm no late watch event overwrites terminal status back to "running".
			await new Promise((resolve) => setTimeout(resolve, 25));
			expect([...baseProgress.sessions.values()][0]?.status).toBe("completed");
			expect(baseProgress.patches.length).toBe(patchCountInsideEmit);
		} finally {
			await executor.dispose();
		}
	});

	it("preserves restarted conversation context on a subsequent validation nudge via ChartRuntime (mixed scopes)", async () => {
		const dir = await makeTempDir();
		await writeFile(
			join(dir, "checks.mjs"),
			`export function checkScore(event) {\n\treturn event.output?.score >= 10 ? true : { ok: false, reason: "score must be >= 10" };\n}\n`,
			"utf8",
		);
		const ScoreSchema = z.object({ score: z.number().int() });
		const registry = new SchemaRegistry();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "mixed-scope-recovery",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							task: "Compute a passing score",
							reply: ScoreSchema,
							onFail: { nudge: 0, restart: 1 },
							validation: {
								guard: tsImport("./checks.mjs", "checkScore"),
								onFail: { nudge: 1, restart: 0 },
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		let sawRestartContextOnValidationNudge = false;
		const mock = createMockModels((context, _opts, callIndex) => {
			if (callIndex === 0) {
				// 1st conversation: incomplete -> general onFail triggers restart (fresh sessionId)
				return makeAssistantMessage([{ type: "text", text: "Forgot to finish on first try" }], "stop");
			}
			if (callIndex === 1) {
				// 2nd conversation (restarted): emit marker + score rejected by validation guard
				return makeAssistantMessage(
					[
						{ type: "text", text: "RESTART_CONTEXT_MARKER" },
						{ type: "toolCall", id: "f_v1", name: "finish", arguments: { event: "DONE", output: { score: 1 } } },
					],
					"toolUse",
				);
			}
			// 3rd call (validation nudge): must stay in 2nd conversation and keep RESTART_CONTEXT_MARKER
			sawRestartContextOnValidationNudge = JSON.stringify(context.messages).includes("RESTART_CONTEXT_MARKER");
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_v2", name: "finish", arguments: { event: "DONE", output: { score: 42 } } }],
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
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			schemaRegistry: registry,
		});
		const logStore = new MemoryLogStore();
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore,
			agentExecutor: executor,
			workDir: dir,
			chartDir: dir,
			schemaRegistry: registry,
		});

		try {
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.work).toEqual({ score: 42 });
			expect(mock.getCallCount()).toBe(3);
			expect(sawRestartContextOnValidationNudge).toBe(true);

			const conversations = await standalone.harness.commit((tx) => tx.scanConversations({}, 10), BACKGROUND_CONTEXT);
			expect(conversations.items.length).toBe(2);
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("does not disturb another executor or mutate the shared Harness registry on dispose()", async () => {
		const dir = await makeTempDir();
		let releaseA: (() => void) | undefined;
		let releaseB: (() => void) | undefined;
		let arrivedA: (() => void) | undefined;
		let arrivedB: (() => void) | undefined;
		const aStarted = new Promise<void>((resolve) => {
			arrivedA = resolve;
		});
		const bStarted = new Promise<void>((resolve) => {
			arrivedB = resolve;
		});

		let calls = 0;
		const mock = createMockModels(async (_context, options) => {
			calls += 1;
			if (calls === 1) {
				arrivedA?.();
				await new Promise<void>((resolve) => {
					releaseA = resolve;
					options?.signal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return makeAssistantMessage([{ type: "text", text: "aborted A" }], "aborted");
			}
			arrivedB?.();
			await new Promise<void>((resolve) => {
				releaseB = resolve;
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_b", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const execA = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const execB = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUidA = { chart: "same-key-a", state: "work", action: "worker" };
		const actionUidB = { chart: "same-key-b", state: "work", action: "worker" };
		try {
			execA.start(
				{
					kind: "agent",
					id: "same-key:1:1",
					actionUid: actionUidA,
					sessionId: "colliding-session",
					action: { uid: actionUidA, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "TASK_A",
					events: ["DONE"],
				},
				() => {},
			);
			await aStarted;

			// Executor B takes over the same durableKey while A is still active.
			const bOutcomePromise = new Promise((resolve) =>
				execB.start(
					{
						kind: "agent",
						id: "same-key:2:1",
						actionUid: actionUidB,
						sessionId: "colliding-session",
						action: { uid: actionUidB, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "TASK_B",
						events: ["DONE"],
					},
					resolve,
				),
			);
			await bStarted;

			// Disposing A must leave the static shared registry untouched and let B finish cleanly.
			await execA.dispose();
			expect(
				standalone.registry
					.snapshot()
					.installed()
					.map((ext) => ext.name),
			).toEqual([HyperchartExtension.name]);
			releaseA?.();
			releaseB?.();

			const bOutcome = await bOutcomePromise;
			expect(bOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(calls).toBe(2);
			expect(
				standalone.registry
					.snapshot()
					.installed()
					.map((ext) => ext.name),
			).toEqual([HyperchartExtension.name]);
		} finally {
			await execA.dispose();
			await execB.dispose();
			await standalone.close();
		}
	});

	it("terminates an orphaned crashed Hyperchart conversation in one turn when a user chat submits on a reopened Harness", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "orphan-loop.sqlite");
		let arrivedFirst: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			arrivedFirst = resolve;
		});

		const mock1 = createMockModels(async (_context, options) => {
			arrivedFirst?.();
			await new Promise<void>((resolve) => {
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "crashed" }], "aborted");
		});
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "orphan-loop", state: "work", action: "worker" };
		exec1.start(
			{
				kind: "agent",
				id: "orphan-loop:work:worker:1:1",
				actionUid,
				sessionId: "sess-orphan-loop",
				action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "ORPHAN_HYPERCHART_TASK",
				events: ["DONE"],
			},
			() => {},
		);
		await firstStarted;
		const orphanConvId = await lookupDurableConversationId(
			first.harness,
			durableSessionKey("main", "sess-orphan-loop"),
			BACKGROUND_CONTEXT,
		);
		expect(orphanConvId).toBeTypeOf("number");

		// Simulate abrupt process crash: close Harness directly WITHOUT calling exec1.dispose().
		await first.close();

		// Reopen SQLite Harness WITHOUT starting a Hyperchart executor; user chat calls submit().
		let orphanModelCalls = 0;
		const mock2 = createMockModels((context) => {
			const serialized = JSON.stringify(context.messages);
			if (serialized.includes("USER_CHAT_HELLO")) {
				return makeAssistantMessage([{ type: "text", text: "Hello back!" }], "stop");
			}
			orphanModelCalls += 1;
			return makeAssistantMessage(
				[{ type: "toolCall", id: `f_orphan_${orphanModelCalls}`, name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});

		try {
			const userConv = await second.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { model: { provider: "mock", modelId: "mock-model" }, instructions: "User assistant" },
				},
				BACKGROUND_CONTEXT,
			);
			const sub = await userConv.submit({ type: "input", content: "USER_CHAT_HELLO" }, BACKGROUND_CONTEXT);
			const settled = await sub.wait(BACKGROUND_CONTEXT);
			expect(settled.status).toBe("done");

			await second.harness.waitForIdle(BACKGROUND_CONTEXT);
			// Static HyperchartExtension afterTools hook must terminate the orphaned
			// conversation immediately after its first finish tool call instead of looping.
			expect(orphanModelCalls).toBeLessThanOrEqual(1);
			const liveDoc = await second.harness.snapshot(LiveDoc, orphanConvId as ConversationId, BACKGROUND_CONTEXT);
			expect(liveDoc?.run).toBeUndefined();
		} finally {
			await second.close();
		}
	});

	it("cleanly aborts orphaned Hyperchart conversations on reopen via abortOrphanedHyperchartConversations()", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "orphan-abort.sqlite");
		let arrivedFirst: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			arrivedFirst = resolve;
		});

		const mock1 = createMockModels(async (_context, options) => {
			arrivedFirst?.();
			await new Promise<void>((resolve) => {
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "crashed" }], "aborted");
		});
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "orphan-abort", state: "work", action: "worker" };
		exec1.start(
			{
				kind: "agent",
				id: "orphan-abort:work:worker:1:1",
				actionUid,
				sessionId: "sess-orphan-abort",
				action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "ORPHAN_ABORT_TASK",
				events: ["DONE"],
			},
			() => {},
		);
		await firstStarted;
		const orphanConvId = await lookupDurableConversationId(
			first.harness,
			durableSessionKey("main", "sess-orphan-abort"),
			BACKGROUND_CONTEXT,
		);
		expect(orphanConvId).toBeTypeOf("number");

		// Simulate abrupt crash without executor.dispose().
		await first.close();

		let orphanModelCalls = 0;
		const mock2 = createMockModels((context) => {
			if (JSON.stringify(context.messages).includes("USER_CHAT_AFTER_ABORT")) {
				return makeAssistantMessage([{ type: "text", text: "User reply" }], "stop");
			}
			orphanModelCalls += 1;
			return makeAssistantMessage([{ type: "text", text: "unexpected orphan call" }], "stop");
		});
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});

		try {
			const abortedIds = await abortOrphanedHyperchartConversations(second.harness, BACKGROUND_CONTEXT);
			expect(abortedIds).toEqual([orphanConvId]);

			const liveDoc = await second.harness.snapshot(LiveDoc, orphanConvId as ConversationId, BACKGROUND_CONTEXT);
			expect(liveDoc?.run).toBeUndefined();

			// Subsequent user chat works cleanly without waking the aborted Hyperchart conversation.
			const userConv = await second.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { model: { provider: "mock", modelId: "mock-model" }, instructions: "User assistant" },
				},
				BACKGROUND_CONTEXT,
			);
			const sub = await userConv.submit({ type: "input", content: "USER_CHAT_AFTER_ABORT" }, BACKGROUND_CONTEXT);
			expect((await sub.wait(BACKGROUND_CONTEXT)).status).toBe("done");
			await second.harness.waitForIdle(BACKGROUND_CONTEXT);
			expect(orphanModelCalls).toBe(0);
		} finally {
			await second.close();
		}
	});

	it("aborts parked static tools on restore and preserves `this` in tool cancel()", async () => {
		const dir = await makeTempDir();
		let cancelThisMatchesTool = false;
		let cancelInvoked = false;
		let toolStartedResolve: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			toolStartedResolve = resolve;
		});

		const baseCancelableTool = defineTool({
			name: "cancelable_work",
			description: "Parked tool with stateful cancel handler",
			parameters: obj({}),
			async execute() {
				toolStartedResolve?.();
				return { kind: "sleep", until: Date.now() + 60_000, checkpoint: { started: true } };
			},
			async cancel() {
				cancelInvoked = true;
				cancelThisMatchesTool = this === baseCancelableTool;
			},
		});

		const actionUid = { chart: "cancel-this", state: "work", action: "worker" };
		const durableKey = durableSessionKey("main", "sess-cancel-this");
		const preExt = defineExtension({
			name: "cancel-this-ext",
			tools: [baseCancelableTool],
		});

		let phase: "pre" | "recovery" = "pre";
		const mock = createMockModels(() => {
			if (phase === "pre") {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "c1", name: "cancelable_work", arguments: {} }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [preExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({ extensions: [preExt] }),
		});

		try {
			const preConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "pre-restore",
						extensions: [preExt],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await recordDurableConversationId(standalone.harness, durableKey, preConv.id, BACKGROUND_CONTEXT);
			await preConv.submit({ type: "input", content: "start tool" }, BACKGROUND_CONTEXT);
			await toolStarted;
			while (true) {
				const inspection = await standalone.harness.inspect(BACKGROUND_CONTEXT);
				if (inspection.tasks.some((task) => task.state.kind === "sleeping")) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			phase = "recovery";
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "cancel-this:work:worker:1:2",
						actionUid,
						sessionId: "sess-cancel-this",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 1, restart: 0 } },
						task: "Finish cleanly",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(cancelInvoked).toBe(true);
			expect(cancelThisMatchesTool).toBe(true);
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("recovers a crashed nudge via requestId without extra model calls while refusing stale finish on a new nudge", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "nudge-request-id.sqlite");
		const actionUid = { chart: "nudge-req-id", state: "work", action: "worker" };

		const effect1 = {
			kind: "agent" as const,
			id: "nudge-req-id:work:worker:1:1",
			actionUid,
			sessionId: "sess-nudge-req",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 2, restart: 0 } },
			task: "Produce event",
			events: ["FIRST", "SECOND"],
		};
		const nudgeEffect2 = {
			...effect1,
			id: "nudge-req-id:work:worker:1:2",
			recovery: {
				mode: "nudge" as const,
				scope: "validation" as const,
				nudgeAttempt: 1,
				restartAttempt: 0,
				failure: { kind: "validation" as const, message: "FIRST was rejected by guard; emit SECOND" },
			},
		};

		let callCount1 = 0;
		const mock1 = createMockModels(() => {
			callCount1 += 1;
			return makeAssistantMessage(
				[
					{
						type: "toolCall",
						id: `f_${callCount1}`,
						name: "finish",
						arguments: { event: callCount1 === 1 ? "FIRST" : "SECOND" },
					},
				],
				"toolUse",
			);
		});
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		// 1. Initial attempt commits finish("FIRST").
		const outcome1 = await new Promise((resolve) => exec1.start(effect1, resolve));
		expect(outcome1).toEqual({ kind: "completed", event: { type: "FIRST" } });
		expect(callCount1).toBe(1);

		// 2. Fresh nudge after guard rejection (new effect.id) must NOT recover stale FIRST; it must call model -> SECOND.
		const outcome2 = await new Promise((resolve) => exec1.start(nudgeEffect2, resolve));
		expect(outcome2).toEqual({ kind: "completed", event: { type: "SECOND" } });
		expect(callCount1).toBe(2);
		await exec1.dispose();

		// 3. Reopen SQLite and replay nudgeEffect2 (simulating crash after finish committed on nudge):
		//    submissionByRequest(convId, nudgeEffect2.id) exists -> recovers SECOND with 0 model calls!
		const mock2 = createMockModels(() => {
			throw new Error("Should not call model when nudge finish was already committed for this effect.id");
		});
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const exec2 = new PiDurableAgentExecutor({
			harness: second.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const recovered = await new Promise((resolve) => exec2.start(nudgeEffect2, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "SECOND" } });
			expect(mock2.getCallCount()).toBe(0);
		} finally {
			await exec2.dispose();
		}
	});

	it("waits for slow SessionProgressSink detach before marking cancelled and propagates abort() failures in cancel()", async () => {
		const dir = await makeTempDir();
		let toolStartedResolve: (() => void) | undefined;
		const toolStarted = new Promise<void>((resolve) => {
			toolStartedResolve = resolve;
		});
		const slowTool = defineTool({
			name: "slow_step",
			description: "Wait until aborted",
			parameters: obj({}),
			async execute(_args, _api, context) {
				toolStartedResolve?.();
				await new Promise<void>((resolve) => {
					context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { output: [{ type: "text", text: "aborted" }] };
			},
		});

		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "s1", name: "slow_step", arguments: {} }], "toolUse"),
		);
		const slowExt = defineExtension({ name: "slow-ext", tools: [slowTool] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [slowExt],
		});

		const baseProgress = createMemoryProgressSink();
		const slowProgress: SessionProgressSink = {
			readSessionProgress: () => baseProgress.sink.readSessionProgress(),
			async patchSessionProgress(actionUid, effectId, patch, branchId) {
				if (patch.status === "running") {
					await new Promise((resolve) => setTimeout(resolve, 25));
				}
				return baseProgress.sink.patchSessionProgress(actionUid, effectId, patch, branchId);
			},
		};
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: slowProgress,
		});

		const actionUid = { chart: "cancel-race", state: "work", action: "worker" };
		try {
			executor.start(
				{
					kind: "agent",
					id: "cancel-race:work:worker:1:1",
					actionUid,
					sessionId: "sess-cancel-race",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Run slowly",
					events: ["DONE"],
				},
				() => {},
			);
			await toolStarted;
			await executor.cancel(actionUid);
			// Wait past the slow running patch delay and confirm status stays strictly "cancelled".
			await new Promise((resolve) => setTimeout(resolve, 45));
			expect([...baseProgress.sessions.values()][0]?.status).toBe("cancelled");
			expect(baseProgress.patches.at(-1)?.patch.status).toBe("cancelled");

			// Second case: explicit cancel() must propagate abort() failures instead of swallowing them.
			let tool2StartedResolve: (() => void) | undefined;
			const tool2Started = new Promise<void>((resolve) => {
				tool2StartedResolve = resolve;
			});
			const hangTool2 = defineTool({
				name: "slow_step",
				description: "Hang",
				parameters: obj({}),
				async execute(_args, _api, context) {
					tool2StartedResolve?.();
					await new Promise<void>((resolve) => {
						context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
					});
					return { output: [{ type: "text", text: "stopped" }] };
				},
			});
			const hangExt2 = defineExtension({ name: "hang-ext-2", tools: [hangTool2] });
			const standalone2 = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [hangExt2],
			});
			const origCreate = standalone2.harness.createConversation.bind(standalone2.harness);
			let realAbort: ((ctx: typeof BACKGROUND_CONTEXT) => Promise<unknown>) | undefined;
			standalone2.harness.createConversation = async (...args) => {
				const conv = await origCreate(...args);
				realAbort = conv.abort.bind(conv);
				conv.abort = async () => {
					throw new Error("Explicit cancel abort boom");
				};
				return conv;
			};
			const exec2 = new PiDurableAgentExecutor({
				harness: standalone2.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid2 = { chart: "cancel-err", state: "work", action: "worker" };
			try {
				exec2.start(
					{
						kind: "agent",
						id: "cancel-err:work:worker:1:1",
						actionUid: actionUid2,
						sessionId: "sess-cancel-err",
						action: { uid: actionUid2, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Fail abort on cancel",
						events: ["DONE"],
					},
					() => {},
				);
				await tool2Started;
				await expect(exec2.cancel(actionUid2)).rejects.toSatisfy((error: unknown) => {
					return (
						error instanceof AggregateError &&
						error.errors.some((err) => err instanceof Error && err.message.includes("Explicit cancel abort boom"))
					);
				});
			} finally {
				await realAbort?.(BACKGROUND_CONTEXT).catch(() => undefined);
				await exec2.dispose().catch(() => undefined);
				await standalone2.close();
			}
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("prioritizes unanswered external abort over a prior rejected finish in a parallel tool round", async () => {
		const dir = await makeTempDir();
		let slowStartedResolve: (() => void) | undefined;
		const slowStarted = new Promise<void>((resolve) => {
			slowStartedResolve = resolve;
		});
		const slowSibling = defineTool({
			name: "slow_sibling",
			description: "Blocks until external abort",
			parameters: obj({}),
			async execute(_args, _api, context) {
				slowStartedResolve?.();
				await new Promise<void>((resolve) => {
					context.abortSignal?.addEventListener("abort", () => resolve(), { once: true });
				});
				return { output: [{ type: "text", text: "aborted" }] };
			},
		});

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{ type: "toolCall", id: "f_bad", name: "finish", arguments: { event: "INVALID_EVENT" } },
					{ type: "toolCall", id: "s_1", name: "slow_sibling", arguments: {} },
				],
				"toolUse",
			),
		);
		const slowSiblingExt = defineExtension({ name: "slow-sibling-ext", tools: [slowSibling] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [slowSiblingExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "abort-beats-reject", state: "work", action: "worker" };
		try {
			const outcomePromise = new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "abort-beats-reject:work:worker:1:1",
						actionUid,
						sessionId: "sess-abort-beats-reject",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 2, restart: 0 } },
						task: "Parallel finish + slow tool",
						events: ["DONE"],
					},
					resolve,
				),
			);
			await slowStarted;
			// Wait a tick so rejected finish sets sink.rejection while slow_sibling is still running.
			await new Promise((resolve) => setTimeout(resolve, 20));
			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-abort-beats-reject"),
				BACKGROUND_CONTEXT,
			);
			const conv = await standalone.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			await conv?.abort(BACKGROUND_CONTEXT);

			const outcome = await outcomePromise;
			expect(outcome).toMatchObject({
				kind: "failed",
				failure: { kind: "runtime", retryable: false },
			});
			expect((outcome as { failure: { message: string } }).failure.message).toMatch(/aborted/i);
		} finally {
			await executor.dispose();
		}
	});

	it("suppresses emitting irreversible failed outcome when Harness is closed before executor.dispose()", async () => {
		const dir = await makeTempDir();
		let startedResolve: (() => void) | undefined;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		const mock = createMockModels(async (_context, options) => {
			startedResolve?.();
			await new Promise<void>((resolve) => {
				options?.signal?.addEventListener("abort", () => resolve(), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "interrupted" }], "aborted");
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "harness-closed", state: "work", action: "worker" };
		const emitted: unknown[] = [];
		try {
			executor.start(
				{
					kind: "agent",
					id: "harness-closed:work:worker:1:1",
					actionUid,
					sessionId: "sess-harness-closed",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Wait while host closes harness",
					events: ["DONE"],
				},
				(outcome) => {
					emitted.push(outcome);
				},
			);
			await started;

			// Host closes Harness BEFORE disposing executor.
			await standalone.close();
			await new Promise((resolve) => setTimeout(resolve, 30));
			expect(emitted).toEqual([]);
		} finally {
			await expect(executor.dispose()).resolves.toBeUndefined();
		}
	});

	it("records HyperchartSessionsDoc mapping under the new durableKey on resume.session so nudges reuse the resumed conversation", async () => {
		const dir = await makeTempDir();
		let sawResumeContextOnNudge = false;
		const mock = createMockModels((context, _opts, callIndex) => {
			if (callIndex === 0) {
				return makeAssistantMessage(
					[
						{ type: "text", text: "VISIT1_MARKER" },
						{ type: "toolCall", id: "f_v1", name: "finish", arguments: { event: "DONE" } },
					],
					"toolUse",
				);
			}
			if (callIndex === 1) {
				// Resumed visit returns plain text -> incomplete -> triggers nudge without resume.session
				return makeAssistantMessage([{ type: "text", text: "VISIT2_INCOMPLETE" }], "stop");
			}
			const serialized = JSON.stringify(context.messages);
			sawResumeContextOnNudge = serialized.includes("VISIT1_MARKER") && serialized.includes("VISIT2_INCOMPLETE");
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_v2", name: "finish", arguments: { event: "DONE" } }],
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
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "resume-nudge", state: "work", action: "worker" };
		try {
			// Visit 1 creates conversation C1 under sess-v1.
			const v1 = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-nudge:work:worker:1:1",
						actionUid,
						sessionId: "sess-v1",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 1, restart: 0 } },
						task: "Visit 1",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(v1).toEqual({ kind: "completed", event: { type: "DONE" } });
			const conv1Id = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-v1"),
				BACKGROUND_CONTEXT,
			);
			expect(conv1Id).toBeTypeOf("number");

			// Visit 2 explicitly resumes C1 under new sessionId "sess-v2", and fails incomplete.
			const v2 = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-nudge:work:worker:2:1",
						actionUid,
						sessionId: "sess-v2",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 1, restart: 0 } },
						task: "Visit 2",
						events: ["DONE"],
						resume: { session: String(conv1Id), message: "Continue visit 2" },
					},
					resolve,
				),
			);
			expect(v2).toMatchObject({ kind: "failed", failure: { kind: "incomplete", retryable: true } });

			// Nudge for Visit 2 carries sess-v2 (no resume field) -> must find C1 via HyperchartSessionsDoc!
			const v2Nudge = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "resume-nudge:work:worker:2:2",
						actionUid,
						sessionId: "sess-v2",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 1, restart: 0 } },
						task: "Visit 2",
						events: ["DONE"],
						recovery: {
							mode: "nudge",
							scope: "general",
							nudgeAttempt: 1,
							restartAttempt: 0,
							failure: { kind: "incomplete", message: "Please call finish" },
						},
					},
					resolve,
				),
			);
			expect(v2Nudge).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(sawResumeContextOnNudge).toBe(true);
			const convs = await standalone.harness.commit((tx) => tx.scanConversations({}, 10), BACKGROUND_CONTEXT);
			expect(convs.items.length).toBe(1);
		} finally {
			await executor.dispose();
		}
	});

	it("validates Extension objects in resolveExt against the Harness registry", async () => {
		const dir = await makeTempDir();
		const installedExt = defineExtension({ name: "my-ext" });
		const duplicateNameExt = defineExtension({ name: "my-ext" });
		const uninstalledExt = defineExtension({ name: "never-installed-ext" });

		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [installedExt],
		});

		let selectedExt: typeof installedExt = uninstalledExt;
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () => ({ extensions: [selectedExt] }),
		});

		const actionUid = { chart: "ext-validate", state: "work", action: "worker" };
		try {
			selectedExt = uninstalledExt;
			const outcome1 = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "ext-validate:work:worker:1:1",
						actionUid,
						sessionId: "sess-ext-1",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Run",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome1).toMatchObject({
				kind: "failed",
				failure: { kind: "runtime", retryable: false },
			});
			expect((outcome1 as { failure: { message: string } }).failure.message).toContain(
				"Pi Durable extension 'never-installed-ext' is not installed in the Harness registry",
			);

			selectedExt = duplicateNameExt;
			const outcome2 = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "ext-validate:work:worker:2:1",
						actionUid,
						sessionId: "sess-ext-2",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Run",
						events: ["DONE"],
					},
					resolve,
				),
			);
			// Pi Roam wraps installed extensions via object spread (`{ ...ext, tools }`), so matching
			// by extension name must succeed even when the object identity differs.
			expect(outcome2).toEqual({ kind: "completed", event: { type: "DONE" } });
		} finally {
			await executor.dispose();
		}
	});

	it("isolates emit() throws from failure handling without double-emitting or causing unhandled rejections", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f1", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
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
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
		});

		const unhandled: unknown[] = [];
		const onUnhandled = (reason: unknown) => {
			unhandled.push(reason);
		};
		process.on("unhandledRejection", onUnhandled);

		const actionUid = { chart: "emit-throw", state: "work", action: "worker" };
		let emitCalls = 0;
		let emitRanResolve: (() => void) | undefined;
		const emitRan = new Promise<void>((resolve) => {
			emitRanResolve = resolve;
		});

		try {
			executor.start(
				{
					kind: "agent",
					id: "emit-throw:work:worker:1:1",
					actionUid,
					sessionId: "sess-emit-throw",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Complete then emit throws",
					events: ["DONE"],
				},
				() => {
					emitCalls += 1;
					emitRanResolve?.();
					throw new Error("Caller emit exploded");
				},
			);
			await emitRan;
			await new Promise((resolve) => setTimeout(resolve, 30));

			expect(emitCalls).toBe(1);
			expect(unhandled).toEqual([]);
			expect([...progress.sessions.values()][0]?.status).toBe("completed");
		} finally {
			process.off("unhandledRejection", onUnhandled);
			await executor.dispose();
		}
	});

	it("returns undefined from steer() once finish is already accepted during a parallel tool round", async () => {
		const dir = await makeTempDir();
		let releaseSibling: (() => void) | undefined;
		let siblingStartedResolve: (() => void) | undefined;
		const siblingStarted = new Promise<void>((resolve) => {
			siblingStartedResolve = resolve;
		});
		const slowSibling = defineTool({
			name: "slow_sibling",
			description: "Runs alongside accepted finish",
			parameters: obj({}),
			async execute() {
				siblingStartedResolve?.();
				await new Promise<void>((resolve) => {
					releaseSibling = resolve;
				});
				return { output: [{ type: "text", text: "done" }] };
			},
		});

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{ type: "toolCall", id: "f_ok", name: "finish", arguments: { event: "DONE" } },
					{ type: "toolCall", id: "s_ok", name: "slow_sibling", arguments: {} },
				],
				"toolUse",
			),
		);
		const slowSiblingExt = defineExtension({ name: "slow-sibling-ext", tools: [slowSibling] });
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [slowSiblingExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "steer-after-finish", state: "work", action: "worker" };
		try {
			const donePromise = new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "steer-after-finish:work:worker:1:1",
						actionUid,
						sessionId: "sess-steer-after-finish",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Parallel finish + slow tool",
						events: ["DONE"],
					},
					resolve,
				),
			);
			await siblingStarted;
			// Wait until finish has committed its result while slow_sibling is still running.
			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-steer-after-finish"),
				BACKGROUND_CONTEXT,
			);
			const conv = await standalone.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			while (conv !== undefined) {
				const entries = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
				if (entries.some((entry) => entry.model?.[0]?.role === "toolResult" && entry.model[0].toolName === "finish")) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 5));
			}

			const steered = await executor.steer("steer-after-finish:work:worker", "late steer");
			expect(steered).toBeUndefined();

			releaseSibling?.();
			expect(await donePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock.getCallCount()).toBe(1);
		} finally {
			await executor.dispose();
		}
	});

	it("delivers the full task prompt after a crash between createConversation and submit (P1-A)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "crash-before-submit.sqlite");
		const actionUid = { chart: "crash-before-submit", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "crash-before-submit:work:worker:1:1",
			actionUid,
			sessionId: "sess-empty-restored",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "UNIQUE_TASK_PAYLOAD_42",
			events: ["DONE"],
		};

		// First run: close Harness right when patchProgress({ status: "running" }) runs after
		// createConversation committed the empty conversation + mapping, before submit().
		const mock1 = createMockModels(() => {
			throw new Error("Model should not be called before submit");
		});
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		let closedResolve: (() => void) | undefined;
		const closedPromise = new Promise<void>((resolve) => {
			closedResolve = resolve;
		});
		let closedOnce = false;
		const baseProgress = createMemoryProgressSink();
		const crashSink: SessionProgressSink = {
			readSessionProgress: () => baseProgress.sink.readSessionProgress(),
			async patchSessionProgress(uid, id, patch, branchId) {
				const result = await baseProgress.sink.patchSessionProgress(uid, id, patch, branchId);
				if (!closedOnce && patch.status === "running" && patch.sessionId !== undefined) {
					closedOnce = true;
					await first.harness.close(BACKGROUND_CONTEXT);
					closedResolve?.();
				}
				return result;
			},
		};
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: crashSink,
		});
		const firstOutcomes: unknown[] = [];
		exec1.start(effect, (outcome) => firstOutcomes.push(outcome));
		await closedPromise;
		await exec1.dispose();
		expect(firstOutcomes).toEqual([]);
		expect(mock1.getCallCount()).toBe(0);

		// Second run: reopens the empty restored conversation and MUST send the full task prompt.
		let receivedPrompt = "";
		const mock2 = createMockModels((context) => {
			receivedPrompt = JSON.stringify(context.messages);
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_after_empty", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const exec2 = new PiDurableAgentExecutor({
			harness: second.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const outcome = await new Promise((resolve) => exec2.start(effect, resolve));
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(receivedPrompt).toContain("UNIQUE_TASK_PAYLOAD_42");
			expect(receivedPrompt).not.toContain("The orchestrator restarted.");
		} finally {
			await exec2.dispose();
		}
	});

	it("throws immediately when constructing PiDurableAgentExecutor on an already-closed Harness (P2-A)", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		await standalone.close();

		expect(
			() =>
				new PiDurableAgentExecutor({
					harness: standalone.harness,
					ownsHarness: false,
					workDir: dir,
					branchId: "main",
					defaultModel: "mock/mock-model",
				}),
		).toThrow(/closed/i);
	});

	it("handles concurrent harness.close() during dispose() and cancel() cleanly without AggregateError (P2-B)", async () => {
		const dir = await makeTempDir();

		// Case 1: concurrent dispose() + harness.close()
		{
			let startedResolve: (() => void) | undefined;
			const started = new Promise<void>((resolve) => {
				startedResolve = resolve;
			});
			const mock = createMockModels(async (_ctx, options) => {
				startedResolve?.();
				await new Promise<void>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
			});
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [],
			});
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: "race-dispose", state: "work", action: "worker" };
			executor.start(
				{
					kind: "agent",
					id: "race-dispose:work:worker:1:1",
					actionUid,
					sessionId: "sess-race-dispose",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Wait",
					events: ["DONE"],
				},
				() => {},
			);
			await started;
			const disposePromise = executor.dispose();
			const closePromise = standalone.harness.close(BACKGROUND_CONTEXT);
			await expect(Promise.all([disposePromise, closePromise])).resolves.toBeDefined();
		}

		// Case 2: cancel() after / concurrent with harness.close()
		{
			let startedResolve: (() => void) | undefined;
			const started = new Promise<void>((resolve) => {
				startedResolve = resolve;
			});
			const mock = createMockModels(async (_ctx, options) => {
				startedResolve?.();
				await new Promise<void>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
			});
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [],
			});
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: "race-cancel", state: "work", action: "worker" };
			executor.start(
				{
					kind: "agent",
					id: "race-cancel:work:worker:1:1",
					actionUid,
					sessionId: "sess-race-cancel",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Wait",
					events: ["DONE"],
				},
				() => {},
			);
			await started;
			await standalone.harness.close(BACKGROUND_CONTEXT);
			await expect(executor.cancel(actionUid)).resolves.toBeUndefined();
			await expect(executor.dispose()).resolves.toBeUndefined();
		}
	});

	it("aborts a restored conversation if cancel() arrives while openOrCreateConversation is in flight (P2-C)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "cancel-during-open.sqlite");
		const actionUid = { chart: "cancel-open", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "cancel-open:work:worker:1:1",
			actionUid,
			sessionId: "sess-cancel-open",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Long task",
			events: ["DONE"],
		};

		// First run: crash mid-generation so the SQLite store holds an unfinished active run.
		let firstStartedResolve: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			firstStartedResolve = resolve;
		});
		const mock1 = createMockModels(async (_ctx, options) => {
			firstStartedResolve?.();
			await new Promise<void>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
		});
		const first = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const exec1 = new PiDurableAgentExecutor({
			harness: first.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		exec1.start(effect, () => {});
		await firstStarted;
		await first.close();
		await exec1.dispose();

		// Second run: intercept harness.conversation() to pause openOrCreateConversation while cancel() arrives.
		const mock2 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_never", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const second = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const origConversation = second.harness.conversation.bind(second.harness);
		let enteredOpenResolve: (() => void) | undefined;
		const enteredOpen = new Promise<void>((resolve) => {
			enteredOpenResolve = resolve;
		});
		let releaseOpen: (() => void) | undefined;
		const holdOpen = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		second.harness.conversation = (async (id, ctx) => {
			enteredOpenResolve?.();
			await holdOpen;
			return origConversation(id, ctx);
		}) as typeof second.harness.conversation;

		const exec2 = new PiDurableAgentExecutor({
			harness: second.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const outcomes: unknown[] = [];
			exec2.start(effect, (o) => outcomes.push(o));
			await enteredOpen;
			const cancelPromise = exec2.cancel(actionUid);
			releaseOpen?.();
			await cancelPromise;
			expect(outcomes).toEqual([]);

			// Restore original method and verify no orphaned active task remains in the Harness.
			second.harness.conversation = origConversation;
			const inspected = await second.harness.inspect(BACKGROUND_CONTEXT);
			expect(inspected.tasks).toEqual([]);
			expect(mock2.getCallCount()).toBe(0);
		} finally {
			await exec2.dispose();
			await second.close();
		}
	});

	it("recovers cleanly across double crashes (crash before finish, then crash after finish) without extra model turns", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "double-crash.sqlite");
		const actionUid = { chart: "double-crash", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "double-crash:work:worker:1:1",
			actionUid,
			sessionId: "sess-double-crash",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Complete cleanly",
			events: ["DONE"],
		};

		// Crash 1: mid-generation before finish commits.
		let firstStartedResolve: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			firstStartedResolve = resolve;
		});
		const mock1 = createMockModels(async (_ctx, options) => {
			firstStartedResolve?.();
			await new Promise<void>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
		});
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		e1.start(effect, () => {});
		await firstStarted;
		await h1.close();
		await e1.dispose();

		// Crash 2: retry submits without requestId, finish commits, process crashes before journal records outcome.
		const mock2 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_dc", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const secondOutcome = await new Promise((resolve) => e2.start(effect, resolve));
		expect(secondOutcome).toEqual({ kind: "completed", event: { type: "DONE" } });
		expect(mock2.getCallCount()).toBe(1);
		await e2.dispose();

		// Restart 3: recovers committed finish with 0 model calls, and a fresh nudge does not reuse it.
		let nudgeModelCalls = 0;
		const mock3 = createMockModels(() => {
			nudgeModelCalls += 1;
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_nudge", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});
		const h3 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock3.models,
			cwd: dir,
			extensions: [],
		});
		const e3 = new PiDurableAgentExecutor({
			harness: h3.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const recovered = await new Promise((resolve) => e3.start(effect, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(nudgeModelCalls).toBe(0);

			const nudged = await new Promise((resolve) =>
				e3.start(
					{
						...effect,
						id: "double-crash:work:worker:2:1",
						recovery: {
							mode: "nudge",
							scope: "validation",
							nudgeAttempt: 1,
							restartAttempt: 0,
							failure: { kind: "validation", message: "Guard rejected prior result" },
						},
					},
					resolve,
				),
			);
			expect(nudged).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(nudgeModelCalls).toBe(1);
		} finally {
			await e3.dispose();
		}
	});

	it("invokes cancel() on parked custom tools during both executor.cancel() and executor.dispose() (P1-1)", async () => {
		const dir = await makeTempDir();

		for (const mode of ["cancel", "dispose"] as const) {
			let parkedResolve: (() => void) | undefined;
			const parked = new Promise<void>((resolve) => {
				parkedResolve = resolve;
			});
			let cancelCalls = 0;
			const parkedTool = defineTool({
				name: "remote_job",
				description: "Parks waiting for remote completion",
				parameters: obj({}),
				async execute() {
					parkedResolve?.();
					return { kind: "sleep", until: Date.now() + 60_000, checkpoint: { jobId: mode } };
				},
				async cancel() {
					cancelCalls += 1;
				},
			});

			const mock = createMockModels(() =>
				makeAssistantMessage([{ type: "toolCall", id: `p_${mode}`, name: "remote_job", arguments: {} }], "toolUse"),
			);
			const parkedExt = defineExtension({ name: `parked-ext-${mode}`, tools: [parkedTool] });
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [parkedExt],
			});
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});

			const actionUid = { chart: `parked-${mode}`, state: "work", action: "worker" };
			try {
				executor.start(
					{
						kind: "agent",
						id: `parked-${mode}:work:worker:1:1`,
						actionUid,
						sessionId: `sess-parked-${mode}`,
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Run remote job",
						events: ["DONE"],
					},
					() => {},
				);
				await parked;
				// Wait until the sleep checkpoint is committed and sleeping in Pi Durable.
				while (
					(await standalone.harness.inspect(BACKGROUND_CONTEXT)).tasks.every((task) => task.state.kind !== "sleeping")
				) {
					await new Promise((resolve) => setTimeout(resolve, 5));
				}

				if (mode === "cancel") {
					await executor.cancel(actionUid);
				} else {
					await executor.dispose();
				}
				expect(cancelCalls).toBe(1);
			} finally {
				await executor.dispose();
			}
		}
	});

	it("surfaces SessionFailed from storage failure instead of swallowing it as clean close (P2-1)", async () => {
		const dir = await makeTempDir();

		const createFailingStorage = () => {
			const inner = new MemoryStorage();
			let failNextCommit = false;
			const storage: Storage = {
				commit(batches, receive, ctx) {
					if (failNextCommit) {
						return Promise.reject(new Error("Simulated disk I/O failure"));
					}
					return inner.commit(batches, receive, ctx);
				},
				mintId: () => inner.mintId(),
				conversation: (id, ctx) => inner.conversation(id, ctx),
				scanConversations: (q, l, c, ctx) => inner.scanConversations(q, l, c, ctx),
				entry: ((...args: Parameters<Storage["entry"]>) =>
					(inner.entry as (...a: unknown[]) => unknown)(...args)) as Storage["entry"],
				findLatestHeadMarker: (id, at, ctx) => inner.findLatestHeadMarker(id, at, ctx),
				scanEntries: (q, l, c, ctx) => inner.scanEntries(q, l, c, ctx),
				task: (id, ctx) => inner.task(id, ctx),
				scanTasks: (q, l, c, ctx) => inner.scanTasks(q, l, c, ctx),
				submission: (id, ctx) => inner.submission(id, ctx),
				scanSubmissions: (q, l, c, ctx) => inner.scanSubmissions(q, l, c, ctx),
				submissionByRequest: (cid, req, ctx) => inner.submissionByRequest(cid, req, ctx),
				findDocument: (a, p, ctx) => inner.findDocument(a, p, ctx),
				document: (id, p, ctx) => inner.document(id, p, ctx),
				scanDocuments: (q, l, c, ctx) => inner.scanDocuments(q, l, c, ctx),
				close: (ctx) => inner.close(ctx),
			};
			return {
				storage,
				triggerFailure: () => {
					failNextCommit = true;
				},
			};
		};

		// Trigger storage failure mid-run: outcome must be emitted as failed, and dispose(ownsHarness: true) surfaces failure.
		const backing = createFailingStorage();
		let releaseModel: (() => void) | undefined;
		let modelStartedResolve: (() => void) | undefined;
		const modelStarted = new Promise<void>((resolve) => {
			modelStartedResolve = resolve;
		});
		const mock = createMockModels(async () => {
			modelStartedResolve?.();
			await new Promise<void>((resolve) => {
				releaseModel = resolve;
			});
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_fail", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "custom", storage: backing.storage },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "storage-fail", state: "work", action: "worker" };
		const outcomePromise = new Promise<{ kind: string; failure?: { kind: string; message: string } }>((resolve) =>
			executor.start(
				{
					kind: "agent",
					id: "storage-fail:work:worker:1:1",
					actionUid,
					sessionId: "sess-storage-fail",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Trigger storage failure",
					events: ["DONE"],
				},
				resolve as (outcome: unknown) => void,
			),
		);
		await modelStarted;
		backing.triggerFailure();
		releaseModel?.();

		const outcome = await outcomePromise;
		expect(outcome.kind).toBe("failed");
		const sessionEnd = await standalone.harness.closed;
		expect(sessionEnd.kind).toBe("failed");

		// dispose() with ownsHarness: true must NOT silently succeed after a SessionFailed storage error.
		let disposeErr: unknown;
		try {
			await executor.dispose();
		} catch (error) {
			disposeErr = error;
		}
		expect(disposeErr).toBeInstanceOf(AggregateError);
		const agg = disposeErr as AggregateError;
		expect(
			agg.errors.some(
				(err) =>
					err instanceof SessionFailed || (err instanceof Error && err.message.includes("Simulated disk I/O failure")),
			),
		).toBe(true);
	});

	it("aborts stored unfinished conversation and marks progress cancelled when stopped or failing before open (P2-2 + Nit 1)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "cancel-before-open.sqlite");
		const actionUid = { chart: "cancel-before-open", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "cancel-before-open:work:worker:1:1",
			actionUid,
			sessionId: "sess-cancel-before-open",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Unfinished task",
			events: ["DONE"],
		};

		// Crash 1: leave an unfinished active run in SQLite.
		let firstStartedResolve: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			firstStartedResolve = resolve;
		});
		const mock1 = createMockModels(async (_ctx, options) => {
			firstStartedResolve?.();
			await new Promise<void>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
		});
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		e1.start(effect, () => {});
		await firstStarted;
		await h1.close();
		await e1.dispose();

		// Reopen: pause inside resolveSessionOverrides (before openOrCreateConversation) and cancel().
		const mock2 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_never", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		let enteredOverridesResolve: (() => void) | undefined;
		const enteredOverrides = new Promise<void>((resolve) => {
			enteredOverridesResolve = resolve;
		});
		let releaseOverrides: (() => void) | undefined;
		const holdOverrides = new Promise<void>((resolve) => {
			releaseOverrides = resolve;
		});
		const progress = createMemoryProgressSink();
		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: progress.sink,
			async resolveSessionOverrides() {
				enteredOverridesResolve?.();
				await holdOverrides;
				return undefined;
			},
		});
		try {
			e2.start(effect, () => {});
			await enteredOverrides;
			const cancelPromise = e2.cancel(actionUid);
			releaseOverrides?.();
			await cancelPromise;

			// Stored unfinished run must be aborted and progress must transition out of "starting" to "cancelled".
			const inspected = await h2.harness.inspect(BACKGROUND_CONTEXT);
			expect(inspected.tasks).toEqual([]);
			expect(mock2.getCallCount()).toBe(0);
			expect([...progress.sessions.values()][0]?.status).toBe("cancelled");
		} finally {
			await e2.dispose();
			await h2.close();
		}
	});

	it("propagates abort() errors from cancel() during the openOrCreateConversation window (P2-3)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "cancel-open-err.sqlite");
		const actionUid = { chart: "cancel-open-err", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "cancel-open-err:work:worker:1:1",
			actionUid,
			sessionId: "sess-cancel-open-err",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Long task",
			events: ["DONE"],
		};

		// Seed a stored conversation first.
		const mock1 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_seed", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		await new Promise((resolve) => e1.start(effect, resolve));
		await e1.dispose();

		// Reopen and inject a failure into conversation.abort() while cancel() arrives during openOrCreateConversation.
		const mock2 = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const origConversation = h2.harness.conversation.bind(h2.harness);
		let enteredOpenResolve: (() => void) | undefined;
		const enteredOpen = new Promise<void>((resolve) => {
			enteredOpenResolve = resolve;
		});
		let releaseOpen: (() => void) | undefined;
		const holdOpen = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		h2.harness.conversation = (async (id, ctx) => {
			enteredOpenResolve?.();
			await holdOpen;
			const conv = await origConversation(id, ctx);
			if (conv !== undefined) {
				conv.abort = () => Promise.reject(new Error("Injected abort boom"));
			}
			return conv;
		}) as typeof h2.harness.conversation;

		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			e2.start(effect, () => {});
			await enteredOpen;
			const cancelPromise = e2.cancel(actionUid);
			releaseOpen?.();
			let caught: unknown;
			try {
				await cancelPromise;
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AggregateError);
			expect(
				(caught as AggregateError).errors.some((e) => e instanceof Error && e.message === "Injected abort boom"),
			).toBe(true);
		} finally {
			h2.harness.conversation = origConversation;
			await e2.dispose();
			await h2.close();
		}
	});

	it("does not deadlock when a tool on the same shared Harness calls dispose() or cancel() on harness.close() (P1-A)", async () => {
		const dir = await makeTempDir();

		for (const cleanupMode of ["dispose", "cancel"] as const) {
			let innerStartedResolve: (() => void) | undefined;
			const innerStarted = new Promise<void>((resolve) => {
				innerStartedResolve = resolve;
			});

			let callCount = 0;
			const mock = createMockModels(async (_ctx, options) => {
				callCount += 1;
				if (callCount === 1) {
					return makeAssistantMessage(
						[{ type: "toolCall", id: `host_${cleanupMode}`, name: "run_hyperchart", arguments: {} }],
						"toolUse",
					);
				}
				innerStartedResolve?.();
				await new Promise<void>((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
				});
				return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
			});

			let holder:
				| {
						harness: Awaited<ReturnType<typeof openStandaloneDurableHarness>>["harness"];
				  }
				| undefined;
			let innerCleanupFinished = false;
			const hostTool = defineTool({
				name: "run_hyperchart",
				description: "Starts a PiDurableAgentExecutor on the same shared Harness",
				parameters: obj({}),
				async execute(_args, _api, ctx) {
					if (holder === undefined) {
						throw new Error("Harness not initialized");
					}
					const innerExec = new PiDurableAgentExecutor({
						harness: holder.harness,
						ownsHarness: false,
						workDir: dir,
						branchId: "main",
						defaultModel: "mock/mock-model",
					});
					const actionUid = { chart: `embedded-${cleanupMode}`, state: "work", action: "worker" };
					innerExec.start(
						{
							kind: "agent",
							id: `embedded-${cleanupMode}:work:worker:1:1`,
							actionUid,
							sessionId: `sess-embedded-${cleanupMode}`,
							action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
							task: "Embedded task",
							events: ["DONE"],
						},
						() => {},
					);
					await new Promise<void>((resolve) => {
						const signal = ctx.abortSignal;
						if (signal === undefined || signal.aborted) {
							resolve();
						} else {
							signal.addEventListener("abort", () => resolve(), { once: true });
						}
					});
					if (cleanupMode === "dispose") {
						await innerExec.dispose();
					} else {
						await innerExec.cancel(actionUid);
						await innerExec.dispose();
					}
					innerCleanupFinished = true;
					return { output: [{ type: "text", text: "stopped" }] };
				},
			});
			const hostExt = defineExtension({ name: `host-runner-${cleanupMode}`, tools: [hostTool] });

			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [hostExt],
			});
			holder = { harness: standalone.harness };

			const userConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "Run tool",
						cwd: dir,
						extensions: [hostExt],
					},
				},
				BACKGROUND_CONTEXT,
			);
			void userConv.submit({ type: "input", content: "Start embedded hyperchart" }, BACKGROUND_CONTEXT);
			await innerStarted;

			await standalone.harness.close(BACKGROUND_CONTEXT);
			expect(innerCleanupFinished).toBe(true);
		}
	});

	it("aborts stored unfinished conversations on parseModel and invalid extensions/tools setup failures (P2-A)", async () => {
		const dir = await makeTempDir();

		for (const failureKind of ["bad-model", "invalid-extension", "invalid-tools"] as const) {
			const dbPath = join(dir, `setup-fail-${failureKind}.sqlite`);
			const actionUid = { chart: `setup-${failureKind}`, state: "work", action: "worker" };
			const effect = {
				kind: "agent" as const,
				id: `setup-${failureKind}:work:worker:1:1`,
				actionUid,
				sessionId: `sess-setup-${failureKind}`,
				action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "Park then fail setup",
				events: ["DONE"],
			};

			let parkedResolve: (() => void) | undefined;
			const parked = new Promise<void>((resolve) => {
				parkedResolve = resolve;
			});
			const sleeper = defineTool({
				name: "sleeper_tool",
				description: "Sleeps",
				parameters: obj({}),
				async execute() {
					parkedResolve?.();
					return { kind: "sleep", until: Date.now() + 60_000, checkpoint: { ok: true } };
				},
			});
			const sleeperExt1 = defineExtension({ name: "sleeper-ext", tools: [sleeper] });
			const mock1 = createMockModels(() =>
				makeAssistantMessage([{ type: "toolCall", id: "sl_1", name: "sleeper_tool", arguments: {} }], "toolUse"),
			);
			const h1 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock1.models,
				cwd: dir,
				extensions: [sleeperExt1],
			});
			const e1 = new PiDurableAgentExecutor({
				harness: h1.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			e1.start(effect, () => {});
			await parked;
			while ((await h1.harness.inspect(BACKGROUND_CONTEXT)).tasks.every((t) => t.state.kind !== "sleeping")) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			await h1.close();
			await e1.dispose();

			const sleeperExt2 = defineExtension({ name: "sleeper-ext", tools: [sleeper] });
			const mock2 = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
			const h2 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock2.models,
				cwd: dir,
				extensions: [sleeperExt2],
			});
			const e2 = new PiDurableAgentExecutor({
				harness: h2.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: failureKind === "bad-model" ? "nomodel" : "mock/mock-model",
				resolveSessionOverrides: () => {
					switch (failureKind) {
						case "bad-model":
							return {};
						case "invalid-extension":
							return { extensions: ["nonexistent-ext"] };
						case "invalid-tools":
							return { tools: ["nonexistent_tool"] };
					}
				},
			});
			try {
				const outcome = await new Promise<{ kind: string }>((resolve) =>
					e2.start(effect, resolve as (o: unknown) => void),
				);
				expect(outcome.kind).toBe("failed");
				const inspected = await h2.harness.inspect(BACKGROUND_CONTEXT);
				expect(inspected.tasks).toEqual([]);
			} finally {
				await e2.dispose();
				await h2.close();
			}
		}
	});

	it("invokes parked static tool cancel() on cancel during resolveSessionOverrides and on invalid tool allowlist (P2-B)", async () => {
		const dir = await makeTempDir();

		for (const scenario of ["cancel-in-overrides", "invalid-tool-allowlist"] as const) {
			const dbPath = join(dir, `prelive-cancel-${scenario}.sqlite`);
			const actionUid = { chart: `prelive-${scenario}`, state: "work", action: "worker" };
			const effect = {
				kind: "agent" as const,
				id: `prelive-${scenario}:work:worker:1:1`,
				actionUid,
				sessionId: `sess-prelive-${scenario}`,
				action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "Run parked job",
				events: ["DONE"],
			};

			let parkedResolve: (() => void) | undefined;
			const parked = new Promise<void>((resolve) => {
				parkedResolve = resolve;
			});
			const makeParkedTool = (onCancel: () => void) =>
				defineTool({
					name: "parked_external",
					description: "External parked job",
					parameters: obj({}),
					async execute() {
						parkedResolve?.();
						return { kind: "sleep", until: Date.now() + 60_000, checkpoint: { scenario } };
					},
					async cancel() {
						onCancel();
					},
				});

			const parkedExt1 = defineExtension({ name: "parked-ext", tools: [makeParkedTool(() => {})] });
			const mock1 = createMockModels(() =>
				makeAssistantMessage([{ type: "toolCall", id: "ext_1", name: "parked_external", arguments: {} }], "toolUse"),
			);
			const h1 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock1.models,
				cwd: dir,
				extensions: [parkedExt1],
			});
			const e1 = new PiDurableAgentExecutor({
				harness: h1.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			e1.start(effect, () => {});
			await parked;
			while ((await h1.harness.inspect(BACKGROUND_CONTEXT)).tasks.every((t) => t.state.kind !== "sleeping")) {
				await new Promise((resolve) => setTimeout(resolve, 5));
			}
			await h1.close();
			await e1.dispose();

			let cancelCalls = 0;
			const restoredTool = makeParkedTool(() => {
				cancelCalls += 1;
			});
			const parkedExt2 = defineExtension({ name: "parked-ext", tools: [restoredTool] });
			const mock2 = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
			const h2 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock2.models,
				cwd: dir,
				extensions: [parkedExt2],
			});

			let enteredOverridesResolve: (() => void) | undefined;
			const enteredOverrides = new Promise<void>((resolve) => {
				enteredOverridesResolve = resolve;
			});
			let releaseOverrides: (() => void) | undefined;
			const holdOverrides = new Promise<void>((resolve) => {
				releaseOverrides = resolve;
			});

			const e2 = new PiDurableAgentExecutor({
				harness: h2.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
				async resolveSessionOverrides() {
					if (scenario === "cancel-in-overrides") {
						enteredOverridesResolve?.();
						await holdOverrides;
						return {};
					}
					return { tools: ["nonexistent_tool"] };
				},
			});
			try {
				if (scenario === "cancel-in-overrides") {
					e2.start(effect, () => {});
					await enteredOverrides;
					const cancelPromise = e2.cancel(actionUid);
					releaseOverrides?.();
					await cancelPromise;
				} else {
					const outcome = await new Promise<{ kind: string }>((resolve) =>
						e2.start(effect, resolve as (o: unknown) => void),
					);
					expect(outcome.kind).toBe("failed");
				}
				expect(cancelCalls).toBe(1);
				expect((await h2.harness.inspect(BACKGROUND_CONTEXT)).tasks).toEqual([]);
			} finally {
				await e2.dispose();
				await h2.close();
			}
		}
	});

	it("marks progress cancelled even when cancel() arrives while finally is awaiting a slow detachProgress (P2-C)", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_slow_p", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const base = createMemoryProgressSink();
		let delayedPatchStartedResolve: (() => void) | undefined;
		const delayedPatchStarted = new Promise<void>((resolve) => {
			delayedPatchStartedResolve = resolve;
		});
		let slowOnce = false;
		const slowSink: SessionProgressSink = {
			readSessionProgress: () => base.sink.readSessionProgress(),
			async patchSessionProgress(uid, id, patch, branchId) {
				if (!slowOnce && patch.status === "running" && (patch.turnCount ?? 0) > 0) {
					slowOnce = true;
					delayedPatchStartedResolve?.();
					await new Promise((resolve) => setTimeout(resolve, 60));
				}
				return base.sink.patchSessionProgress(uid, id, patch, branchId);
			},
		};
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			sessionProgress: slowSink,
		});

		const actionUid = { chart: "cancel-in-detach", state: "work", action: "worker" };
		const outcomes: unknown[] = [];
		try {
			executor.start(
				{
					kind: "agent",
					id: "cancel-in-detach:work:worker:1:1",
					actionUid,
					sessionId: "sess-cancel-in-detach",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Quick finish",
					events: ["DONE"],
				},
				(outcome) => outcomes.push(outcome),
			);
			await delayedPatchStarted;
			await new Promise((resolve) => setTimeout(resolve, 15));
			await executor.cancel(actionUid);

			expect(outcomes).toEqual([]);
			expect([...base.sessions.values()][0]?.status).toBe("cancelled");
		} finally {
			await executor.dispose();
		}
	});

	it("delivers the full task prompt after a conversation reset followed by a crash (Nit 2)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "reset-full-prompt.sqlite");
		const actionUid = { chart: "reset-prompt", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "reset-prompt:work:worker:1:1",
			actionUid,
			sessionId: "sess-reset-prompt",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "FRESH_TASK_AFTER_RESET_99",
			events: ["DONE"],
		};

		const mock1 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_r1", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		await new Promise((resolve) => e1.start(effect, resolve));
		const convId = await lookupDurableConversationId(
			h1.harness,
			durableSessionKey("main", "sess-reset-prompt"),
			BACKGROUND_CONTEXT,
		);
		const conv = await h1.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
		await conv?.reset(undefined, BACKGROUND_CONTEXT);
		await conv?.waitForIdle(BACKGROUND_CONTEXT);
		await e1.dispose();
		await h1.close();

		let sawPrompt = "";
		const mock2 = createMockModels((context) => {
			sawPrompt = JSON.stringify(context.messages);
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_r2", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const outcome = await new Promise((resolve) =>
				e2.start({ ...effect, id: "reset-prompt:work:worker:2:1" }, resolve),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(sawPrompt).toContain("FRESH_TASK_AFTER_RESET_99");
			expect(sawPrompt).not.toContain("The orchestrator restarted.");
		} finally {
			await e2.dispose();
		}
	});

	it("propagates a superseded generation's abort() failure when the superseding start() is cancelled immediately", async () => {
		const dir = await makeTempDir();
		let firstStartedResolve: (() => void) | undefined;
		const firstStarted = new Promise<void>((resolve) => {
			firstStartedResolve = resolve;
		});
		const mock = createMockModels(async (_ctx, options) => {
			firstStartedResolve?.();
			await new Promise<void>((_resolve, reject) => {
				options?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
			});
			return makeAssistantMessage([{ type: "text", text: "never" }], "stop");
		});
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const origCreate = standalone.harness.createConversation.bind(standalone.harness);
		let firstConv: Awaited<ReturnType<typeof origCreate>> | undefined;
		let realAbort:
			| (typeof origCreate extends (...args: never[]) => Promise<infer C>
					? C extends { abort: infer A }
						? A
						: never
					: never)
			| undefined;
		standalone.harness.createConversation = (async (...args: Parameters<typeof origCreate>) => {
			const conv = await origCreate(...args);
			if (firstConv === undefined) {
				firstConv = conv;
				realAbort = conv.abort.bind(conv);
				conv.abort = async () => {
					await new Promise((resolve) => setTimeout(resolve, 25));
					throw new Error("Superseded abort boom");
				};
			}
			return conv;
		}) as typeof standalone.harness.createConversation;

		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "supersede-cancel", state: "work", action: "worker" };
		try {
			executor.start(
				{
					kind: "agent",
					id: "supersede-cancel:work:worker:1:1",
					actionUid,
					sessionId: "sess-sup-1",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "First generation",
					events: ["DONE"],
				},
				() => {},
			);
			await firstStarted;

			// Supersede the first run, then immediately cancel the superseding generation while `previous` is failing.
			executor.start(
				{
					kind: "agent",
					id: "supersede-cancel:work:worker:2:1",
					actionUid,
					sessionId: "sess-sup-2",
					action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Second generation",
					events: ["DONE"],
				},
				() => {},
			);

			let caught: unknown;
			try {
				await executor.cancel(actionUid);
			} catch (error) {
				caught = error;
			}
			expect(caught).toBeInstanceOf(AggregateError);
			const flattenMessages = (err: unknown): string[] => {
				if (err instanceof AggregateError) {
					return err.errors.flatMap(flattenMessages);
				}
				return err instanceof Error ? [err.message] : [String(err)];
			};
			expect(flattenMessages(caught)).toContain("Superseded abort boom");
		} finally {
			if (firstConv !== undefined && realAbort !== undefined) {
				firstConv.abort = realAbort;
				await firstConv.abort(BACKGROUND_CONTEXT).catch(() => undefined);
			}
			await executor.dispose().catch(() => undefined);
			await standalone.close();
		}
	});

	it("does not inherit HyperchartInvocationDoc when forking an active Hyperchart conversation (fork: initial)", async () => {
		const dir = await makeTempDir();
		let holdStartedResolve: (() => void) | undefined;
		const holdStarted = new Promise<void>((resolve) => {
			holdStartedResolve = resolve;
		});
		let releaseHold: (() => void) | undefined;

		const holdTool = defineTool({
			name: "hold_for_fork",
			description: "Holds the Hyperchart conversation open while a fork runs",
			parameters: obj({}),
			async execute() {
				holdStartedResolve?.();
				await new Promise<void>((resolve) => {
					releaseHold = resolve;
				});
				return { output: [{ type: "text", text: "released" }] };
			},
		});
		const holdExt = defineExtension({ name: "hold-fork-ext", tools: [holdTool] });

		let forkTurn = 0;
		const forkOfferedTools: string[] = [];
		let hcTurn = 0;
		const mock = createMockModels((context) => {
			const serialized = JSON.stringify(context.messages);
			if (serialized.includes("FORKED_USER_PROMPT")) {
				forkTurn += 1;
				forkOfferedTools.push(
					...context.messages
						.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system")
						.flatMap((msg) => msg.toolsAdded ?? [])
						.map((tool) => tool.name),
				);
				if (forkTurn === 1) {
					return makeAssistantMessage(
						[{ type: "toolCall", id: "fork_f1", name: "finish", arguments: { event: "DONE" } }],
						"toolUse",
					);
				}
				return makeAssistantMessage([{ type: "text", text: "forked-answer" }], "stop");
			}
			hcTurn += 1;
			if (hcTurn === 1) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "hc_hold", name: "hold_for_fork", arguments: {} }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "hc_fin", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [holdExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "fork-iso", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "fork-iso:work:worker:1:1",
			actionUid,
			sessionId: "sess-fork-iso",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "ORIGINAL_HYPERCHART_TASK",
			events: ["DONE"],
		};

		try {
			const hcOutcomePromise = new Promise((resolve) => executor.start(effect, resolve));
			await holdStarted;

			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", effect.sessionId),
				BACKGROUND_CONTEXT,
			);
			expect(convId).toBeTypeOf("number");
			const originalConv = await standalone.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			expect(originalConv).toBeDefined();
			if (originalConv === undefined) {
				throw new Error("Expected original Hyperchart conversation");
			}

			// Confirm the original conversation has an active HyperchartInvocationDoc.
			const originalInv = await standalone.harness.snapshot(
				HyperchartInvocationDoc,
				originalConv.id,
				BACKGROUND_CONTEXT,
			);
			expect(originalInv?.finishSchema).toBeDefined();
			expect(originalInv?.invocationId).toBe(effect.sessionId);

			// Fork from the latest committed entry of the active Hyperchart conversation.
			const originalEntries = await readAllConversationEntries(originalConv, BACKGROUND_CONTEXT);
			const forkPoint = originalEntries.at(-1);
			expect(forkPoint).toBeDefined();
			if (forkPoint === undefined) {
				throw new Error("Expected committed entry to fork from");
			}
			const forkedConv = await originalConv.fork(
				forkPoint.id,
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "Forked conversation",
					},
				},
				BACKGROUND_CONTEXT,
			);

			// Because HyperchartInvocationDoc uses `fork: "initial"`, the fork starts empty.
			const forkedInv = await standalone.harness.snapshot(HyperchartInvocationDoc, forkedConv.id, BACKGROUND_CONTEXT);
			expect(forkedInv?.finishSchema).toBeUndefined();
			expect(forkedInv?.invocationId).toBeUndefined();
			expect(forkedInv?.actionUid).toBeUndefined();

			const payloadCountBeforeFork = mock.seenPayloads.length;
			const forkSub = await forkedConv.submit({ type: "input", content: "FORKED_USER_PROMPT" }, BACKGROUND_CONTEXT);
			const forkSettled = await forkSub.wait(BACKGROUND_CONTEXT);
			await forkedConv.waitForIdle(BACKGROUND_CONTEXT);
			expect(forkSettled.status).toBe("done");

			// beforeRequest strips `finish` from the forked conversation's toolsAdded and provider payloads.
			expect(forkOfferedTools).not.toContain("finish");
			const forkPayloads = mock.seenPayloads.slice(payloadCountBeforeFork);
			expect(forkPayloads.length).toBeGreaterThanOrEqual(1);
			for (const payload of forkPayloads) {
				const tools = (payload as { tools?: Array<{ function?: { name?: string } }> }).tools ?? [];
				expect(tools.map((tool) => tool.function?.name)).not.toContain("finish");
			}

			// Calling `finish` in the fork is rejected and afterTools does NOT terminate the fork's round.
			expect(forkTurn).toBe(2);
			const forkEntries = await readAllConversationEntries(forkedConv, BACKGROUND_CONTEXT);
			const forkFinishResult = forkEntries
				.map((entry) => entry.model?.[0])
				.find(
					(msg): msg is Extract<NonNullable<typeof msg>, { role: "toolResult" }> =>
						msg?.role === "toolResult" && msg.toolName === "finish",
				);
			expect(forkFinishResult?.isError).toBe(true);
			expect(JSON.stringify(forkFinishResult?.content)).toContain("finish tool is not enabled for this conversation");

			// Original Hyperchart conversation finishes normally.
			releaseHold?.();
			expect(await hcOutcomePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
		} finally {
			releaseHold?.();
			await executor.dispose();
			await standalone.close();
		}
	});

	it("coerces stringified numbers and scalar arrays via validateToolArguments in readFinishOutcome and executor", async () => {
		const dir = await makeTempDir();
		const schemaRegistry = new SchemaRegistry();
		const replySchema = z.object({
			score: z.number(),
			tags: z.array(z.string()),
		});
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "coercion-chart",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { task: "Return coerced output", reply: replySchema }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);

		const mock = createMockModels(() =>
			makeAssistantMessage(
				[
					{
						type: "toolCall",
						id: "f_coerce",
						name: "finish",
						arguments: { event: "DONE", output: { score: "42", tags: "alpha" } },
					},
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
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			schemaRegistry,
		});

		try {
			const runtime = new ChartRuntime({
				ast,
				branchId: "main",
				logStore: new MemoryLogStore(),
				agentExecutor: executor,
				workDir: dir,
				chartDir: dir,
				schemaRegistry,
			});
			const finished = await start(runtime);
			expect(finished.projection.failure).toBeUndefined();
			expect(finished.projection.activeLeaves).toEqual(["done"]);
			expect(finished.projection.results.work).toEqual({ score: 42, tags: ["alpha"] });

			// Verify readFinishOutcome directly on the persisted transcript entries as well.
			const sessionsDoc = await standalone.harness.snapshot(HyperchartSessionsDoc, BACKGROUND_CONTEXT);
			const convId = Object.values(sessionsDoc?.conversations ?? {})[0];
			expect(convId).toBeTypeOf("number");
			const conv = await standalone.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			expect(conv).toBeDefined();
			if (conv === undefined) {
				throw new Error("Expected conversation to exist");
			}
			const entries = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			const workState = ast.states.work;
			if (workState?.kind !== "state" || workState.action?.kind !== "agent") {
				throw new Error("Expected agent state");
			}
			const directOutcome = await readFinishOutcome(
				entries,
				{
					kind: "agent",
					id: "coercion-chart:work:worker:1:1",
					actionUid: workState.action.uid,
					sessionId: "sess-direct",
					action: { uid: workState.action.uid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
					task: "Return coerced output",
					events: ["DONE"],
					...(workState.action.reply === undefined ? {} : { reply: workState.action.reply }),
				},
				{ schemaRegistry },
			);
			expect(directOutcome).toEqual({
				captured: { type: "DONE", output: { score: 42, tags: ["alpha"] } },
			});
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("takes the first valid finish call in call order when multiple finish calls appear in one round", async () => {
		const dir = await makeTempDir();
		let scenario: "both-valid" | "first-invalid" = "both-valid";
		const mock = createMockModels(() => {
			if (scenario === "both-valid") {
				return makeAssistantMessage(
					[
						{ type: "toolCall", id: "f_a", name: "finish", arguments: { event: "FIRST" } },
						{ type: "toolCall", id: "f_b", name: "finish", arguments: { event: "SECOND" } },
					],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[
					{ type: "toolCall", id: "f_bad", name: "finish", arguments: { event: "INVALID_EVENT" } },
					{ type: "toolCall", id: "f_ok", name: "finish", arguments: { event: "SECOND" } },
				],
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
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "double-finish", state: "work", action: "worker" };
		const makeEffect = (id: string, sessionId: string) => ({
			kind: "agent" as const,
			id,
			actionUid,
			sessionId,
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Call finish twice",
			events: ["FIRST", "SECOND"],
		});

		try {
			// Case 1: [finish(FIRST), finish(SECOND)] -> takes FIRST.
			scenario = "both-valid";
			const effect1 = makeEffect("double-finish:work:worker:1:1", "sess-double-1");
			const outcome1 = await new Promise((resolve) => executor.start(effect1, resolve));
			expect(outcome1).toEqual({ kind: "completed", event: { type: "FIRST" } });

			const convId1 = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", effect1.sessionId),
				BACKGROUND_CONTEXT,
			);
			const conv1 = await standalone.harness.conversation(convId1 as ConversationId, BACKGROUND_CONTEXT);
			const entries1 = conv1 === undefined ? [] : await readAllConversationEntries(conv1, BACKGROUND_CONTEXT);
			expect(await readFinishOutcome(entries1, effect1)).toEqual({ captured: { type: "FIRST" } });

			// Case 2: [finish(INVALID_EVENT), finish(SECOND)] -> skips invalid first, takes SECOND.
			scenario = "first-invalid";
			const effect2 = makeEffect("double-finish:work:worker:2:1", "sess-double-2");
			const outcome2 = await new Promise((resolve) => executor.start(effect2, resolve));
			expect(outcome2).toEqual({ kind: "completed", event: { type: "SECOND" } });

			const convId2 = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", effect2.sessionId),
				BACKGROUND_CONTEXT,
			);
			const conv2 = await standalone.harness.conversation(convId2 as ConversationId, BACKGROUND_CONTEXT);
			const entries2 = conv2 === undefined ? [] : await readAllConversationEntries(conv2, BACKGROUND_CONTEXT);
			expect(await readFinishOutcome(entries2, effect2)).toEqual({ captured: { type: "SECOND" } });
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("anchors readFinishOutcome to settled.answer even when later UserEntry and AssistantEntry follow", async () => {
		const dir = await makeTempDir();
		let calls = 0;
		const mock = createMockModels(() => {
			calls += 1;
			return makeAssistantMessage(
				[
					{
						type: "toolCall",
						id: `f_anchor_${calls}`,
						name: "finish",
						arguments: { event: calls === 1 ? "FIRST" : "SECOND" },
					},
				],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});
		const actionUid = { chart: "anchor-test", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "anchor-test:work:worker:1:1",
			actionUid,
			sessionId: "sess-anchor",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Anchor finish",
			events: ["FIRST", "SECOND"],
		};

		try {
			const conv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "Anchor test",
					},
					init: async (tx, conversationId) => {
						const inv = await tx.doc(HyperchartInvocationDoc, conversationId);
						inv.finishSchema = {
							type: "object",
							properties: { event: { type: "string", enum: ["FIRST", "SECOND"] } },
							required: ["event"],
							additionalProperties: false,
						};
					},
				},
				BACKGROUND_CONTEXT,
			);

			const firstSub = await conv.submit({ type: "input", content: "First round" }, BACKGROUND_CONTEXT);
			const firstSettled = await firstSub.wait(BACKGROUND_CONTEXT);
			await conv.waitForIdle(BACKGROUND_CONTEXT);
			expect(firstSettled.status).toBe("done");
			expect(firstSettled.answer).toBeDefined();

			// Append a later round (UserEntry + AssistantEntry + ToolResultEntry) after firstSettled.
			const secondSub = await conv.submit({ type: "input", content: "Later round" }, BACKGROUND_CONTEXT);
			const secondSettled = await secondSub.wait(BACKGROUND_CONTEXT);
			await conv.waitForIdle(BACKGROUND_CONTEXT);
			expect(secondSettled.status).toBe("done");

			const entries = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			// Without settled, scanning after the latest UserEntry reads SECOND.
			expect(await readFinishOutcome(entries, effect)).toEqual({ captured: { type: "SECOND" } });
			// Anchored to firstSettled.answer, readFinishOutcome still reads FIRST!
			expect(await readFinishOutcome(entries, effect, { settled: firstSettled })).toEqual({
				captured: { type: "FIRST" },
			});
		} finally {
			await standalone.close();
		}
	});

	it("classifies aborted and restart_limit tool diagnostics as infrastructureError instead of validation rejection", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		const actionUid = { chart: "infra-diag", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "infra-diag:work:worker:1:1",
			actionUid,
			sessionId: "sess-infra-diag",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Run",
			events: ["DONE"],
		};

		try {
			for (const code of ["aborted", "restart_limit"] as const) {
				const conv = await standalone.harness.createConversation(
					{
						ownership: { kind: "ownerless" },
						agent: { model: { provider: "mock", modelId: "mock-model" }, instructions: "Test" },
					},
					BACKGROUND_CONTEXT,
				);
				const diagMessage = `finish tool hit ${code}`;
				await conv.commit(async (tx) => {
					await tx.appendEntry(UserEntry, conv.id, {
						model: [{ role: "user", content: [{ type: "text", text: "Start" }], timestamp: Date.now() }],
					});
					await tx.appendEntry(AssistantEntry, conv.id, {
						model: [
							makeAssistantMessage(
								[{ type: "toolCall", id: `call_${code}`, name: "finish", arguments: { event: "DONE" } }],
								"toolUse",
							),
						],
					});
					await tx.appendEntry(ToolResultEntry, conv.id, {
						model: [
							{
								role: "toolResult",
								toolCallId: `call_${code}`,
								toolName: "finish",
								content: [{ type: "text", text: diagMessage }],
								isError: true,
								timestamp: Date.now(),
							},
						],
						data: {
							diagnostics: [{ severity: "error", code, message: diagMessage }],
						},
					});
				}, BACKGROUND_CONTEXT);

				const entries = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
				const outcome = await readFinishOutcome(entries, effect);
				expect(outcome.captured).toBeUndefined();
				expect(outcome.rejection).toBeUndefined();
				expect(outcome.infrastructureError).toEqual({ code, message: diagMessage });
			}
		} finally {
			await standalone.close();
		}
	});

	it("treats a faulted finish tool call without a ToolResultEntry as no finish", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() => makeAssistantMessage([{ type: "text", text: "unused" }], "stop"));
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		const actionUid = { chart: "faulted-finish", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "faulted-finish:work:worker:1:1",
			actionUid,
			sessionId: "sess-faulted-finish",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Run",
			events: ["DONE"],
		};

		try {
			const conv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: { model: { provider: "mock", modelId: "mock-model" }, instructions: "Test" },
				},
				BACKGROUND_CONTEXT,
			);
			await conv.commit(async (tx) => {
				await tx.appendEntry(UserEntry, conv.id, {
					model: [{ role: "user", content: [{ type: "text", text: "Start" }], timestamp: Date.now() }],
				});
				await tx.appendEntry(AssistantEntry, conv.id, {
					model: [
						makeAssistantMessage(
							[{ type: "toolCall", id: "call_faulted", name: "finish", arguments: { event: "DONE" } }],
							"toolUse",
						),
					],
				});
				// Deliberately write NO ToolResultEntry for call_faulted.
			}, BACKGROUND_CONTEXT);

			const entries = await readAllConversationEntries(conv, BACKGROUND_CONTEXT);
			expect(await readFinishOutcome(entries, effect)).toEqual({});
		} finally {
			await standalone.close();
		}
	});

	it("lets static stage tools read exact invocationId and actionUid from HyperchartInvocationDoc", async () => {
		const dir = await makeTempDir();
		let observedInvocation:
			| {
					invocationId: string | undefined;
					actionUid: { chart: string; state: string; action: string } | undefined;
					hasFinishSchema: boolean;
			  }
			| undefined;

		const stageTool = defineTool({
			name: "read_invocation_meta",
			description: "Reads HyperchartInvocationDoc metadata",
			parameters: obj({}),
			async execute(_args, api, context) {
				const doc = await api.snapshot(HyperchartInvocationDoc, api.conversationId, context);
				observedInvocation = {
					invocationId: doc?.invocationId,
					actionUid: doc?.actionUid,
					hasFinishSchema: doc?.finishSchema !== undefined,
				};
				return { output: [{ type: "text", text: "meta-read" }] };
			},
		});
		const stageExt = defineExtension({ name: "stage-meta-ext", tools: [stageTool] });

		let turn = 0;
		const mock = createMockModels(() => {
			turn += 1;
			if (turn === 1) {
				return makeAssistantMessage(
					[{ type: "toolCall", id: "meta_1", name: "read_invocation_meta", arguments: {} }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "fin_1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [stageExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "stage-meta", state: "review", action: "reviewer" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "stage-meta:review:reviewer:1:1",
						actionUid,
						sessionId: "sess-stage-meta-42",
						action: { uid: actionUid, kind: "agent", name: "reviewer", onFail: { nudge: 0, restart: 0 } },
						task: "Inspect invocation doc and finish",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(observedInvocation).toEqual({
				invocationId: "sess-stage-meta-42",
				actionUid,
				hasFinishSchema: true,
			});
		} finally {
			await executor.dispose();
		}
	});

	it("fails with a clear runtime error when HyperchartExtension is not installed on the Harness", async () => {
		const dir = await makeTempDir();
		const mock = createMockModels(() => {
			throw new Error("Model must not be called when HyperchartExtension is missing");
		});
		// Open Harness manually with an empty Registry (no HyperchartExtension).
		const emptyRegistry = createRegistry();
		const harness = await Harness.open(
			new MemoryStorage(),
			{ models: mock.models, registry: emptyRegistry },
			BACKGROUND_CONTEXT,
		);
		const executor = new PiDurableAgentExecutor({
			harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "missing-hc-ext", state: "work", action: "worker" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "missing-hc-ext:work:worker:1:1",
						actionUid,
						sessionId: "sess-missing-hc-ext",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Should fail fast",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toMatchObject({
				kind: "failed",
				failure: {
					kind: "runtime",
					retryable: false,
					message: expect.stringContaining("HyperchartExtension"),
				},
			});
			expect((outcome as { failure: { message: string } }).failure.message).toContain(
				"not installed in the Harness registry",
			);
			expect(mock.getCallCount()).toBe(0);
		} finally {
			await executor.dispose();
		}
	});

	it("respects host settings.extensions via { add: ['hyperchart'] } when overrides.extensions and baseExtensions are omitted", async () => {
		const dir = await makeTempDir();
		let enabledCalls = 0;
		let disabledCalls = 0;
		const enabledTool = defineTool({
			name: "enabled_host_tool",
			description: "Tool enabled in host settings.extensions",
			parameters: obj({}),
			async execute() {
				enabledCalls += 1;
				return { output: [{ type: "text", text: "enabled-ok" }] };
			},
		});
		const disabledTool = defineTool({
			name: "disabled_host_tool",
			description: "Tool installed in registry but excluded from host settings.extensions",
			parameters: obj({}),
			async execute() {
				disabledCalls += 1;
				return { output: [{ type: "text", text: "disabled-ok" }] };
			},
		});
		const enabledExt = defineExtension({ name: "enabled-host-ext", tools: [enabledTool] });
		const disabledExt = defineExtension({ name: "disabled-host-ext", tools: [disabledTool] });

		const offeredToolNames: string[] = [];
		let turn = 0;
		const mock = createMockModels((context) => {
			turn += 1;
			if (turn === 1) {
				offeredToolNames.push(
					...context.messages
						.filter((msg): msg is Extract<typeof msg, { role: "system" }> => msg.role === "system")
						.flatMap((msg) => msg.toolsAdded ?? [])
						.map((tool) => tool.name),
				);
				return makeAssistantMessage(
					[{ type: "toolCall", id: "e_1", name: "enabled_host_tool", arguments: {} }],
					"toolUse",
				);
			}
			return makeAssistantMessage(
				[{ type: "toolCall", id: "f_1", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
		});

		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [enabledExt, disabledExt],
			settings: { extensions: [enabledExt] },
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: false,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "host-settings-ext", state: "work", action: "worker" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "host-settings-ext:work:worker:1:1",
						actionUid,
						sessionId: "sess-host-settings-ext",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Use enabled host tool and finish",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });

			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-host-settings-ext"),
				BACKGROUND_CONTEXT,
			);
			const agentDoc = await standalone.harness.snapshot(AgentDoc, convId as ConversationId, BACKGROUND_CONTEXT);
			expect(agentDoc?.extensions).toEqual({ add: [HyperchartExtension.name] });

			expect(offeredToolNames).toContain("enabled_host_tool");
			expect(offeredToolNames).toContain("finish");
			expect(offeredToolNames).not.toContain("disabled_host_tool");
			expect(enabledCalls).toBe(1);
			expect(disabledCalls).toBe(0);
		} finally {
			await executor.dispose();
			await standalone.close();
		}
	});

	it("works with Pi Roam installedTool wrapper (direct: true) and rejects deferred finish upfront (P0 #1)", async () => {
		const dir = await makeTempDir();
		// Mimic Pi Roam's `plugins/harness/installed-tool.ts`: tools without `direct: true` become
		// `{ ...tool, deferred: true, callers: ["tools"] }`; direct tools are spread-copied.
		const wrapRoamExtension = (ext: typeof HyperchartExtension) => ({
			...ext,
			tools: (ext.tools ?? []).map((tool) => {
				const isDirect = (tool as { direct?: boolean }).direct === true;
				return isDirect ? { ...tool } : { ...tool, deferred: true as const, callers: ["tools" as const] };
			}),
		});

		// Case 1: HyperchartExtension carries `direct: true` on HyperchartFinishTool -> succeeds.
		{
			let offeredNames: string[] = [];
			const mock = createMockModels((context) => {
				offeredNames = context.messages
					.filter((m): m is Extract<typeof m, { role: "system" }> => m.role === "system")
					.flatMap((m) => m.toolsAdded ?? [])
					.map((t) => t.name);
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_roam", name: "finish", arguments: { event: "DONE" } }],
					"toolUse",
				);
			});
			const wrappedExt = wrapRoamExtension(HyperchartExtension);
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [wrappedExt],
			});
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: "roam-direct", state: "work", action: "worker" };
			try {
				const outcome = await new Promise((resolve) =>
					executor.start(
						{
							kind: "agent",
							id: "roam-direct:work:worker:1:1",
							actionUid,
							sessionId: "sess-roam-direct",
							action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
							task: "Finish via Roam wrapper",
							events: ["DONE"],
						},
						resolve,
					),
				);
				expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
				expect(offeredNames).toContain("finish");
			} finally {
				await executor.dispose();
			}
		}

		// Case 2: If a host forces `finish` to be deferred / callers: ["tools"], validateResolvedAgent fails fast.
		{
			const deferredExt = {
				...HyperchartExtension,
				tools: (HyperchartExtension.tools ?? []).map((tool) => ({
					...tool,
					deferred: true as const,
					callers: ["tools" as const],
				})),
			};
			const mock = createMockModels(() => {
				throw new Error("Model should not be called when finish is not directly callable");
			});
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions: [deferredExt],
			});
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: "roam-deferred", state: "work", action: "worker" };
			try {
				const outcome = await new Promise((resolve) =>
					executor.start(
						{
							kind: "agent",
							id: "roam-deferred:work:worker:1:1",
							actionUid,
							sessionId: "sess-roam-deferred",
							action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
							task: "Should fail fast",
							events: ["DONE"],
						},
						resolve,
					),
				);
				expect(outcome).toMatchObject({
					kind: "failed",
					failure: { kind: "runtime", retryable: false },
				});
				expect((outcome as { failure: { message: string } }).failure.message).toContain(
					"not directly callable by the model in resolved.tools",
				);
				expect(mock.getCallCount()).toBe(0);
			} finally {
				await executor.dispose();
			}
		}
	});

	it("preserves foreign `finish` tool in user chats and detects shadowed `finish` in Hyperchart chats in both install orders (P1 #2)", async () => {
		const dir = await makeTempDir();

		for (const order of ["foreign-first", "foreign-second"] as const) {
			let foreignCalls = 0;
			const foreignFinishTool = defineTool({
				name: "finish",
				description: "Foreign custom finish tool",
				parameters: obj({ summary: str() }),
				async execute(args) {
					foreignCalls += 1;
					return { output: [{ type: "text", text: `foreign:${args.summary}` }] };
				},
			});
			const foreignExt = defineExtension({ name: "foreign-finish", tools: [foreignFinishTool] });

			let userOfferedTools: string[] = [];
			let userModelTurn = 0;
			const mock = createMockModels((context) => {
				const isUserChat = JSON.stringify(context.messages).includes("USER_FOREIGN_FINISH");
				if (isUserChat) {
					userModelTurn += 1;
					if (userModelTurn === 1) {
						userOfferedTools = context.messages
							.filter((m): m is Extract<typeof m, { role: "system" }> => m.role === "system")
							.flatMap((m) => m.toolsAdded ?? [])
							.map((t) => t.name);
						return makeAssistantMessage(
							[{ type: "toolCall", id: `ff_${order}`, name: "finish", arguments: { summary: "ok" } }],
							"toolUse",
						);
					}
					return makeAssistantMessage([{ type: "text", text: "user done" }], "stop");
				}
				return makeAssistantMessage(
					[{ type: "toolCall", id: `hf_${order}`, name: "finish", arguments: { event: "DONE" } }],
					"toolUse",
				);
			});

			const extensions =
				order === "foreign-first" ? [foreignExt, HyperchartExtension] : [HyperchartExtension, foreignExt];
			const standalone = await openStandaloneDurableHarness({
				storage: { kind: "memory" },
				models: mock.models,
				cwd: dir,
				extensions,
			});

			// 1. Ordinary user chat with all installed extensions must keep foreign `finish` intact.
			const userConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "User chat",
						cwd: dir,
					},
				},
				BACKGROUND_CONTEXT,
			);
			const userSub = await userConv.submit({ type: "input", content: "USER_FOREIGN_FINISH" }, BACKGROUND_CONTEXT);
			await userSub.wait(BACKGROUND_CONTEXT);
			if (order === "foreign-second") {
				// In foreign-second order, the foreign tool wins the `finish` slot on user chats and must NOT be stripped.
				expect(userOfferedTools).toContain("finish");
				expect(foreignCalls).toBe(1);
			} else {
				// In foreign-first order, Hyperchart's own `finish` is last-wins in pi-durable, so beforeRequest strips our finish.
				expect(userOfferedTools).not.toContain("finish");
			}

			// 2. Hyperchart conversation: works when HyperchartExtension is later, fails fast when shadowed by foreign-second.
			const executor = new PiDurableAgentExecutor({
				harness: standalone.harness,
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: `conflict-${order}`, state: "work", action: "worker" };
			try {
				const outcome = await new Promise((resolve) =>
					executor.start(
						{
							kind: "agent",
							id: `conflict-${order}:work:worker:1:1`,
							actionUid,
							sessionId: `sess-conflict-${order}`,
							action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
							task: "Hyperchart task",
							events: ["DONE"],
						},
						resolve,
					),
				);
				if (order === "foreign-first") {
					expect(outcome).toEqual({ kind: "completed", event: { type: "DONE" } });
				} else {
					expect(outcome).toMatchObject({
						kind: "failed",
						failure: { kind: "runtime", retryable: false },
					});
					expect((outcome as { failure: { message: string } }).failure.message).toContain(
						"Tool 'finish' is shadowed by another extension ('foreign-finish')",
					);
				}
			} finally {
				await executor.dispose();
			}
		}
	});

	it("anchors crash recovery to existingSubmission.answer even if a later steer turn produced another finish or text (P1 #3)", async () => {
		const dir = await makeTempDir();

		for (const secondTurnKind of ["other-finish", "plain-text"] as const) {
			const dbPath = join(dir, `anchor-recovery-${secondTurnKind}.sqlite`);
			const actionUid = { chart: `anchor-${secondTurnKind}`, state: "work", action: "worker" };
			const effect = {
				kind: "agent" as const,
				id: `anchor-${secondTurnKind}:work:worker:1:1`,
				actionUid,
				sessionId: `sess-anchor-${secondTurnKind}`,
				action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
				task: "Produce DONE",
				events: ["DONE", "OTHER"],
			};

			// First process: steer is admitted while model is generating turn 1 (which calls finish(DONE)),
			// then steer runs turn 2 (calling finish(OTHER) or returning plain text).
			let releaseTurn1: (() => void) | undefined;
			let turn1StartedResolve: (() => void) | undefined;
			const turn1Started = new Promise<void>((resolve) => {
				turn1StartedResolve = resolve;
			});
			let turn2DoneResolve: (() => void) | undefined;
			const turn2Done = new Promise<void>((resolve) => {
				turn2DoneResolve = resolve;
			});

			let callNum = 0;
			const mock1 = createMockModels(async () => {
				callNum += 1;
				if (callNum === 1) {
					turn1StartedResolve?.();
					await new Promise<void>((resolve) => {
						releaseTurn1 = resolve;
					});
					return makeAssistantMessage(
						[{ type: "toolCall", id: "f_turn1", name: "finish", arguments: { event: "DONE" } }],
						"toolUse",
					);
				}
				turn2DoneResolve?.();
				if (secondTurnKind === "other-finish") {
					return makeAssistantMessage(
						[{ type: "toolCall", id: "f_turn2", name: "finish", arguments: { event: "OTHER" } }],
						"toolUse",
					);
				}
				return makeAssistantMessage([{ type: "text", text: "late follow-up text" }], "stop");
			});

			const h1 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock1.models,
				cwd: dir,
				extensions: [],
			});
			const e1 = new PiDurableAgentExecutor({
				harness: h1.harness,
				ownsHarness: false,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const liveOutcomePromise = new Promise((resolve) => e1.start(effect, resolve));
			await turn1Started;
			const steered = await e1.steer(`anchor-${secondTurnKind}:work:worker`, "late steer before finish");
			expect(steered).toEqual({ actionName: "worker", invokeSeqId: 1 });
			releaseTurn1?.();
			expect(await liveOutcomePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
			await turn2Done;
			const convId = await lookupDurableConversationId(
				h1.harness,
				durableSessionKey("main", effect.sessionId),
				BACKGROUND_CONTEXT,
			);
			const conv = await h1.harness.conversation(convId as ConversationId, BACKGROUND_CONTEXT);
			await conv?.waitForIdle(BACKGROUND_CONTEXT);
			await e1.dispose();
			await h1.close();

			// Second process simulates crash before journal recorded DONE: MUST recover DONE with 0 model calls.
			const mock2 = createMockModels(() => {
				throw new Error("Should not call model when anchored submission already captured DONE");
			});
			const h2 = await openStandaloneDurableHarness({
				storage: { kind: "sqlite", path: dbPath },
				models: mock2.models,
				cwd: dir,
				extensions: [],
			});
			const e2 = new PiDurableAgentExecutor({
				harness: h2.harness,
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			try {
				const recovered = await new Promise((resolve) => e2.start(effect, resolve));
				expect(recovered).toEqual({ kind: "completed", event: { type: "DONE" } });
				expect(mock2.getCallCount()).toBe(0);
			} finally {
				await e2.dispose();
			}
		}
	});

	it("rejects steer() once finish appears in LiveDoc.generation.message during streaming (P2 #4)", async () => {
		const dir = await makeTempDir();
		let releaseFinishStream: (() => void) | undefined;
		let finishInLiveResolve: (() => void) | undefined;
		const finishInLive = new Promise<void>((resolve) => {
			finishInLiveResolve = resolve;
		});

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
			stream: () => runStream(),
			streamSimple: () => runStream(),
		};
		function runStream() {
			const stream = createAssistantMessageEventStream();
			const partial = makeAssistantMessage(
				[{ type: "toolCall", id: "f_stream", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			);
			void (async () => {
				stream.push({ type: "start", partial });
				stream.push({ type: "toolcall_start", contentIndex: 0, partial });
				stream.push({
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { type: "toolCall", id: "f_stream", name: "finish", arguments: { event: "DONE" } },
					partial,
				});
				finishInLiveResolve?.();
				await new Promise<void>((resolve) => {
					releaseFinishStream = resolve;
				});
				stream.push({ type: "done", reason: "toolUse", message: partial });
				stream.end();
			})();
			return stream;
		}
		const models = createModels();
		models.setProvider(provider);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models,
			cwd: dir,
			extensions: [],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});

		const actionUid = { chart: "steer-stream", state: "work", action: "worker" };
		try {
			const donePromise = new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "steer-stream:work:worker:1:1",
						actionUid,
						sessionId: "sess-steer-stream",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Stream finish",
						events: ["DONE"],
					},
					resolve,
				),
			);
			await finishInLive;
			const convId = await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-steer-stream"),
				BACKGROUND_CONTEXT,
			);
			// Wait until throttled LiveDoc.generation.message contains the streamed finish toolCall.
			while (convId !== undefined) {
				const liveDoc = await standalone.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
				if (liveDoc?.generation?.message?.content?.some((b) => b.type === "toolCall" && b.name === "finish") === true) {
					break;
				}
				await new Promise((resolve) => setTimeout(resolve, 10));
			}

			const steered = await executor.steer("steer-stream:work:worker", "too late during stream");
			expect(steered).toBeUndefined();

			releaseFinishStream?.();
			expect(await donePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
		} finally {
			await executor.dispose();
		}
	});

	it("validates recovered finish using the persisted HyperchartInvocationDoc.strictFinish across restarts (P2 #6)", async () => {
		const dir = await makeTempDir();
		const dbPath = join(dir, "strict-change-recover.sqlite");
		const outputSchema = z.object({ a: z.string(), b: z.string().optional() });
		const registry = new SchemaRegistry();
		const ast = parseChart(
			chart({
				kind: "chart",
				id: "strict-recover",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { task: "Return { a }", reply: outputSchema }),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const workState = ast.states.work;
		if (workState?.kind !== "state" || workState.action?.kind !== "agent") {
			throw new Error("Expected agent state");
		}
		const actionUid = workState.action.uid;
		const effect = {
			kind: "agent" as const,
			id: "strict-recover:work:worker:1:1",
			actionUid,
			sessionId: "sess-strict-recover",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Return { a }",
			events: ["DONE"],
			...(workState.action.reply === undefined ? {} : { reply: workState.action.reply }),
		};

		// First run: strictFinish: false -> optional field `b` omitted, finish succeeds.
		const mock1 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_opt", name: "finish", arguments: { event: "DONE", output: { a: "ok" } } }],
				"toolUse",
			),
		);
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			schemaRegistry: registry,
			resolveSessionOverrides: () => ({
				strictFinish: false,
				samplingParams: { temperature: 0.2, top_p: undefined as unknown as number },
			}),
		});
		const out1 = await new Promise((resolve) => e1.start(effect, resolve));
		expect(out1).toEqual({ kind: "completed", event: { type: "DONE", output: { a: "ok" } } });
		await e1.dispose();

		// Second run: strictFinish flipped to `true` after restart -> recovery MUST validate with saved `false`.
		const mock2 = createMockModels(() => {
			throw new Error("Should recover prior finish using persisted strictFinish=false without calling model");
		});
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			schemaRegistry: registry,
			resolveSessionOverrides: () => ({ strictFinish: true }),
		});
		try {
			const recovered = await new Promise((resolve) => e2.start(effect, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "DONE", output: { a: "ok" } } });
			expect(mock2.getCallCount()).toBe(0);
		} finally {
			await e2.dispose();
		}
	});

	it("rolls back AgentDoc and HyperchartInvocationDoc when validateResolvedAgent fails on a restored conversation (P2 #7)", async () => {
		const dir = await makeTempDir();
		const actionUid = { chart: "rollback-cfg", state: "work", action: "worker" };
		const effect1 = {
			kind: "agent" as const,
			id: "rollback-cfg:work:worker:1:1",
			actionUid,
			sessionId: "sess-rollback-cfg",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Initial valid run",
			events: ["DONE"],
		};

		const mock = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_rb", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [],
		});

		let failNext = false;
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
			resolveSessionOverrides: () =>
				failNext
					? { tools: ["nonexistent_tool"], strictFinish: true, samplingParams: { temperature: 0.9 } }
					: { strictFinish: false, samplingParams: { temperature: 0.1 } },
		});
		try {
			expect(await new Promise((resolve) => executor.start(effect1, resolve))).toEqual({
				kind: "completed",
				event: { type: "DONE" },
			});
			const convId = (await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", effect1.sessionId),
				BACKGROUND_CONTEXT,
			)) as ConversationId;
			const agentBefore = await standalone.harness.snapshot(AgentDoc, convId, BACKGROUND_CONTEXT);
			const invBefore = await standalone.harness.snapshot(HyperchartInvocationDoc, convId, BACKGROUND_CONTEXT);

			failNext = true;
			const outcome2 = await new Promise((resolve) =>
				executor.start({ ...effect1, id: "rollback-cfg:work:worker:2:1" }, resolve),
			);
			expect(outcome2).toMatchObject({ kind: "failed", failure: { kind: "runtime", retryable: false } });

			// Both AgentDoc and HyperchartInvocationDoc must be restored to their pre-failure values.
			const agentAfter = await standalone.harness.snapshot(AgentDoc, convId, BACKGROUND_CONTEXT);
			const invAfter = await standalone.harness.snapshot(HyperchartInvocationDoc, convId, BACKGROUND_CONTEXT);
			expect(agentAfter).toEqual(agentBefore);
			expect(invAfter).toEqual(invBefore);

			// Also verify rollback on a brand-new conversation when validateResolvedAgent fails.
			const newOutcome = await new Promise((resolve) =>
				executor.start({ ...effect1, id: "rollback-cfg:work:worker:3:1", sessionId: "sess-rollback-new" }, resolve),
			);
			expect(newOutcome).toMatchObject({ kind: "failed", failure: { kind: "runtime", retryable: false } });
			const newConvId = (await lookupDurableConversationId(
				standalone.harness,
				durableSessionKey("main", "sess-rollback-new"),
				BACKGROUND_CONTEXT,
			)) as ConversationId;
			expect(await standalone.harness.snapshot(AgentDoc, newConvId, BACKGROUND_CONTEXT)).toEqual({});
			expect(await standalone.harness.snapshot(HyperchartInvocationDoc, newConvId, BACKGROUND_CONTEXT)).toEqual({});
		} finally {
			await executor.dispose();
		}
	});

	it("surfaces a real Pi Durable ToolResultEntry infrastructure diagnostic (blocked) as runtime failure, not validation rejection", async () => {
		const dir = await makeTempDir();
		const blockerExt = defineExtension({
			name: "policy-blocker",
			hooks: [
				hook(ToolTask, {
					beforeTool: async (call) => {
						if (call.name === "finish") {
							return { block: "policy denied finish" };
						}
						return undefined;
					},
				}),
			],
		});
		const mock = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_blk", name: "finish", arguments: { event: "DONE" } }],
				"toolUse",
			),
		);
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [blockerExt],
		});
		const executor = new PiDurableAgentExecutor({
			harness: standalone.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const actionUid = { chart: "infra-blocked", state: "work", action: "worker" };
		try {
			const outcome = await new Promise((resolve) =>
				executor.start(
					{
						kind: "agent",
						id: "infra-blocked:work:worker:1:1",
						actionUid,
						sessionId: "sess-infra-blocked",
						action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
						task: "Call finish",
						events: ["DONE"],
					},
					resolve,
				),
			);
			expect(outcome).toMatchObject({
				kind: "failed",
				failure: { kind: "runtime", retryable: false },
			});
			expect((outcome as { failure: { message: string } }).failure.message).toContain("finish tool failed (blocked)");
		} finally {
			await executor.dispose();
		}
	});

	it("accepts a valid finish from a follow-up steer turn or post-crash retry after plain text / invalid finish (P1-1)", async () => {
		const dir = await makeTempDir();

		// Cases 1 & 2: steer during plain-text answer OR invalid finish -> follow-up turn calls valid finish(DONE).
		for (const firstTurnKind of ["plain-text", "invalid-finish"] as const) {
			let releaseTurn1: (() => void) | undefined;
			let turn1StartedResolve: (() => void) | undefined;
			const turn1Started = new Promise<void>((resolve) => {
				turn1StartedResolve = resolve;
			});
			let callNum = 0;
			const mock = createMockModels(async () => {
				callNum += 1;
				if (callNum === 1) {
					turn1StartedResolve?.();
					await new Promise<void>((resolve) => {
						releaseTurn1 = resolve;
					});
					if (firstTurnKind === "plain-text") {
						return makeAssistantMessage([{ type: "text", text: "Almost done" }], "stop");
					}
					return makeAssistantMessage(
						[{ type: "toolCall", id: "f_bad", name: "finish", arguments: { event: "UNKNOWN_EVENT" } }],
						"toolUse",
					);
				}
				return makeAssistantMessage(
					[{ type: "toolCall", id: "f_good", name: "finish", arguments: { event: "DONE" } }],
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
				ownsHarness: true,
				workDir: dir,
				branchId: "main",
				defaultModel: "mock/mock-model",
			});
			const actionUid = { chart: `steer-followup-${firstTurnKind}`, state: "work", action: "worker" };
			try {
				const donePromise = new Promise((resolve) =>
					executor.start(
						{
							kind: "agent",
							id: `steer-followup-${firstTurnKind}:work:worker:1:1`,
							actionUid,
							sessionId: `sess-steer-followup-${firstTurnKind}`,
							action: { uid: actionUid, kind: "agent", name: "worker", onFail: { nudge: 0, restart: 0 } },
							task: "Finish cleanly",
							events: ["DONE"],
						},
						resolve,
					),
				);
				await turn1Started;
				const steered = await executor.steer(`steer-followup-${firstTurnKind}:work:worker`, "please call finish(DONE)");
				expect(steered).toEqual({ actionName: "worker", invokeSeqId: 1 });
				releaseTurn1?.();
				expect(await donePromise).toEqual({ kind: "completed", event: { type: "DONE" } });
				expect(callNum).toBe(2);
			} finally {
				await executor.dispose();
			}
		}

		// Case 3: double crash where process 1 settled existingSubmission with plain text, process 2
		// retried without requestId and committed finish(DONE) before crashing, and process 3 must recover DONE.
		const dbPath = join(dir, "double-crash-after-done.sqlite");
		const actionUid = { chart: "dc-done", state: "work", action: "worker" };
		const effect = {
			kind: "agent" as const,
			id: "dc-done:work:worker:1:1",
			actionUid,
			sessionId: "sess-dc-done",
			action: { uid: actionUid, kind: "agent" as const, name: "worker", onFail: { nudge: 0, restart: 0 } },
			task: "Complete task",
			events: ["DONE", "OTHER"],
		};

		// Process 1: finishes submission with plain text (no finish).
		const mock1 = createMockModels(() => makeAssistantMessage([{ type: "text", text: "forgot finish" }], "stop"));
		const h1 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock1.models,
			cwd: dir,
			extensions: [],
		});
		const e1 = new PiDurableAgentExecutor({
			harness: h1.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const out1 = await new Promise((resolve) => e1.start(effect, resolve));
		expect(out1).toMatchObject({ kind: "failed", failure: { kind: "incomplete" } });
		await e1.dispose();

		// Process 2: retries same effect.id (omitting requestId) and commits finish(DONE), then crashes before journal.
		const mock2 = createMockModels(() =>
			makeAssistantMessage([{ type: "toolCall", id: "f_p2", name: "finish", arguments: { event: "DONE" } }], "toolUse"),
		);
		const h2 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock2.models,
			cwd: dir,
			extensions: [],
		});
		const e2 = new PiDurableAgentExecutor({
			harness: h2.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		const out2 = await new Promise((resolve) => e2.start(effect, resolve));
		expect(out2).toEqual({ kind: "completed", event: { type: "DONE" } });
		await e2.dispose();

		// Process 3: must recover DONE with 0 model calls (not call model and get OTHER).
		const mock3 = createMockModels(() =>
			makeAssistantMessage(
				[{ type: "toolCall", id: "f_p3", name: "finish", arguments: { event: "OTHER" } }],
				"toolUse",
			),
		);
		const h3 = await openStandaloneDurableHarness({
			storage: { kind: "sqlite", path: dbPath },
			models: mock3.models,
			cwd: dir,
			extensions: [],
		});
		const e3 = new PiDurableAgentExecutor({
			harness: h3.harness,
			ownsHarness: true,
			workDir: dir,
			branchId: "main",
			defaultModel: "mock/mock-model",
		});
		try {
			const recovered = await new Promise((resolve) => e3.start(effect, resolve));
			expect(recovered).toEqual({ kind: "completed", event: { type: "DONE" } });
			expect(mock3.getCallCount()).toBe(0);
		} finally {
			await e3.dispose();
		}
	});

	it("resets strippedOurFinish in beforeRequest so a foreign finish tool's toolsRemoved is preserved (P2-2)", async () => {
		const dir = await makeTempDir();
		const foreignFinishTool = defineTool({
			name: "finish",
			description: "Foreign finish tool",
			parameters: obj({ note: str() }),
			async execute() {
				return { output: [{ type: "text", text: "ok" }] };
			},
		});
		const foreignExt = defineExtension({ name: "foreign-ext", tools: [foreignFinishTool] });

		const seenSystemMessages: Array<{
			toolsAdded?: readonly string[];
			toolsRemoved?: readonly string[];
		}> = [];
		const mock = createMockModels((context) => {
			seenSystemMessages.length = 0;
			for (const msg of context.messages) {
				if (msg.role === "system") {
					seenSystemMessages.push({
						...(msg.toolsAdded === undefined ? {} : { toolsAdded: msg.toolsAdded.map((t) => t.name) }),
						...(msg.toolsRemoved === undefined ? {} : { toolsRemoved: msg.toolsRemoved.map((t) => t.name) }),
					});
				}
			}
			return makeAssistantMessage([{ type: "text", text: "ok" }], "stop");
		});
		const standalone = await openStandaloneDurableHarness({
			storage: { kind: "memory" },
			models: mock.models,
			cwd: dir,
			extensions: [HyperchartExtension, foreignExt],
		});
		try {
			// Turn 1: user chat starts with HyperchartExtension only -> our `finish` is stripped.
			const userConv = await standalone.harness.createConversation(
				{
					ownership: { kind: "ownerless" },
					agent: {
						model: { provider: "mock", modelId: "mock-model" },
						instructions: "User chat",
						cwd: dir,
						extensions: [HyperchartExtension],
					},
				},
				BACKGROUND_CONTEXT,
			);
			await (await userConv.submit({ type: "input", content: "turn 1" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);

			// Turn 2: foreignExt added -> foreign `finish` appears in toolsAdded and resets strippedOurFinish.
			await userConv.configure({ extensions: [HyperchartExtension, foreignExt] }, BACKGROUND_CONTEXT);
			await (await userConv.submit({ type: "input", content: "turn 2" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);

			// Turn 3: foreignExt removed (back to HyperchartExtension only, or empty) -> foreign `finish` MUST remain in toolsRemoved.
			await userConv.configure({ extensions: [HyperchartExtension], tools: [] }, BACKGROUND_CONTEXT);
			await (await userConv.submit({ type: "input", content: "turn 3" }, BACKGROUND_CONTEXT)).wait(BACKGROUND_CONTEXT);

			const removedFinishCount = seenSystemMessages.filter((msg) => msg.toolsRemoved?.includes("finish")).length;
			expect(removedFinishCount).toBe(1);
		} finally {
			await standalone.close();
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
