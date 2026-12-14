import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentEffect, AgentOutcome } from "../packages/hyperchart/src/core/machine.js";
import type { ActionUID } from "../packages/hyperchart/src/core/types.js";
import type { BranchFailure, BranchFailureKind, DurableLogRecord } from "../packages/hyperchart/src/index.js";
import {
	createHyperchartRunnerController,
	type BranchFailure as RunnerBranchFailure,
	type BranchFailureKind as RunnerBranchFailureKind,
	type HyperchartRunnerConfig,
	type SteerableAgentExecutor,
} from "../packages/hyperchart/src/runner/index.js";
import { resolveRunPaths, type RunStorage } from "../packages/hyperchart/src/runtime/generic/run_paths.js";

const roots: string[] = [];
const originalExitCode = process.exitCode;

afterEach(() => {
	process.exitCode = originalExitCode;
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function createTempDir(prefix = "hyperchart-branch-failure-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	roots.push(dir);
	return dir;
}

class ControlledExecutor implements SteerableAgentExecutor {
	started?: (effect: AgentEffect) => void;
	private emit?: (outcome: AgentOutcome) => void;
	constructor(
		private readonly onStart?: (effect: AgentEffect, emit: (outcome: AgentOutcome) => void) => void,
		private readonly disposeError?: Error,
	) {}
	start(effect: AgentEffect, emit: (outcome: AgentOutcome) => void): void {
		this.emit = emit;
		this.started?.(effect);
		this.onStart?.(effect, emit);
	}
	async cancel(_actionUid: ActionUID): Promise<void> {}
	async dispose(): Promise<void> {
		if (this.disposeError !== undefined) {
			throw this.disposeError;
		}
	}
	async steer(): Promise<boolean> {
		return true;
	}
	respond(outcome: AgentOutcome): void {
		this.emit?.(outcome);
	}
}

function readJournalRecords(runDir: string): DurableLogRecord[] {
	return readFileSync(join(runDir, "log.jsonl"), "utf8")
		.trim()
		.split("\n")
		.filter(Boolean)
		.map((line) => JSON.parse(line) as { kind?: string } & DurableLogRecord)
		.filter((entry) => entry.kind !== "branch");
}

function writeFixture(
	chartSource: string,
	extraFiles: Record<string, string> = {},
	opts: { runId?: string; chartId?: string } = {},
): {
	root: string;
	workDir: string;
	runDir: string;
	storage: RunStorage;
	config: HyperchartRunnerConfig;
} {
	const root = createTempDir();
	const workDir = join(root, "work");
	const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" };
	const runId = opts.runId ?? "run-1";
	const chartId = opts.chartId ?? "demo";
	const runDir = resolveRunPaths(runId, storage).runDir;
	mkdirSync(workDir, { recursive: true });
	mkdirSync(runDir, { recursive: true });
	const chartPath = join(workDir, "chart.mjs");
	writeFileSync(chartPath, chartSource, "utf8");
	for (const [name, content] of Object.entries(extraFiles)) {
		writeFileSync(join(workDir, name), content, "utf8");
	}
	return {
		root,
		workDir,
		runDir,
		storage,
		config: {
			runId,
			branchId: "main",
			storage,
			chartPath,
			chartId,
			workDir,
		},
	};
}

describe("structured BranchFailure propagation", () => {
	it("re-exports BranchFailure and BranchFailureKind from core and runner entrypoints", () => {
		const coreKind: BranchFailureKind = "runtime";
		const runnerKind: RunnerBranchFailureKind = coreKind;
		const coreFailure: BranchFailure = { kind: runnerKind, origin: "work", code: "ECONNREFUSED", message: "refused" };
		const runnerFailure: RunnerBranchFailure = coreFailure;
		expect(runnerFailure).toEqual({
			kind: "runtime",
			origin: "work",
			code: "ECONNREFUSED",
			message: "refused",
		});
	});

	it("persists failureKind and error.code from a throwing tsAction and surfaces them on RunnerBranchOutcome.failure", async () => {
		const fixture = writeFixture(
			`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: { kind: "tsImport", module: "./action.mjs", export: "run" },
			transitions: { DONE: "done" },
		},
		done: { kind: "final" },
	},
};
`,
			{
				"action.mjs": `export async function run() {
	const error = new Error("experiment rejected by policy");
	error.code = "EXPERIMENT_REJECTED";
	throw error;
}
`,
			},
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches).toHaveLength(1);
		expect(outcome.branches[0]).toMatchObject({
			branchId: "main",
			outcome: "failed",
			error: "experiment rejected by policy",
			failure: {
				kind: "runtime",
				origin: "work",
				code: "EXPERIMENT_REJECTED",
				message: "experiment rejected by policy",
			},
		});

		const failureIntent = readJournalRecords(fixture.runDir).find((record) => record.type === "failure_intent");
		expect(failureIntent).toMatchObject({
			type: "failure_intent",
			origin: "work",
			error: "experiment rejected by policy",
			failureKind: "runtime",
			code: "EXPERIMENT_REJECTED",
		});
	});

	it("extracts nested error.cause.code from a throwing tsAction", async () => {
		const fixture = writeFixture(
			`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: { kind: "tsImport", module: "./action.mjs", export: "run" },
			transitions: { DONE: "done" },
		},
		done: { kind: "final" },
	},
};
`,
			{
				"action.mjs": `export async function run() {
	const pgError = Object.assign(new Error("terminating connection"), { code: "57P01" });
	throw new Error("query failed", { cause: pgError });
}
`,
			},
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.branches[0]?.failure).toEqual({
			kind: "runtime",
			origin: "work",
			code: "57P01",
			message: "query failed",
		});
		const failureIntent = readJournalRecords(fixture.runDir).find((record) => record.type === "failure_intent");
		expect(failureIntent).toMatchObject({
			type: "failure_intent",
			origin: "work",
			failureKind: "runtime",
			code: "57P01",
		});
	});

	it("classifies tsAction reply schema mismatch as validation on failure_intent and RunnerBranchOutcome", async () => {
		const zodSpecifier = pathToFileURL(createRequire(import.meta.url).resolve("zod")).href;
		const fixture = writeFixture(
			`import { z } from ${JSON.stringify(zodSpecifier)};
export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: {
				kind: "tsImport",
				module: "./action.mjs",
				export: "run",
				reply: z.object({ score: z.number() }),
			},
			transitions: { DONE: "done" },
		},
		done: { kind: "final" },
	},
};
`,
			{
				"action.mjs": `export function run() {
	return { type: "DONE", output: { score: "not-a-number" } };
}
`,
			},
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toMatchObject({
			kind: "validation",
			origin: "work",
		});
		expect(outcome.branches[0]?.failure?.message).toContain("reply schema");
		const failureIntent = readJournalRecords(fixture.runDir).find((record) => record.type === "failure_intent");
		expect(failureIntent).toMatchObject({
			type: "failure_intent",
			origin: "work",
			failureKind: "validation",
		});
	});

	it("classifies exhausted agent validation guard rejection as validation on failure_intent and RunnerBranchOutcome", async () => {
		const fixture = writeFixture(
			`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: {
				kind: "agent",
				name: "worker",
				onFail: { nudge: 0, restart: 0 },
				validation: {
					guard: { kind: "tsImport", module: "./guard.mjs", export: "check" },
					onFail: { nudge: 0, restart: 0 },
				},
			},
			transitions: { DONE: "done" },
		},
		done: { kind: "final" },
	},
};
`,
			{
				"guard.mjs": `export function check() {
	return { ok: false, reason: "missing required citation" };
}
`,
			},
		);

		const controller = await createHyperchartRunnerController(
			fixture.config,
			() =>
				new ControlledExecutor((_effect, emit) => {
					emit({ kind: "completed", event: { type: "DONE" } });
				}),
		);
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toEqual({
			kind: "validation",
			origin: "work",
			message: "missing required citation",
		});
		const failureIntent = readJournalRecords(fixture.runDir).find((record) => record.type === "failure_intent");
		expect(failureIntent).toMatchObject({
			type: "failure_intent",
			origin: "work",
			failureKind: "validation",
			error: "missing required citation",
		});
	});

	it("classifies explicit failed() terminal as final_state on RunnerBranchOutcome", async () => {
		const fixture = writeFixture(
			`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: {
			kind: "state",
			action: { kind: "tsImport", module: "./action.mjs", export: "run" },
			transitions: { REJECTED: "rejected" },
		},
		rejected: { kind: "final", outcome: "failed" },
	},
};
`,
			{
				"action.mjs": `export function run() {
	return { type: "REJECTED" };
}
`,
			},
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toEqual({
			kind: "final_state",
			origin: "rejected",
			message: "chart reached failed terminal state 'rejected'",
		});
	});

	it("classifies replay gate failure as replay on RunnerBranchOutcome", async () => {
		const fixture = writeFixture(`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: { kind: "state", action: { kind: "agent", name: "new-worker" }, transitions: { DONE: "done" } },
		done: { kind: "final" },
	},
};
`);
		const uid = { chart: "demo", state: "work", action: "agent" };
		writeFileSync(
			join(fixture.runDir, "log.jsonl"),
			[
				{ kind: "branch", op: "create", seqId: 1, branchId: "main", headSeqId: null, committedAt: 0 },
				{ type: "args", args: {}, parentId: null, seqId: 2, branchId: "main", timestamp: 1 },
				{
					type: "state_action",
					kind: "invoke",
					sessionId: "session-id",
					actionUid: uid,
					definition: { kind: "agent", uid, name: "old-worker", onFail: { nudge: 2, restart: 1 } },
					parentId: 2,
					seqId: 3,
					branchId: "main",
					timestamp: 2,
				},
				{
					type: "state_action",
					kind: "complete",
					actionUid: uid,
					event: { type: "DONE" },
					parentId: 3,
					seqId: 4,
					branchId: "main",
					timestamp: 3,
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
			"utf8",
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toMatchObject({
			kind: "replay",
		});
		expect(outcome.branches[0]?.failure?.message).toContain("stale provenance");
	});

	it("classifies controller.stop() signal shutdown as shutdown on RunnerBranchOutcome", async () => {
		const fixture = writeFixture(`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: { kind: "state", action: { kind: "agent", name: "worker" }, transitions: { DONE: "done" } },
		done: { kind: "final" },
	},
};
`);
		let startedResolve!: () => void;
		const started = new Promise<void>((resolve) => {
			startedResolve = resolve;
		});
		const executor = new ControlledExecutor(() => startedResolve());
		const controller = await createHyperchartRunnerController(fixture.config, () => executor);
		const runPromise = controller.start();
		await started;
		await controller.stop();
		const outcome = await runPromise;

		expect(outcome.state).toBe("stopped");
		expect(outcome.branches).toEqual([
			{
				branchId: "main",
				outcome: "failed",
				error: "Runner stopped by SIGTERM",
				failure: {
					kind: "shutdown",
					message: "Runner stopped by SIGTERM",
				},
			},
		]);
	});

	it("extracts code from executor setup/disposal runtime errors", async () => {
		const fixture = writeFixture(`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: { kind: "state", action: { kind: "agent", name: "worker" }, transitions: { DONE: "done" } },
		done: { kind: "final" },
	},
};
`);

		const controller = await createHyperchartRunnerController(fixture.config, () => {
			throw Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });
		});
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toEqual({
			kind: "runtime",
			code: "ECONNREFUSED",
			message: "connect ECONNREFUSED",
		});
	});

	it("extracts code from executor disposal errors on an otherwise complete branch", async () => {
		const fixture = writeFixture(`export default {
	kind: "chart",
	id: "demo",
	initial: "done",
	states: {
		done: { kind: "final" },
	},
};
`);
		const disposeError = Object.assign(new Error("cleanup failed"), { code: "EIO" });
		const controller = await createHyperchartRunnerController(
			fixture.config,
			() => new ControlledExecutor(undefined, disposeError),
		);
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]?.failure).toEqual({
			kind: "runtime",
			code: "EIO",
			message: "Executor disposal failed: ChartRuntime disposal failed: cleanup failed",
		});
	});

	it("replays a historical failure_intent without failureKind or code as runtime cleanly", async () => {
		const fixture = writeFixture(`export default {
	kind: "chart",
	id: "demo",
	initial: "work",
	states: {
		work: { kind: "state", action: { kind: "agent", name: "worker" }, transitions: { DONE: "done" } },
		done: { kind: "final" },
	},
};
`);
		const uid = { chart: "demo", state: "work", action: "agent" };
		writeFileSync(
			join(fixture.runDir, "log.jsonl"),
			[
				{ kind: "branch", op: "create", seqId: 1, branchId: "main", headSeqId: null, committedAt: 0 },
				{ type: "args", args: {}, parentId: null, seqId: 2, branchId: "main", timestamp: 1 },
				{
					type: "state_action",
					kind: "invoke",
					sessionId: "session-id",
					actionUid: uid,
					definition: { kind: "agent", uid, name: "worker", onFail: { nudge: 2, restart: 1 } },
					parentId: 2,
					seqId: 3,
					branchId: "main",
					timestamp: 2,
				},
				{
					type: "failure_intent",
					origin: "work",
					error: "legacy failure",
					parentId: 3,
					seqId: 4,
					branchId: "main",
					timestamp: 3,
				},
			]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
			"utf8",
		);

		const controller = await createHyperchartRunnerController(fixture.config, () => new ControlledExecutor());
		const outcome = await controller.start();

		expect(outcome.state).toBe("failed");
		expect(outcome.branches[0]).toMatchObject({
			branchId: "main",
			outcome: "failed",
			error: "legacy failure",
			failure: {
				kind: "runtime",
				origin: "work",
				message: "legacy failure",
			},
		});
		expect("code" in (outcome.branches[0]?.failure ?? {})).toBe(false);
	});
});
