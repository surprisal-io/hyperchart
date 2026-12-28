import { writeFileSync } from "node:fs";
import { mkdtemp, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	agent,
	artifact,
	artifactOf,
	chart,
	emit,
	explainReplay,
	final,
	gate,
	hyperchartSource,
	inspectChartAst,
	normalizeChartConfig,
	refs,
	result,
	script,
	z,
	type ChartAst,
	type ChartCst,
	type DurableLogRecord,
	type GateOpenedLog,
	type MachineEvent,
	type StateCst,
} from "../packages/hyperchart/src/index.js";
import { hyperchartRunFromRuntime } from "../packages/hyperchart/src/host/adapters.js";
import { createMachine, createMachineOutput, stepMachine } from "../packages/hyperchart/src/core/machine.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import { ArtifactStore } from "../packages/hyperchart/src/runtime/generic/artifact_store.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { JsonlLogStore } from "../packages/hyperchart/src/runtime/generic/log_store.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import {
	resolveRunPaths,
	withRunStorage,
	type RunStorage,
} from "../packages/hyperchart/src/runtime/generic/run_paths.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";
import { start } from "./helpers/execution.js";
import { collectHistoryRecords } from "./helpers/history.js";
import { commitUserInteractionResponse } from "./helpers/user_interaction_commit.js";

const node = process.execPath;
const directories: string[] = [];

afterEach(async () => {
	await Promise.all(directories.splice(0).map((path) => rm(path, { recursive: true, force: true })));
});

const Batch = z.object({ candidates: z.array(z.object({ id: z.string() })), note: z.string() });

function parse(config: ChartCst): ChartAst {
	const normalized = normalizeChartConfig(config);
	if (!normalized.ok) {
		throw new Error(JSON.stringify(normalized.diagnostics));
	}
	return normalized.ast;
}

function diagnosticsOf(config: ChartCst): ReadonlyArray<{ code: string; message: string; path?: string }> {
	const normalized = normalizeChartConfig(config);
	return normalized.ok ? [] : normalized.diagnostics;
}

function scriptProducer(code: string, shaped = true) {
	return script(node, ["-e", code], {
		artifacts: { batch: shaped ? artifact("batch.json", Batch) : artifact("batch.json") },
	});
}

const writeBatch = (candidates: string[], note: string) =>
	`require("node:fs").writeFileSync("batch.json", JSON.stringify({candidates:${JSON.stringify(
		candidates.map((id) => ({ id })),
	)},note:${JSON.stringify(note)}})); console.log(JSON.stringify({type:"GENERATED"}))`;

function gateChart(states: Record<string, StateCst>, initial = "generate"): ChartCst {
	return chart({ kind: "chart", id: "gate-artifact", initial, states });
}

const admitPayload = {
	batch: artifactOf("generate", { artifact: "batch" }),
	candidates: artifactOf("generate", { artifact: "batch", select: "candidates" }),
	parent: "p-1",
};

async function waitUntil(predicate: () => Promise<boolean>, timeoutMs = 5_000): Promise<void> {
	const started = Date.now();
	while (!(await predicate())) {
		if (Date.now() - started > timeoutMs) {
			throw new Error("timed out waiting for condition");
		}
		await new Promise((resolve) => setTimeout(resolve, 5));
	}
}

async function openedGate(store: JsonlLogStore, state: string): Promise<GateOpenedLog | undefined> {
	const records = await collectHistoryRecords(store, "main");
	return records.find(
		(record): record is GateOpenedLog & DurableLogRecord =>
			record.type === "gate" && record.kind === "opened" && record.actionUid.state === state,
	);
}

async function runFixture(ast: ChartAst, executor = new FakeAgentExecutor()) {
	const directory = await mkdtemp(join(tmpdir(), "gate-artifact-"));
	directories.push(directory);
	const storage: RunStorage = { kind: "jsonl", rootDir: directory, layout: "sha256" };
	const store = new JsonlLogStore(join(directory, "journal.jsonl"));
	await store.initializeRootBranch();
	const runtime = withRunStorage(
		storage,
		() =>
			new ChartRuntime({
				ast,
				branchId: "main",
				logStore: store,
				agentExecutor: executor,
				workDir: directory,
				chartDir: directory,
				runId: "run",
			}),
	);
	return { directory, store, runtime, runDir: resolveRunPaths("run", storage).runDir };
}

