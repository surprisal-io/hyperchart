import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ChartEvent } from "../../packages/hyperchart/src/core/types.js";
import { createHyperchartRunnerController } from "../../packages/hyperchart/src/runner/runner_main.js";
import { initializeRun } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { type RunStorage, withRunStorage } from "../../packages/hyperchart/src/runtime/generic/run_paths.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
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
async function run(
	f: ReturnType<typeof fixture>,
	answer: () => ChartEvent | Error,
	config: Readonly<{ ownsProcess?: boolean }> = {},
) {
	let starts = 0;
	const controller = await createHyperchartRunnerController(
		{
			runId: f.runId,
			storage: f.storage,
			chartId: "outcome",
			chartPath: f.chartPath,
			workDir: f.root,
			branchId: "main",
			...config,
		},
		() => ({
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
		}),
	);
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

const signalListeners = () => [process.listenerCount("SIGTERM"), process.listenerCount("SIGINT")];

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

	it("handles signals and sets the exit code when it owns its process", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const before = signalListeners();
		let during = before;
		await run(f, () => {
			during = signalListeners();
			return new Error("provider unavailable");
		});
		expect(during).toEqual(before.map((count) => count + 1));
		expect(signalListeners()).toEqual(before);
		expect(process.exitCode).toBe(1);
	});

	it("leaves signals and the exit code of a shared process to its host", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		process.exitCode = 0;
		const before = signalListeners();
		let during: number[] = [];
		const { outcome } = await run(
			f,
			() => {
				during = signalListeners();
				return new Error("provider unavailable");
			},
			{ ownsProcess: false },
		);
		expect(outcome.state).toBe("failed");
		expect(during).toEqual(before);
		expect(process.exitCode).toBe(0);

		// Nor for a chart that never starts.
		writeFileSync(f.chartPath, "export default 1;");
		await expect(run(f, () => ({ type: "DONE" }), { ownsProcess: false })).rejects.toThrow();
		expect(process.exitCode).toBe(0);
	});

	it("stops for its host without exiting the shared process", async () => {
		const f = fixture();
		await withRunStorage(f.storage, () => initializeRun(f.runId));
		const started = deferred();
		let disposed = false;
		const controller = await createHyperchartRunnerController(
			{
				runId: f.runId,
				storage: f.storage,
				chartId: "outcome",
				chartPath: f.chartPath,
				workDir: f.root,
				branchId: "main",
				ownsProcess: false,
			},
			() => ({
				start: () => started.resolve(),
				async cancel() {},
				async dispose() {
					disposed = true;
				},
				async steer() {
					return undefined;
				},
			}),
		);
		const exit = vi.spyOn(process, "exit").mockImplementation(() => undefined as never);
		try {
			const outcome = controller.start();
			await started.promise;
			await controller.stop();
			expect((await outcome).state).toBe("stopped");
			expect(disposed).toBe(true);
			expect(exit).not.toHaveBeenCalled();
		} finally {
			exit.mockRestore();
		}
	});
});
