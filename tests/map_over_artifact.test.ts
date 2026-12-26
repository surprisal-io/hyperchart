import { mkdtemp, readFile, rm, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	agent,
	artifact,
	artifactOf,
	chart,
	explainReplay,
	final,
	gate,
	hyperchartSource,
	inspectChartAst,
	joinArtifactOf,
	map,
	normalizeChartConfig,
	refs,
	script,
	t,
	z,
	type ChartAst,
	type ChartCst,
	type DurableLogRecord,
	type DurableRecordDraft,
	type MachineEvent,
	type MachineOutput,
	type MapOverArtifactEffect,
	type StateCst,
} from "../packages/hyperchart/src/index.js";
import { createMachine, createMachineOutput, stepMachine } from "../packages/hyperchart/src/core/machine.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import { hyperchartRunFromInspectResult, hyperchartRunFromRuntime } from "../packages/hyperchart/src/host/adapters.js";
import { mapItemSchema } from "../packages/hyperchart/src/react/components/inspector/helpers/dslRefs.js";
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

const Batch = z.object({
	candidates: z.array(z.object({ id: z.string() })),
	byName: z.record(z.string(), z.object({ weight: z.number() })),
	note: z.string(),
});

const batchContent = (ids: readonly string[]) => ({
	candidates: ids.map((id) => ({ id })),
	byName: { left: { weight: 1 }, right: { weight: 2 } },
	note: "n",
});

type SpawnedRecord = Extract<DurableLogRecord, { type: "spawned" }>;
type SpawnedDraft = Extract<DurableRecordDraft, { type: "spawned" }>;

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

const writeBatch = (ids: readonly string[]) =>
	`require("node:fs").writeFileSync("batch.json", ${JSON.stringify(JSON.stringify(batchContent(ids)))}); console.log(JSON.stringify({type:"GENERATED"}))`;

const producer = (code: string, target = "screen", shaped = true): StateCst => ({
	kind: "state",
	action: script(node, ["-e", code], {
		artifacts: { batch: shaped ? artifact("batch.json", Batch) : artifact("batch.json") },
	}),
	transitions: { GENERATED: target },
});

const candidates = artifactOf("generate", { artifact: "batch", select: "candidates" });

/** A map whose instances finish by writing nothing: only the fan-out itself is under test. */
function screen(over: Parameters<typeof map>[0]["over"], onDone = "done"): StateCst {
	return map({
		over,
		initial: "check",
		states: {
			check: {
				kind: "state",
				action: script(node, ["-e", 'console.log(JSON.stringify({type:"CHECKED"}))']),
				transitions: { CHECKED: "checked" },
			},
			checked: final(),
		},
		onDone,
	});
}

function mapChart(states: Record<string, StateCst>, initial = "generate"): ChartCst {
	return chart({ kind: "chart", id: "map-over-artifact", initial, states });
}

const simpleChart = (over: Parameters<typeof map>[0]["over"] = candidates, ids = ["a", "b"]) =>
	mapChart({ generate: producer(writeBatch(ids)), screen: screen(over), done: final() });

const spawnedOf = (records: readonly DurableLogRecord[]) =>
	records.filter((record): record is SpawnedRecord => record.type === "spawned");