describe("artifactOf() leaves in gate() payloads: authoring", () => {
	const producer: StateCst = {
		kind: "state",
		action: scriptProducer(writeBatch(["a"], "n")),
		transitions: { GENERATED: "admit" },
	};

	it("normalizes, renders source and inspects artifact leaves", () => {
		const ast = parse(
			gateChart({
				generate: producer,
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const admit = ast.states.admit;
		expect(admit?.kind === "state" && admit.action.kind === "gate" ? admit.action.payload : undefined).toEqual({
			batch: { kind: "artifactOf", revision: "producer", state: "generate", artifact: "batch" },
			candidates: {
				kind: "artifactOf",
				revision: "producer",
				state: "generate",
				artifact: "batch",
				select: "candidates",
			},
			parent: "p-1",
		});
		const source = hyperchartSource(ast).replace(/\s+/g, " ");
		expect(source).toContain('batch: artifactOf("generate", { artifact: "batch", })');
		expect(source).toContain('candidates: artifactOf("generate", { artifact: "batch", select: "candidates", })');
		const inspected = inspectChartAst(ast).states.find((state) => state.id === "admit");
		expect(inspected?.gatePayload).toMatchObject({
			batch: { kind: "artifactOf", state: "generate", path: "batch" },
			candidates: { kind: "artifactOf", state: "generate", path: "batch.candidates" },
			parent: "p-1",
		});
		expect(inspected?.refs).toEqual(
			expect.arrayContaining([expect.objectContaining({ kind: "artifactOf", state: "generate", path: "batch" })]),
		);
	});

	it.each([
		{
			name: "a producer artifact without a declared shape",
			states: {
				generate: { ...producer, action: scriptProducer(writeBatch(["a"], "n"), false) },
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: { batch: artifactOf("generate") } }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			},
			code: "GATE_ARTIFACT_WITHOUT_SHAPE",
			path: "/states/admit/action/payload/batch",
		},
		{
			name: "a select path that is not in the shape",
			states: {
				generate: producer,
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: artifactOf("generate", { select: "candidatez" }) }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			},
			code: "UNKNOWN_ARTIFACT_SELECTOR",
			path: "/states/admit/action/payload",
		},
		{
			name: "an unknown artifact name",
			states: {
				generate: producer,
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: [artifactOf("generate", { artifact: "nope" })] }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			},
			code: "UNKNOWN_ARTIFACT",
			path: "/states/admit/action/payload/0",
		},
		{
			name: "ifMissing, which has no JSON content",
			states: {
				generate: producer,
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: { batch: artifactOf("generate", { ifMissing: "empty" }) } }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			},
			code: "INVALID_GATE_PAYLOAD",
			path: "/states/admit/action/payload/batch",
		},
		{
			name: "a producer that does not dominate the gate",
			states: {
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: { batch: artifactOf("generate") } }),
					transitions: { ADMITTED: "generate" },
				},
				generate: { ...producer, transitions: { GENERATED: "done" } },
				done: final(),
			},
			initial: "admit",
			code: "NON_DOMINATED_REF",
			path: "/states/admit/action/payload/batch",
		},
	] satisfies Array<{
		name: string;
		states: Record<string, StateCst>;
		initial?: string;
		code: string;
		path: string;
	}>)("rejects $name", ({ states, initial, code, path }) => {
		expect(diagnosticsOf(gateChart(states, initial))).toEqual(
			expect.arrayContaining([expect.objectContaining({ code, path })]),
		);
	});

	it("rejects artifact refs in other runtime data instead of embedding them literally", () => {
		const diagnostics = diagnosticsOf(
			gateChart({
				generate: {
					...producer,
					// @ts-expect-error artifactOf() is not runtime data outside gate payloads
					emit: [emit({ event: "batch.ready", payload: { batch: artifactOf("generate") } })],
				},
				admit: {
					kind: "state",
					action: gate({ event: "e", payload: { id: result("generate") } }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		expect(diagnostics).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ code: "ARTIFACT_REF_IN_DATA", path: "/states/generate/emit/0/payload/batch" }),
			]),
		);
	});

	it("types refs().artifactOf leaves as the artifact content or its selected value", () => {
		type Files = { generate: { batch: z.infer<typeof Batch> } };
		const typed = refs<Record<string, never>, Record<string, never>, Files>();
		const whole = typed.artifactOf("generate", { artifact: "batch" });
		const selected = typed.artifactOf("generate", { artifact: "batch", select: "candidates" });
		type ValueOf<R> = R extends { __value?(value: infer V): void } ? V : never;
		const wholeValue: ValueOf<typeof whole> = { candidates: [{ id: "a" }], note: "n" };
		const selectedValue: ValueOf<typeof selected> = [{ id: "a" }];
		// @ts-expect-error the selected value is the candidates array, not the whole batch
		const wrongValue: ValueOf<typeof selected> = { candidates: [], note: "n" };
		// @ts-expect-error select is checked against the declared shape
		typed.artifactOf("generate", { artifact: "batch", select: "candidatez" });
		expect([wholeValue, selectedValue, wrongValue]).toHaveLength(3);
		expect(selected).toEqual({ kind: "artifactOf", state: "generate", artifact: "batch", select: "candidates" });
	});
});

