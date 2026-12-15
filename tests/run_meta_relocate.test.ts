import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chart, script } from "../packages/hyperchart/src/core/dsl.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/core/normalize.js";
import { rewindHyperchartRun } from "../packages/hyperchart/src/runner/rewind.js";
import { openRunLogStore } from "../packages/hyperchart/src/runtime/generic/log_store_factory.js";
import { createRun, saveRunMeta } from "../packages/hyperchart/src/runtime/generic/run_dir.js";
import { withRunStorage } from "../packages/hyperchart/src/runtime/index.js";

const dirs: string[] = [];
function tempDir(prefix: string): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	dirs.push(dir);
	return dir;
}

afterEach(() => {
	while (dirs.length > 0) {
		rmSync(dirs.pop()!, { recursive: true, force: true });
	}
});

describe("run meta relocation and explicit rewind chart override", () => {
	it("rewinds a run using an explicit AST override even when meta.chartPath is stale", async () => {
		const rootDir = tempDir("hc-relocate-root-");
		const workDir = tempDir("hc-relocate-work-");
		const runId = "relocate-rewind-test";
		const definition = chart({
			kind: "chart",
			id: "relocate-chart",
			initial: "step_one",
			states: {
				step_one: {
					kind: "code",
					action: script("echo", ["1"]),
					on: { NEXT: { target: "step_two" } },
				},
				step_two: {
					kind: "code",
					action: script("echo", ["2"]),
					on: { DONE: { target: "finished" } },
				},
				finished: { kind: "final" },
			},
		});
		const parsed = normalizeChartConfig(definition);
		expect(parsed.ok).toBe(true);
		if (!parsed.ok) {
			throw new Error("failed to normalize test chart");
		}

		await withRunStorage({ kind: "jsonl", rootDir }, async () => {
			await createRun(runId, {
				chartPath: join(workDir, "nonexistent-old-chart.ts"),
				workDir,
				chartId: "relocate-chart",
				createdAt: new Date().toISOString(),
			});
			await saveRunMeta(
				runId,
				{
					chartPath: join(workDir, "still-nonexistent-chart.ts"),
					workDir,
					chartId: "relocate-chart",
					createdAt: new Date().toISOString(),
				},
				{ allowRelocate: true },
			);

			let r1Seq = 0;
			let r2Seq = 0;
			const store = await openRunLogStore(runId, { branchId: "main", access: "writer" });
			try {
				await store.initializeRootBranch();
				const [r1, r2] = await store.appendDrafts([
					{ type: "args", state: "root", args: {} },
					{ type: "failure_intent", state: "step_two", error: "boom" },
				]);
				r1Seq = r1!.seqId;
				r2Seq = r2!.seqId;
			} finally {
				await store.close();
			}

			const result = await rewindHyperchartRun({
				runId,
				branchId: "main",
				seqId: r2Seq,
				mode: "before",
				cwd: workDir,
				ast: parsed.ast,
			});
			expect(result.chartId).toBe("relocate-chart");
			expect(result.headSeqId).toBe(r1Seq);
		});
	});
});
