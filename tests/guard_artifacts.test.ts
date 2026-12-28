import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { afterEach, describe, expect, it } from "vitest";
import { start } from "./helpers/execution.js";
import {
	agent,
	artifact,
	chart,
	contract,
	event,
	final,
	failed,
	hyperchartSource,
	inspectChartAst,
	normalizeChartConfig,
	script,
	tsImport,
	z,
} from "../packages/hyperchart/src/index.js";
import { arg, input, joinArtifactOf, result, t, visit } from "../packages/hyperchart/src/core/dsl.js";
import type {
	ChartAst,
	ChartCst,
	ChartEvent,
	Templatable,
	ArtifactOfCst,
	JoinArtifactOfCst,
	SchemaRegistryLike,
	JsonSchema,
	SchemaAst,
} from "../packages/hyperchart/src/index.js";
import { ChartRuntime } from "../packages/hyperchart/src/runtime/generic/chart_runtime.js";
import { MemoryLogStore } from "../packages/hyperchart/src/runtime/generic/memory_log_store.js";
import { FakeAgentExecutor } from "./fake_agent_executor.js";
import {
	checkArtifactFile,
	renderedArtifactPath,
	resolveArtifactValue,
} from "../packages/hyperchart/src/runtime/generic/artifacts.js";

const node = process.execPath;
const tempDirs: string[] = [];

afterEach(async () => {
	await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
	const dir = await mkdtemp(join(tmpdir(), "hyperchart-guard-env-"));
	tempDirs.push(dir);
	return dir;
}

function schema(value: z.ZodType): SchemaAst {
	return { kind: "jsonSchema", schema: z.toJSONSchema(value) as JsonSchema };
}

function parsed(config: ChartCst) {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(result.diagnostics.map((entry) => entry.message).join("\n"));
	}
	return result;
}

async function run(
	ast: ChartAst,
	workDir: string,
	args?: Record<string, unknown>,
	executor = new FakeAgentExecutor(),
	schemaRegistry?: SchemaRegistryLike,
) {
	const runtime = new ChartRuntime({
		ast,
		branchId: "main",
		logStore: new MemoryLogStore(),
		agentExecutor: executor,
		workDir,
		chartDir: workDir,
		...(schemaRegistry === undefined ? {} : { schemaRegistry }),
	});
	try {
		return await start(runtime, args);
	} finally {
		await runtime.dispose();
	}
}

function envGuard(env: Record<string, Templatable | ArtifactOfCst | JoinArtifactOfCst>) {
	return script(
		node,
		[
			"-e",
			`let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => { const e = JSON.parse(s); require("node:fs").writeFileSync("seen-env.json", JSON.stringify({env: process.env, event: e})); process.exit(e.type === "DONE" && !("artifacts" in e) ? 0 : 1); });`,
		],
		{ env },
	);
}