describe("artifactOf() leaves in gate() payloads: execution", () => {
	it("opens the gate with the accepted, guarded snapshot content and replays it without the store", async () => {
		const ast = parse(
			gateChart({
				generate: {
					kind: "state",
					action: agent("generator", {
						artifacts: { batch: artifact("batch.json", Batch) },
						validation: {
							// Accepts the second claim, then clobbers the live file: the gate must still
							// carry the pinned bytes that were accepted.
							guard: script(node, [
								"-e",
								'let s="";process.stdin.on("data",c=>s+=c);process.stdin.on("end",()=>{const ok=JSON.parse(s).output.accept;if(ok){require("node:fs").writeFileSync("batch.json",JSON.stringify({candidates:[{id:"live"}],note:"live"}));}process.exit(ok?0:1);});',
							]),
							onFail: { nudge: 1, restart: 0 },
						},
					}),
					transitions: { GENERATED: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const executor = new FakeAgentExecutor({
			generate: [
				{ type: "GENERATED", output: { accept: false } },
				{ type: "GENERATED", output: { accept: true } },
			],
		});
		const fixture = await runFixture(ast, executor);
		const startAgent = executor.start.bind(executor);
		executor.start = (effect, emitOutcome) => {
			const candidates = effect.recovery === undefined ? [{ id: "rejected" }] : [{ id: "a" }, { id: "b" }];
			writeFileSync(join(fixture.directory, "batch.json"), JSON.stringify({ candidates, note: "accepted" }));
			startAgent(effect, emitOutcome);
		};
		const running = start(fixture.runtime);
		await waitUntil(async () => (await openedGate(fixture.store, "admit")) !== undefined);
		const opened = await openedGate(fixture.store, "admit");
		if (opened === undefined || !("seqId" in opened)) {
			throw new Error("gate should be open");
		}
		const accepted = { candidates: [{ id: "a" }, { id: "b" }], note: "accepted" };
		expect(opened.payload).toEqual({ batch: accepted, candidates: accepted.candidates, parent: "p-1" });
		const records = await collectHistoryRecords(fixture.store, "main");
		const pins = projectBranch(createBranchProjection(ast), ast, records).artifactPins;
		const pin = pins["batch.json"];
		expect(pin).toBeDefined();
		expect(opened.payloadArtifacts).toEqual({
			"/batch": { state: "generate", artifact: "batch", hash: pin?.hash, size: pin?.size },
			"/candidates": { state: "generate", artifact: "batch", select: "candidates", hash: pin?.hash, size: pin?.size },
		});

		const committed = await commitUserInteractionResponse(fixture.store, ast, opened.seqId, { type: "ADMITTED" });
		fixture.runtime.acknowledgeCommittedRecords([committed.record], `test-control:${committed.record.seqId}`);
		const finalState = await running;
		await fixture.runtime.dispose();
		expect(finalState.projection.activeLeaves).toEqual(["done"]);

		// Replay, projection and the inspector read the recorded payload; none of them reads the store.
		await rm(join(fixture.runDir, "artifact_store"), { recursive: true, force: true });
		const history = await collectHistoryRecords(fixture.store, "main");
		const replay = explainReplay(ast, history);
		expect(replay.broken).toBeUndefined();
		expect(replay.stale).toEqual([]);
		const throughOpen = history.filter((record) => record.seqId <= opened.seqId);
		const run = hyperchartRunFromRuntime(inspectChartAst(ast), ast, throughOpen);
		expect(run.issues ?? []).toEqual([]);
		expect(run.states.find((state) => state.id === "admit")?.visitHistory?.at(-1)?.invocation).toEqual({
			kind: "gate",
			event: "dedup.requested",
			payload: opened.payload,
		});
		await fixture.store.close();
	}, 20_000);

	it("reports a recorded leaf whose pin no longer matches the accepted snapshot as stale", async () => {
		const ast = parse(
			gateChart({
				generate: {
					kind: "state",
					action: scriptProducer(writeBatch(["a"], "n")),
					transitions: { GENERATED: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		const running = start(fixture.runtime);
		await waitUntil(async () => (await openedGate(fixture.store, "admit")) !== undefined);
		await fixture.runtime.dispose();
		await running.catch(() => undefined);
		const history = await collectHistoryRecords(fixture.store, "main");
		expect(explainReplay(ast, history).stale).toEqual([]);
		const tampered = history.map((record) =>
			record.type === "gate" && record.kind === "opened"
				? {
						...record,
						payloadArtifacts: {
							...record.payloadArtifacts,
							"/batch": { state: "generate", artifact: "batch", hash: "0".repeat(64), size: 1 },
						},
					}
				: record,
		);
		expect(explainReplay(ast, tampered).stale).toEqual([
			expect.objectContaining({ reason: "gate_contract_changed", state: "admit" }),
		]);
		// A changed selector in the current chart is a changed gate contract too.
		const reselected = parse(
			gateChart({
				generate: {
					kind: "state",
					action: scriptProducer(writeBatch(["a"], "n")),
					transitions: { GENERATED: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({
						event: "dedup.requested",
						payload: { ...admitPayload, candidates: artifactOf("generate", { artifact: "batch", select: "note" }) },
					}),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		expect(explainReplay(reselected, history).stale).toEqual(
			expect.arrayContaining([expect.objectContaining({ reason: "gate_contract_changed", state: "admit" })]),
		);
		await fixture.store.close();
	}, 20_000);

	it("re-reads when the pins moved under an in-flight read and opens only with current pins", async () => {
		const ast = parse(
			gateChart({
				generate: {
					kind: "state",
					action: scriptProducer(writeBatch(["a"], "n")),
					transitions: { GENERATED: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		const running = start(fixture.runtime);
		await waitUntil(async () => (await openedGate(fixture.store, "admit")) !== undefined);
		await fixture.runtime.dispose();
		await running.catch(() => undefined);
		const history = await collectHistoryRecords(fixture.store, "main");
		const opened = await openedGate(fixture.store, "admit");
		if (opened === undefined || !("seqId" in opened)) {
			throw new Error("gate should be open");
		}
		const beforeOpen = history.filter((record) => record.seqId < opened.seqId);
		const machine = createMachine(ast, projectBranch(createBranchProjection(ast), ast, beforeOpen));
		const initial = createMachineOutput(machine, []);
		const read =
			initial.kind === "effect" ? initial.effects.find((effect) => effect.kind === "gate_payload") : undefined;
		if (read?.kind !== "gate_payload") {
			throw new Error("expected a gate payload read");
		}
		const recordedPin = opened.payloadArtifacts?.["/batch"];
		const pin = { hash: recordedPin?.hash, size: recordedPin?.size };
		expect(read.artifacts.map((artifact) => [artifact.pointer, artifact.select, artifact.snapshot])).toEqual([
			["/batch", undefined, pin],
			["/candidates", "candidates", pin],
		]);
		const answer = (hash: string): MachineEvent => ({
			kind: "gate_payload",
			effectId: read.id,
			outcome: {
				kind: "resolved",
				values: {
					"/batch": { hash, value: { candidates: [{ id: "a" }], note: "n" } },
					"/candidates": { hash, value: [{ id: "a" }] },
				},
			},
		});
		const stale = stepMachine(machine, answer("f".repeat(64)));
		expect(stale.kind === "effect" ? stale.effects.map((effect) => effect.kind) : []).toEqual(["gate_payload"]);
		const current = stepMachine(machine, answer(read.artifacts[0]?.snapshot.hash ?? ""));
		const appended =
			current.kind === "effect" ? current.effects.find((effect) => effect.kind === "durable_records") : undefined;
		const openedDraft = appended?.kind === "durable_records" ? appended.records[0] : undefined;
		expect(openedDraft?.type === "gate" && openedDraft.kind === "opened" ? openedDraft : undefined).toMatchObject({
			payload: opened.payload as object,
			payloadArtifacts: opened.payloadArtifacts as object,
		});
		const failed = stepMachine(createMachine(ast, projectBranch(createBranchProjection(ast), ast, beforeOpen)), {
			kind: "gate_payload",
			effectId: read.id,
			outcome: { kind: "failed", error: "boom" },
		});
		expect(failed.kind === "effect" ? failed.effects : []).toEqual(
			expect.arrayContaining([
				expect.objectContaining({
					kind: "durable_records",
					records: [{ type: "failure_intent", origin: "admit", error: "boom", failureKind: "runtime" }],
				}),
			]),
		);
		await fixture.store.close();
	}, 20_000);

	it("fails closed when the accepted snapshot bytes are missing from the store", async () => {
		const ast = parse(
			gateChart({
				generate: {
					kind: "state",
					action: scriptProducer(writeBatch(["a"], "n")),
					transitions: { GENERATED: "hold" },
				},
				hold: {
					kind: "state",
					action: gate({ event: "hold.requested", payload: null }),
					transitions: { CONTINUE: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		const running = start(fixture.runtime);
		await waitUntil(async () => (await openedGate(fixture.store, "hold")) !== undefined);
		const hold = await openedGate(fixture.store, "hold");
		if (hold === undefined || !("seqId" in hold)) {
			throw new Error("hold gate should be open");
		}
		const records = await collectHistoryRecords(fixture.store, "main");
		const pin = projectBranch(createBranchProjection(ast), ast, records).artifactPins["batch.json"];
		if (pin === undefined) {
			throw new Error("producer should be pinned");
		}
		await unlink(new ArtifactStore(fixture.runDir).objectPath(pin.hash));
		const committed = await commitUserInteractionResponse(fixture.store, ast, hold.seqId, { type: "CONTINUE" });
		fixture.runtime.acknowledgeCommittedRecords([committed.record], `test-control:${committed.record.seqId}`);
		const finalState = await running;
		await fixture.runtime.dispose();
		expect(finalState.projection.failure).toMatchObject({ origin: "admit" });
		expect(JSON.stringify(finalState.projection.failure)).toContain("is missing");
		expect(await openedGate(fixture.store, "admit")).toBeUndefined();
		await fixture.store.close();
	}, 20_000);

	it("fails closed when the producer completion has no accepted pin", async () => {
		const ast = parse(
			gateChart({
				generate: {
					kind: "state",
					action: scriptProducer(writeBatch(["a"], "n")),
					transitions: { GENERATED: "admit" },
				},
				admit: {
					kind: "state",
					action: gate({ event: "dedup.requested", payload: admitPayload }),
					transitions: { ADMITTED: "done" },
				},
				done: final(),
			}),
		);
		const directory = await mkdtemp(join(tmpdir(), "gate-artifact-unpinned-"));
		directories.push(directory);
		// No runId: completions are admitted unpinned, so there is no accepted snapshot to read.
		const runtime = new ChartRuntime({
			ast,
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: new FakeAgentExecutor(),
			workDir: directory,
			chartDir: directory,
		});
		await expect(start(runtime)).rejects.toThrow("artifactOf('generate') has no accepted snapshot to read");
		await runtime.dispose();
	}, 20_000);
});