async function runFixture(ast: ChartAst, executor = new FakeAgentExecutor()) {
	const directory = await mkdtemp(join(tmpdir(), "map-over-artifact-"));
	directories.push(directory);
	const storage: RunStorage = { kind: "jsonl", rootDir: directory, layout: "sha256" };
	const store = new JsonlLogStore(join(directory, "journal.jsonl"));
	await store.initializeRootBranch();
	const createRuntime = () =>
		withRunStorage(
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
	return {
		directory,
		store,
		createRuntime,
		runDir: resolveRunPaths("run", storage).runDir,
		history: () => collectHistoryRecords(store, "main"),
	};
}

async function runToEnd(fixture: Awaited<ReturnType<typeof runFixture>>) {
	const runtime = fixture.createRuntime();
	const finalState = await start(runtime);
	await runtime.dispose();
	return finalState;
}

/** History of a finished run cut right before its first spawned fact. */
async function historyBeforeSpawn(ast: ChartAst) {
	const fixture = await runFixture(ast);
	await runToEnd(fixture);
	const history = await fixture.history();
	const spawned = spawnedOf(history)[0];
	if (spawned === undefined) {
		throw new Error("map should have spawned");
	}
	await fixture.store.close();
	return { spawned, beforeSpawn: history.filter((record) => record.seqId < spawned.seqId) };
}

const effectsOf = (output: MachineOutput) => (output.kind === "effect" ? output.effects : []);
const readsOf = (output: MachineOutput) =>
	effectsOf(output).filter((effect): effect is MapOverArtifactEffect => effect.kind === "map_over_artifact");
const spawnDraftsOf = (output: MachineOutput) =>
	effectsOf(output).flatMap((effect) =>
		effect.kind === "durable_records"
			? effect.records.filter((record): record is SpawnedDraft => record.type === "spawned")
			: [],
	);

function onlyRead(output: MachineOutput): MapOverArtifactEffect {
	const reads = readsOf(output);
	const read = reads[0];
	if (read === undefined || reads.length !== 1) {
		throw new Error(`expected one map_over_artifact read, got ${reads.length}`);
	}
	return read;
}

describe("map over artifactOf(): authoring", () => {
	it("normalizes, renders source and inspects the ref with its item schema", () => {
		const ast = parse(simpleChart());
		const state = ast.states.screen;
		expect(state?.kind === "map" ? state.over : undefined).toEqual({
			kind: "artifactOf",
			revision: "producer",
			state: "generate",
			artifact: "batch",
			select: "candidates",
		});
		expect(hyperchartSource(ast).replace(/\s+/g, " ")).toContain(
			'over: artifactOf("generate", { artifact: "batch", select: "candidates", })',
		);
		const inspected = inspectChartAst(ast);
		const inspectedMap = inspected.states.find((candidate) => candidate.id === "screen");
		expect(inspectedMap).toMatchObject({
			over: 'artifactOf("generate", { artifact: "batch", select: "candidates" })',
			overSchema: { type: "array", items: { type: "object", properties: { id: { type: "string" } } } },
			refs: [{ kind: "artifactOf", state: "generate", path: "batch.candidates" }],
		});
		// The inspector types item() from the same schema.
		const run = hyperchartRunFromInspectResult(inspected);
		expect(mapItemSchema(run.states.find((candidate) => candidate.id === "screen"))?.schema).toMatchObject({
			type: "object",
			properties: { id: { type: "string" } },
		});
	});

	const generate = producer(writeBatch(["a"]));
	const withOver = (over: Parameters<typeof map>[0]["over"], generateState = generate) => ({
		generate: generateState,
		screen: screen(over),
		done: final(),
	});

	it.each([
		{
			name: "a producer without artifacts",
			states: withOver(artifactOf("generate"), {
				kind: "state",
				action: script(node, ["-e", ""]),
				transitions: { GENERATED: "screen" },
			}),
			code: "UNKNOWN_FILE_SOURCE",
		},
		{
			name: "an unknown artifact name",
			states: withOver(artifactOf("generate", { artifact: "nope" })),
			code: "UNKNOWN_ARTIFACT",
		},
		{
			name: "an ambiguous producer",
			states: withOver(artifactOf("generate"), {
				kind: "state",
				action: script(node, ["-e", ""], {
					artifacts: { batch: artifact("batch.json", Batch), other: artifact("other.json", Batch) },
				}),
				transitions: { GENERATED: "screen" },
			}),
			code: "AMBIGUOUS_ARTIFACT",
		},
		{
			name: "a producer artifact without a declared shape",
			states: withOver(artifactOf("generate"), producer(writeBatch(["a"]), "screen", false)),
			code: "MAP_ARTIFACT_WITHOUT_SHAPE",
		},
		{
			name: "a select path that is not in the shape",
			states: withOver(artifactOf("generate", { select: "candidatez" })),
			code: "UNKNOWN_ARTIFACT_SELECTOR",
		},
		{
			name: "ifMissing, which has no JSON content",
			states: withOver(artifactOf("generate", { select: "candidates", ifMissing: "empty" })),
			code: "INVALID_MAP",
		},
		{
			name: "joinArtifactOf()",
			// @ts-expect-error over takes one value, not a fan-in
			states: withOver(joinArtifactOf("generate")),
			code: "ARTIFACT_REF_IN_DATA",
		},
		{
			name: "a producer that does not dominate the map",
			states: {
				screen: screen(candidates, "generate"),
				generate: producer(writeBatch(["a"]), "done"),
				done: final(),
			},
			initial: "screen",
			code: "NON_DOMINATED_REF",
		},
	] satisfies Array<{
		name: string;
		states: Record<string, StateCst>;
		initial?: string;
		code: string;
	}>)("rejects $name", ({ states, initial, code }) => {
		expect(diagnosticsOf(mapChart(states, initial))).toEqual([
			expect.objectContaining({ code, path: "/states/screen/over" }),
		]);
	});

	it("keeps rejecting artifact refs in transition inputs", () => {
		const diagnostics = diagnosticsOf(
			mapChart({
				generate: {
					kind: "state",
					action: script(node, ["-e", ""], { artifacts: { batch: artifact("batch.json", Batch) } }),
					transitions: {
						GENERATED: {
							target: "use",
							// @ts-expect-error transition inputs are resolved inside projection, which has no artifact store
							input: { batch: artifactOf("generate") },
						},
					},
				},
				use: {
					kind: "state",
					input: { batch: Batch },
					action: script(node, ["-e", ""]),
					transitions: { OK: "done" },
				},
				done: final(),
			}),
		);
		expect(diagnostics).toEqual(
			expect.arrayContaining([expect.objectContaining({ path: "/states/generate/transitions/GENERATED/input/batch" })]),
		);
	});

	it("types item() from the selected artifact and verifies it against the Maps registry", () => {
		type Files = { generate: { batch: z.infer<typeof Batch> } };
		type NoResults = Record<never, never>;
		const typed = refs<Record<string, never>, NoResults, Files, { screen: { id: string } }>();
		const body = <const Over extends Parameters<typeof map>[0]["over"]>(over: Over) =>
			({
				kind: "chart",
				id: "typed-map-over-artifact",
				initial: "generate",
				states: {
					generate: {
						kind: "state",
						action: script(node, ["generate.js"], { artifacts: { batch: artifact("batch.json", Batch) } }),
						transitions: { GENERATED: "screen" },
					},
					screen: map({
						over,
						initial: "check",
						states: {
							check: {
								kind: "state",
								action: agent("checker", { task: t`Check ${typed.item("screen", "id")}` }),
								transitions: { CHECKED: "checked" },
							},
							checked: final(),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}) as const;
		const array = body(typed.artifactOf("generate", { artifact: "batch", select: "candidates" }));
		const record = body(typed.artifactOf("generate", { artifact: "batch", select: "byName" }));
		expect(diagnosticsOf(typed.chart(array))).toEqual([]);
		// @ts-expect-error maps registry is out of sync: byName items are { weight: number }
		typed.chart(record);
		const byName = refs<Record<string, never>, NoResults, Files, { screen: { weight: number } }>();
		expect(byName.chart(record).id).toBe("typed-map-over-artifact");
		// @ts-expect-error select is checked against the declared shape
		typed.artifactOf("generate", { artifact: "batch", select: "candidatez" });
	});
});

describe("map over artifactOf(): execution", () => {
	it("spawns from the accepted snapshot, not the live file, and replays without the store", async () => {
		const ast = parse(
			mapChart({
				generate: producer(writeBatch(["a", "b"]), "clobber"),
				clobber: {
					kind: "state",
					action: script(node, ["-e", writeBatch(["live"]).replace("GENERATED", "CLOBBERED")]),
					transitions: { CLOBBERED: "screen" },
				},
				screen: screen(candidates),
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		const finalState = await runToEnd(fixture);
		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		const history = await fixture.history();
		// The spawned fact has the same record shape as any other fan-out.
		expect(spawnedOf(history)).toEqual([
			{
				type: "spawned",
				path: "screen",
				instances: { "0": { id: "a" }, "1": { id: "b" } },
				seqId: expect.any(Number),
				parentId: expect.any(Number),
				branchId: "main",
				timestamp: expect.any(Number),
			},
		]);

		await rm(join(fixture.runDir, "artifact_store"), { recursive: true, force: true });
		const replay = explainReplay(ast, history);
		expect(replay).toMatchObject({ skipped: [], stale: [] });
		expect(replay.broken).toBeUndefined();
		const run = hyperchartRunFromRuntime(inspectChartAst(ast), ast, history);
		expect(run.issues ?? []).toEqual([]);
		expect(run.states.find((state) => state.id === "screen")?.mapConfig?.items).toHaveLength(2);
		await fixture.store.close();
	}, 20_000);

	it("fans out over record values and completes an empty selection", async () => {
		const record = await runFixture(parse(simpleChart(artifactOf("generate", { select: "byName" }))));
		await runToEnd(record);
		expect(spawnedOf(await record.history()).map((entry) => entry.instances)).toEqual([
			{ left: { weight: 1 }, right: { weight: 2 } },
		]);
		await record.store.close();
		const empty = await runFixture(parse(simpleChart(candidates, [])));
		const finalState = await runToEnd(empty);
		expect(finalState.projection.activeLeaves).toEqual(["done"]);
		expect(spawnedOf(await empty.history()).map((entry) => entry.instances)).toEqual([{}]);
		await empty.store.close();
	}, 20_000);

	it("reads the producer of the enclosing map instance for a nested map", async () => {
		const ast = parse(
			mapChart({
				generate: producer(writeBatch(["a", "b"]), "outer"),
				outer: map({
					over: candidates,
					initial: "split",
					states: {
						split: {
							kind: "state",
							action: script(
								node,
								[
									"-e",
									'const id=process.env.ID;require("node:fs").writeFileSync("parts-"+id+".json",JSON.stringify([id+"1",id+"2"]));console.log(JSON.stringify({type:"SPLIT"}))',
								],
								{
									env: { ID: t`${refs<never, never, never, { outer: { id: string } }>().item("outer", "id")}` },
									artifacts: {
										parts: artifact(
											t`parts-${refs<never, never, never, { outer: { id: string } }>().item("outer", "id")}.json`,
											z.array(z.string()),
										),
									},
								},
							),
							transitions: { SPLIT: "inner" },
						},
						inner: screen(artifactOf("outer.split"), "finished"),
						finished: final(),
					},
					onDone: "done",
				}),
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		await runToEnd(fixture);
		const spawned = Object.fromEntries(
			spawnedOf(await fixture.history()).map((entry) => [entry.path, Object.values(entry.instances)]),
		);
		expect(spawned).toEqual({
			outer: [{ id: "a" }, { id: "b" }],
			"outer#0.inner": ["a1", "a2"],
			"outer#1.inner": ["b1", "b2"],
		});
		await fixture.store.close();
	}, 20_000);

	it("reads the current accepted revision on every visit and again after a rewind", async () => {
		const generate =
			'const fs=require("node:fs");const n=fs.existsSync("count")?Number(fs.readFileSync("count","utf8"))+1:1;fs.writeFileSync("count",String(n));' +
			'fs.writeFileSync("batch.json",JSON.stringify({candidates:[{id:"visit-"+n}],byName:{},note:"n"}));console.log(JSON.stringify({type:"GENERATED"}))';
		const ast = parse(
			mapChart({
				generate: producer(generate),
				screen: screen(candidates, "route"),
				route: {
					kind: "state",
					action: script(node, [
						"-e",
						'console.log(JSON.stringify({type:require("node:fs").readFileSync("count","utf8")==="1"?"AGAIN":"ENOUGH"}))',
					]),
					transitions: { AGAIN: "generate", ENOUGH: "done" },
				},
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		await runToEnd(fixture);
		const items = async () =>
			spawnedOf(await fixture.history()).map((entry) => (entry.instances["0"] as { id: string }).id);
		expect(await items()).toEqual(["visit-1", "visit-2"]);

		// Rewind before the second fan-out: the same accepted pin is read again.
		const second = spawnedOf(await fixture.history())[1];
		await fixture.store.moveBranch("main", second?.parentId ?? null);
		expect(await items()).toEqual(["visit-1"]);
		await runToEnd(fixture);
		expect(await items()).toEqual(["visit-1", "visit-2"]);

		// Rewind before the first fan-out: the first revision is read although a later one was accepted since.
		const first = spawnedOf(await fixture.history())[0];
		await fixture.store.moveBranch("main", first?.parentId ?? null);
		await runToEnd(fixture);
		expect(await items()).toEqual(["visit-1"]);
		expect(await readFile(join(fixture.directory, "count"), "utf8")).toBe("2");
		expect(explainReplay(ast, await fixture.history())).toMatchObject({ skipped: [], stale: [] });
		await fixture.store.close();
	}, 20_000);

	it("ignores an answer for a moved pin, reads the current one, and spawns exactly once", async () => {
		const ast = parse(simpleChart());
		const { beforeSpawn, spawned } = await historyBeforeSpawn(ast);
		const projection = projectBranch(createBranchProjection(ast), ast, beforeSpawn);
		const pin = projection.artifactPins["batch.json"];
		const machine = createMachine(ast, projection);
		const read = onlyRead(createMachineOutput(machine, []));
		expect(read).toMatchObject({
			map: "screen",
			artifact: { name: "batch", sourceState: "generate", select: "candidates", snapshot: pin },
		});
		const answer = (effect: MapOverArtifactEffect, ids: readonly string[]): MachineEvent => ({
			kind: "map_over_artifact",
			effectId: effect.id,
			outcome: { kind: "resolved", value: ids.map((id) => ({ id })) },
		});

		const moved = { hash: "f".repeat(64), size: 1 };
		projection.artifactVersions.generate = { batch: { path: "batch.json", snapshot: moved } };
		const stale = stepMachine(machine, answer(read, ["stale"]));
		expect(spawnDraftsOf(stale)).toEqual([]);
		const reread = onlyRead(stale);
		expect(reread.artifact.snapshot).toEqual(moved);

		const resolved = stepMachine(machine, answer(reread, ["current"]));
		expect(readsOf(resolved)).toEqual([]);
		expect(spawnDraftsOf(resolved)).toEqual([
			{ type: "spawned", path: "screen", instances: { "0": { id: "current" } } },
		]);
		// A late duplicate answer and a late failure of the old read arrive before the spawn is acknowledged.
		expect(effectsOf(stepMachine(machine, answer(reread, ["current"])))).toEqual([]);
		expect(
			effectsOf(
				stepMachine(machine, {
					kind: "map_over_artifact",
					effectId: read.id,
					outcome: { kind: "failed", error: "gone" },
				}),
			),
		).toEqual([]);

		const acknowledged = stepMachine(machine, {
			kind: "durable_records_added",
			effectId: "spawn:screen",
			records: [{ ...spawned, instances: { "0": { id: "current" } } }],
		});
		expect(readsOf(acknowledged)).toEqual([]);
		expect(spawnDraftsOf(acknowledged)).toEqual([]);
		expect(machine.projection.activeLeaves).toEqual(["screen#0.check"]);
		expect(machine.mapOverValues.size).toBe(0);
		expect(effectsOf(stepMachine(machine, answer(reread, ["current"])))).toEqual([]);
	}, 20_000);

	it("turns a failed read into a failure of the map", async () => {
		const ast = parse(simpleChart());
		const { beforeSpawn } = await historyBeforeSpawn(ast);
		const machine = createMachine(ast, projectBranch(createBranchProjection(ast), ast, beforeSpawn));
		const read = onlyRead(createMachineOutput(machine, []));
		const failed = stepMachine(machine, {
			kind: "map_over_artifact",
			effectId: read.id,
			outcome: { kind: "failed", error: "boom", failureKind: "validation" },
		});
		expect(effectsOf(failed)).toEqual([
			expect.objectContaining({
				kind: "durable_records",
				records: [{ type: "failure_intent", origin: "screen", error: "boom", failureKind: "validation" }],
			}),
		]);
	}, 20_000);

	it("fails closed when the accepted snapshot bytes are missing from the store", async () => {
		const ast = parse(
			mapChart({
				generate: producer(writeBatch(["a"]), "hold"),
				hold: {
					kind: "state",
					action: gate({ event: "hold.requested", payload: null }),
					transitions: { CONTINUE: "screen" },
				},
				screen: screen(candidates),
				done: final(),
			}),
		);
		const fixture = await runFixture(ast);
		const runtime = fixture.createRuntime();
		const running = start(runtime);
		const openedHold = async () =>
			(await fixture.history()).find((record) => record.type === "gate" && record.kind === "opened");
		await expect.poll(openedHold, { timeout: 5_000 }).toBeDefined();
		const hold = await openedHold();
		const pin = projectBranch(createBranchProjection(ast), ast, await fixture.history()).artifactPins["batch.json"];
		if (hold === undefined || pin === undefined) {
			throw new Error("the producer should be pinned and the hold gate open");
		}
		await unlink(new ArtifactStore(fixture.runDir).objectPath(pin.hash));
		const committed = await commitUserInteractionResponse(fixture.store, ast, hold.seqId, { type: "CONTINUE" });
		runtime.acknowledgeCommittedRecords([committed.record], `test-control:${committed.record.seqId}`);
		const finalState = await running;
		await runtime.dispose();
		expect(finalState.projection.failure).toMatchObject({ origin: "screen", failureKind: "runtime" });
		expect(String(finalState.projection.failure?.error)).toContain("is missing");
		const history = await fixture.history();
		expect(spawnedOf(history)).toEqual([]);
		const run = hyperchartRunFromRuntime(inspectChartAst(ast), ast, history);
		expect(run.states.find((state) => state.id === "screen")?.status).toBe("failed");
		await fixture.store.close();
	}, 20_000);

	it("fails closed when the producer completion has no accepted pin", async () => {
		const directory = await mkdtemp(join(tmpdir(), "map-over-unpinned-"));
		directories.push(directory);
		// No runId: completions are admitted unpinned, so there is no accepted snapshot to read.
		const runtime = new ChartRuntime({
			ast: parse(simpleChart()),
			branchId: "main",
			logStore: new MemoryLogStore(),
			agentExecutor: new FakeAgentExecutor(),
			workDir: directory,
			chartDir: directory,
		});
		await expect(start(runtime)).rejects.toThrow("Map screen: artifactOf('generate') has no accepted snapshot to read");
		await runtime.dispose();
	}, 20_000);
});
