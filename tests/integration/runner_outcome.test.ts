import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChartEvent } from "../../packages/hyperchart/src/core/types.js";
import {
	createHyperchartRunnerController,
	runHyperchartRunner,
	type HyperchartRunnerConfig,
	type SteerableAgentExecutor,
} from "../../packages/hyperchart/src/runner/runner_main.js";
import { initializeRun } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { readRunStatus } from "../../packages/hyperchart/src/runtime/generic/run_status.js";
import { type RunStorage, withRunStorage } from "../../packages/hyperchart/src/runtime/generic/run_paths.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
	process.exitCode = 0;
});
beforeEach(() => {
	process.exitCode = 0;
});

function fixture() {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-runner-outcome-"));
	roots.push(root);
	const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" };
	const chartPath = join(root, "chart.ts");
	writeFileSync(
		chartPath,
		`import { chart, agent, final } from "@surprisal/hyperchart";
 export default chart({ kind:"chart", id:"outcome", initial:"work", states:{
 work:{kind:"state", action:agent("worker"),transitions:{DONE:"done"}}, done:final() }});`,
	);
	return { root, storage, chartPath, runId: "outcome:run" };
}

/** Starts a controller of the fixture run whose agent answers with `answer`; counts agent starts. */
async function run(f: ReturnType<typeof fixture>, answer: () => ChartEvent | Error) {
	let starts = 0;
	const controller = await createHyperchartRunnerController(configOf(f), () => ({
		start(_effect, emit) {
			starts++;
			const event = answer();
			emit(
				event instanceof Error
					? { kind: "failed", failure: { kind: "runtime", retryable: false, message: event.message } }
					: { kind: "completed", event },
			);
		},
		async cancel() {},
		async dispose() {},
		async steer() {
			return undefined;
		},
	}));
	const outcome = await controller.start();
	return { outcome, starts };
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const signalListeners = () => ({ SIGTERM: process.listeners("SIGTERM"), SIGINT: process.listeners("SIGINT") });

function configOf(f: ReturnType<typeof fixture>): HyperchartRunnerConfig {
	return {
		runId: f.runId,
		storage: f.storage,
		chartId: "outcome",
		chartPath: f.chartPath,
		workDir: f.root,
		branchId: "main",
	};
}

/** An agent that starts and never answers. */
function hangingAgent() {
	const { promise: started, resolve } = deferred();
	let disposed = false;
	const executor: SteerableAgentExecutor = {
		start: () => resolve(),
		async cancel() {},
		async dispose() {
			disposed = true;
		},
		async steer() {
			return undefined;
		},
	};
	return { executor, started, disposed: () => disposed };
}

describe("runner controller outcome", () => {
	it("resolves start with the terminal state and the accepted results of each branch", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const { outcome, starts } = await run(f, () => ({ type: "DONE", output: { answer: 42 } }));
		expect(starts).toBe(1);
		expect(outcome).toEqual({
			state: "complete",
			branches: [{ branchId: "main", outcome: "complete", results: { work: { answer: 42 } } }],
		});
	});

	it("answers a finished run again from its journal without starting agents", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		await run(f, () => ({ type: "DONE", output: { answer: 42 } }));
		const again = await run(f, () => new Error("not expected to run"));
		expect(again.starts).toBe(0);
		expect(again.outcome).toEqual({
			state: "complete",
			branches: [{ branchId: "main", outcome: "complete", results: { work: { answer: 42 } } }],
		});
	});

	it("resolves a failed run as failed, again without starting agents", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const failed = await run(f, () => new Error("provider unavailable"));
		expect(failed.outcome.state).toBe("failed");
		expect(failed.outcome.error).toContain("provider unavailable");
		const again = await run(f, () => ({ type: "DONE", output: {} }));
		expect(again.starts).toBe(0);
		expect(again.outcome.state).toBe("failed");
	});

	it("leaves signals and the exit code to its host", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const before = signalListeners();
		let during: ReturnType<typeof signalListeners> | undefined;
		const { outcome } = await run(f, () => {
			during = signalListeners();
			return new Error("provider unavailable");
		});
		expect(outcome.state).toBe("failed");
		expect(during).toEqual(before);
		expect(process.exitCode).toBe(0);

		// Nor for a chart that never starts.
		writeFileSync(f.chartPath, "export default 1;");
		await expect(run(f, () => ({ type: "DONE" }))).rejects.toThrow();
		expect(process.exitCode).toBe(0);
	});

	it("stops without exiting the process", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const agent = hangingAgent();
		const controller = await createHyperchartRunnerController(configOf(f), () => agent.executor);
		const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
		try {
			const outcome = controller.start();
			await agent.started;
			await controller.stop();
			expect((await outcome).state).toBe("stopped");
			expect(agent.disposed()).toBe(true);
			expect(exit).not.toHaveBeenCalled();
		} finally {
			exit.mockRestore();
		}
	});
});

describe("runner in a process of its own", () => {
	it.each([
		["SIGTERM", 143],
		["SIGINT", 130],
	] as const)("stops the run on %s and exits with %i", async (signal, code) => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const agent = hangingAgent();
		const before = signalListeners();
		const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
		try {
			const running = runHyperchartRunner(configOf(f), () => agent.executor);
			await agent.started;
			const added = process.listeners(signal).filter((listener) => !before[signal].includes(listener));
			expect(added).toHaveLength(1);
			added[0]?.(signal);
			// A second signal is no longer caught: it ends the process.
			expect(signalListeners()).toEqual(before);
			await running;
			expect(agent.disposed()).toBe(true);
			expect(exit.mock.calls).toEqual([[code]]);
			expect(await withRunStorage(f.storage, () => readRunStatus(f.runId))).toMatchObject({
				state: "stopped",
				exitCode: code,
			});
		} finally {
			exit.mockRestore();
		}
	});

	it("sets the exit code of a failed run and of a chart that never starts", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const before = signalListeners();
		await runHyperchartRunner(configOf(f), () => ({
			...hangingAgent().executor,
			start: (_effect, emit) =>
				emit({ kind: "failed", failure: { kind: "runtime", retryable: false, message: "provider unavailable" } }),
		}));
		expect(process.exitCode).toBe(1);
		expect(signalListeners()).toEqual(before);

		process.exitCode = 0;
		writeFileSync(f.chartPath, "export default 1;");
		await runHyperchartRunner(configOf(f), () => hangingAgent().executor);
		expect(process.exitCode).toBe(1);
		expect(signalListeners()).toEqual(before);
	});
});