describe("validation script env", () => {
	it("passes rendered env to an imported guard without spawning a subprocess", async () => {
		const dir = await tempDir();
		await writeFile(
			join(dir, "guard.mjs"),
			`export function check(event, context, invocation) {
			  return event.output?.count === Number(invocation?.env?.EXPECTED)
			    && context.invocation?.branchId === "main";
			}`,
		);
		const ast = parsed(
			chart({
				kind: "chart",
				id: "imported-env",
				args: { expected: { default: 8 } },
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							validation: {
								guard: tsImport("./guard.mjs", "check", {
									env: { EXPECTED: t`${arg("expected")}` },
								}),
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		).ast;

		const result = await run(
			ast,
			dir,
			{ expected: 3 },
			new FakeAgentExecutor({ work: [{ type: "DONE", output: { count: 3 } }] }),
		);
		expect(result.projection.activeLeaves).toEqual(["done"]);
	});

	it("exposes the originating invocation across rejection and distinguishes repeated visits", async () => {
		const dir = await tempDir();
		const guard = script(
			node,
			[
				"-e",
				`let s=""; process.stdin.on("data", c => s += c); process.stdin.on("end", () => {
			const e = JSON.parse(s);
			require("node:fs").appendFileSync("identities.jsonl", JSON.stringify({id:process.env.HYPERCHART_INVOCATION_ID, branch:process.env.HYPERCHART_BRANCH_ID, action:JSON.parse(process.env.HYPERCHART_ACTION_UID)})+"\\n");
			process.exit(e.output.accept ? 0 : 1);
		});`,
			],
			{ env: { HYPERCHART_INVOCATION_ID: "spoof", HYPERCHART_BRANCH_ID: "spoof", HYPERCHART_ACTION_UID: "spoof" } },
		);
		const executor = new FakeAgentExecutor({
			work: [
				{ type: "AGAIN", output: { accept: false } },
				{ type: "AGAIN", output: { accept: true } },
				{ type: "DONE", output: { accept: true } },
			],
		});
		const ast = parsed(
			chart({
				kind: "chart",
				id: "identity",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { validation: { guard } }),
						transitions: { AGAIN: "work", DONE: "done" },
					},
					done: final(),
				},
			}),
		).ast;
		expect((await run(ast, dir, undefined, executor)).projection.activeLeaves).toEqual(["done"]);
		const seen = (await readFile(join(dir, "identities.jsonl"), "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(seen).toHaveLength(3);
		expect(seen[0]).toEqual(seen[1]);
		expect(seen[0]).toEqual({
			id: executor.starts[0]?.sessionId,
			branch: "main",
			action: executor.starts[0]?.actionUid,
		});
		expect(seen[2].id).toBe(executor.starts[2]?.sessionId);
		expect(seen[2].id).not.toBe(seen[0].id);
	});

	it("renders args, results, input, and visit through the same template path as script actions", async () => {
		const dir = await tempDir();
		const prepare = script(node, ["-e", 'console.log(JSON.stringify({type:"DONE",output:{value:"from-result"}}))']);
		const guard = envGuard({
			ARG: t`${arg("topic")}`,
			RESULT: t`${result("prepare", "value")}`,
			INPUT: t`${input("review")}`,
			VISIT: t`${visit()}`,
		});
		const resultChart = parsed(
			chart({
				kind: "chart",
				id: "guard-template-env",
				initial: "prepare",
				states: {
					prepare: {
						kind: "state",
						action: prepare,
						transitions: { DONE: { target: "work", input: { review: event("value") } } },
					},
					work: {
						kind: "state",
						input: { review: z.string() },
						action: agent("worker", { validation: { guard } }),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);
		const state = await run(
			resultChart.ast,
			dir,
			{ topic: "from-arg" },
			new FakeAgentExecutor({ work: [{ type: "DONE" }] }),
		);
		expect(state.projection.activeLeaves).toEqual(["done"]);
		const seen = JSON.parse(await readFile(join(dir, "seen-env.json"), "utf8")) as {
			env: Record<string, string>;
			event: Record<string, unknown>;
		};
		expect(seen.env).toMatchObject({ ARG: "from-arg", RESULT: "from-result", INPUT: "from-result", VISIT: "1" });
		expect(seen.event).toEqual({ type: "DONE" });
	});

	function writingAgent(workDir: string, files: Record<string, string>, event: ChartEvent = { type: "DONE" }) {
		return {
			start(_effect: unknown, emit: (outcome: { kind: "completed"; event: ChartEvent }) => void) {
				void Promise.all(
					Object.entries(files).map(([name, content]) => writeFile(join(workDir, name), content, "utf8")),
				).then(() => emit({ kind: "completed", event }));
			},
			async cancel() {},
			async dispose() {},
		};
	}

	it("resolves an unnamed self artifactOf against action artifacts only", async () => {
		const dir = await tempDir();
		const action = agent("worker", {
			artifacts: { action: artifact("action.json") },
			validation: {
				guard: script(
					node,
					[
						"-e",
						'require("node:fs").writeFileSync("guard.json", "guard"); process.exit(require("node:fs").readFileSync(process.env.SELF,"utf8") === "action" ? 0 : 1)',
					],
					{
						env: { SELF: { kind: "artifactOf", state: "work" } },
						artifacts: { diagnostic: artifact("guard.json") },
					},
				),
			},
		});
		const result = parsed(
			chart({
				kind: "chart",
				id: "guard-self-unnamed",
				initial: "work",
				states: {
					work: { kind: "state", action, transitions: { DONE: "done" } },
					done: final(),
					failed: failed(),
				},
			}),
		);
		expect(
			(await run(result.ast, dir, undefined, writingAgent(dir, { "action.json": "action" }) as never)).projection
				.activeLeaves,
		).toEqual(["done"]);
	});

	it("reads the validating action's own artifact with exact shape and selector", async () => {
		const dir = await tempDir();
		const action = agent("worker", {
			artifacts: { report: artifact("report.json", z.object({ ok: z.boolean() })) },
			validation: {
				guard: script(node, ["-e", 'process.exit(process.env.SELF === "true" ? 0 : 1)'], {
					env: { SELF: { kind: "artifactOf", state: "work", artifact: "report", select: "ok" } },
				}),
			},
		});
		const resultChart = parsed(
			chart({
				kind: "chart",
				id: "guard-self-artifact",
				initial: "work",
				states: { work: { kind: "state", action, transitions: { DONE: "done" } }, done: final(), failed: failed() },
			}),
		);
		const state = await run(
			resultChart.ast,
			dir,
			undefined,
			writingAgent(dir, { "report.json": JSON.stringify({ ok: true }) }) as never,
		);
		expect(state.projection.activeLeaves).toEqual(["done"]);
	});

	it.each(["missing", "invalid"] as const)("rejects %s selected artifacts before invoking a guard", async (kind) => {
		const dir = await tempDir();
		const guard = script(node, ["-e", 'require("node:fs").writeFileSync("called","yes"); process.exit(0)'], {
			env: { CHECK: { kind: "artifactOf", state: "work", artifact: "report", select: "ok" } },
		});
		const action = agent("worker", {
			artifacts: { report: artifact("report.json", z.object({ ok: z.boolean() })) },
			validation: { guard, onFail: "fail" },
		});
		const resultChart = parsed(
			chart({
				kind: "chart",
				id: `guard-${kind}-artifact`,
				initial: "work",
				states: { work: { kind: "state", action, transitions: { DONE: "done" } }, done: final(), failed: failed() },
			}),
		);
		const executor =
			kind === "invalid"
				? (writingAgent(dir, { "report.json": "not-json" }) as never)
				: new FakeAgentExecutor({ work: [{ type: "DONE" }] });
		const state = await run(resultChart.ast, dir, undefined, executor);
		expect(state.projection.activeLeaves).toEqual(["work"]);
		expect(state.projection.failure).toMatchObject({ origin: "work" });
		expect(await readFile(join(dir, "called"), "utf8").catch(() => undefined)).toBeUndefined();
	});

	it("supports guard artifacts and reply without turning the guard reply into an action result", async () => {
		const dir = await tempDir();
		const shape = z.object({ approved: z.boolean() });
		const config = chart({
			kind: "chart",
			id: "guard-output",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: agent("worker", {
						validation: {
							guard: script(
								node,
								[
									"-e",
									'require("node:fs").writeFileSync("diagnostic.json", JSON.stringify({approved:true})); console.log(JSON.stringify({type:"CHECKED",output:{approved:true}}))',
								],
								{ artifacts: { diagnostic: artifact("diagnostic.json", shape) }, reply: shape },
							),
						},
					}),
					transitions: { DONE: "consume" },
				},
				consume: {
					kind: "state",
					action: script(
						node,
						[
							"-e",
							'const fs=require("node:fs"); const v=JSON.parse(fs.readFileSync(process.env.DIAG,"utf8")); console.log(JSON.stringify({type:v.approved?"DONE":"FAILED"}))',
						],
						{ env: { DIAG: { kind: "artifactOf", state: "work", artifact: "diagnostic" } } },
					),
					transitions: { DONE: "done" },
				},
				done: final(),
				failed: failed(),
			},
		});
		const result = parsed(config);
		const state = await run(
			result.ast,
			dir,
			undefined,
			new FakeAgentExecutor({ work: [{ type: "DONE", output: { value: 1 } }] }),
			result.schemaRegistry,
		);
		expect(state.projection.activeLeaves).toEqual(["done"]);
		expect(state.projection.results.work).toEqual({ value: 1 });
	});

	it("preserves guard env/artifacts/reply in source and inspect representations", () => {
		const result = parsed(
			chart({
				kind: "chart",
				id: "guard-inspect",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							validation: {
								guard: script(node, [], {
									env: { CHECK: "yes" },
									artifacts: { report: artifact("report.json") },
									reply: z.object({ ok: z.boolean() }),
								}),
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		const inspected = inspectChartAst(result.ast).states.find((state) => state.id === "work");
		expect(inspected?.validation?.guard).toMatchObject({
			kind: "script",
			env: [{ name: "CHECK" }],
			artifacts: [{ name: "report" }],
			reply: { type: "object" },
		});
		expect(hyperchartSource(result.ast)).toContain("artifacts");
	});

	it("rejects duplicate action and guard artifact names during normalization", () => {
		const result = normalizeChartConfig(
			chart({
				kind: "chart",
				id: "guard-duplicate",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							artifacts: { report: artifact("action.json") },
							validation: { guard: script(node, [], { artifacts: { report: artifact("guard.json") } }) },
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		);
		expect(result.ok).toBe(false);
		if (!result.ok) {
			expect(result.diagnostics).toEqual(
				expect.arrayContaining([expect.objectContaining({ code: "DUPLICATE_GUARD_ARTIFACT" })]),
			);
		}
	});

	it("fails closed when a guard-produced artifact is missing", async () => {
		const dir = await tempDir();
		const result = parsed(
			chart({
				kind: "chart",
				id: "guard-missing-output",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							validation: {
								guard: script(node, ["-e", "process.exit(0)"], { artifacts: { report: artifact("missing.json") } }),
								onFail: "fail",
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);
		const state = await run(result.ast, dir, undefined, new FakeAgentExecutor({ work: [{ type: "DONE" }] }));
		expect(state.projection.activeLeaves).toEqual(["work"]);
		expect(state.projection.failure).toMatchObject({ origin: "work" });
	});

	it("validates an exact runtime-contract guard reply", async () => {
		const dir = await tempDir();
		const reply = contract(
			"guard-reply",
			"1",
			z.object({ approved: z.boolean() }).superRefine(async (value, ctx) => {
				await Promise.resolve();
				if (!value.approved) {
					ctx.addIssue({ code: "custom", message: "not approved" });
				}
			}),
		);
		const result = parsed(
			chart({
				kind: "chart",
				id: "guard-contract-reply",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", {
							validation: {
								guard: script(node, ["-e", 'console.log(JSON.stringify({type:"CHECKED",output:{approved:true}}))'], {
									reply,
								}),
							},
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);
		expect(
			(
				await run(
					result.ast,
					dir,
					undefined,
					new FakeAgentExecutor({ work: [{ type: "DONE" }] }),
					result.schemaRegistry,
				)
			).projection.activeLeaves,
		).toEqual(["done"]);
	});

	it("keeps ordinary one-argument tsImport guards and plain ChartEvent stdin", async () => {
		const dir = await tempDir();
		await writeFile(
			join(dir, "guard.mjs"),
			"export function check(event){ return event.type === 'DONE' && !('artifacts' in event); }\n",
			"utf8",
		);
		const resultChart = parsed(
			chart({
				kind: "chart",
				id: "guard-compat",
				initial: "work",
				states: {
					work: {
						kind: "state",
						action: agent("worker", { validation: { guard: tsImport("./guard.mjs", "check") } }),
						transitions: { DONE: "done" },
					},
					done: final(),
					failed: failed(),
				},
			}),
		);
		expect(
			(await run(resultChart.ast, dir, undefined, new FakeAgentExecutor({ work: [{ type: "DONE" }] }))).projection
				.activeLeaves,
		).toEqual(["done"]);
	});

	it("rejects web URLs while letting declared artifact schemas govern data", async () => {
		const dir = await tempDir();
		await writeFile(join(dir, "schema.json"), JSON.stringify({ type: "object", properties: {}, required: [] }), "utf8");
		const schemaCheck = await checkArtifactFile(
			{
				path: "schema.json",
				shape: schema(
					z.object({ type: z.string(), properties: z.record(z.string(), z.unknown()), required: z.array(z.string()) }),
				),
			},
			dir,
		);
		expect(schemaCheck.ok).toBe(true);
		await writeFile(join(dir, "domain-type.json"), JSON.stringify({ type: "string" }), "utf8");
		expect(
			(await checkArtifactFile({ path: "domain-type.json", shape: schema(z.object({ type: z.string() })) }, dir)).ok,
		).toBe(true);
		await writeFile(join(dir, "domain.json"), JSON.stringify({ type: "house", properties: { rooms: 3 } }), "utf8");
		const domainShape = schema(z.object({ type: z.string(), properties: z.object({ rooms: z.number() }) }));
		expect((await checkArtifactFile({ path: "domain.json", shape: domainShape }, dir)).ok).toBe(true);
		expect(await resolveArtifactValue({ path: join(dir, "domain.json"), shape: domainShape })).toEqual({
			type: "house",
			properties: { rooms: 3 },
		});
		const schemaWithoutRootType = { properties: { name: { type: "string" } }, required: ["name"] };
		await writeFile(join(dir, "schema-without-root-type.json"), JSON.stringify(schemaWithoutRootType), "utf8");
		expect(
			(
				await checkArtifactFile(
					{ path: "schema-without-root-type.json", shape: schema(z.record(z.string(), z.unknown())) },
					dir,
				)
			).ok,
		).toBe(true);
		// The declared artifact schema is authoritative: schema-shaped data passes when it matches,
		// and a mismatch still fails through normal schema validation rather than a heuristic.
		const mismatch = await checkArtifactFile(
			{ path: "domain-type.json", shape: schema(z.object({ type: z.literal("house") })) },
			dir,
		);
		expect(mismatch.ok).toBe(false);
		expect(() => renderedArtifactPath({ path: "https://example.com/data.json" }, dir)).toThrow(
			"web URLs are not local artifacts",
		);
	});
});

describe("joinArtifactOf validation env", () => {
	it("renders joined producer paths as a JSON array", async () => {
		const dir = await tempDir();
		const chartConfig = chart({
			kind: "chart",
			id: "guard-join-env",
			initial: "items",
			states: {
				items: {
					kind: "map",
					over: arg("items"),
					initial: "produce",
					onDone: "check",
					states: {
						produce: {
							kind: "state",
							action: script(
								node,
								[
									"-e",
									'require("node:fs").mkdirSync("out",{recursive:true}); require("node:fs").writeFileSync("out/report.txt","x"); console.log(JSON.stringify({type:"DONE"}))',
								],
								{ artifacts: { report: artifact("out/report.txt") } },
							),
							transitions: { DONE: "finish" },
						},
						finish: final(),
					},
				},

				check: {
					kind: "state",
					action: agent("checker", {
						validation: {
							guard: script(
								node,
								[
									"-e",
									'process.exit(JSON.parse(process.env.ALL).length === 2 && (process.env.KEY === "a" || process.env.KEY === "b") && process.env.ITEM === "{}" ? 0 : 1)',
								],
								{ env: { ALL: joinArtifactOf("items.produce"), KEY: "a", ITEM: "{}" } },
							),
						},
					}),
					transitions: { DONE: "end" },
				},
				end: final(),
			},
		});
		const normalized = parsed(chartConfig);
		const state = await run(
			normalized.ast,
			dir,
			{ items: { a: {}, b: {} } },
			new FakeAgentExecutor({ check: [{ type: "DONE" }] }),
		);
		expect(state.projection.activeLeaves).toEqual(["end"]);
	});
});
