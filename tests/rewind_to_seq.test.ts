import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { planHyperchartRunRewindToSeq, rewindHyperchartRunToSeq } from "../packages/hyperchart/src/runner/rewind.js";
import { openRunLogStore } from "../packages/hyperchart/src/runtime/generic/log_store_factory.js";
import { saveRunMeta } from "../packages/hyperchart/src/runtime/generic/run_dir.js";
import { withRunStorage } from "../packages/hyperchart/src/runtime/index.js";

const tempDirs: string[] = [];

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir !== undefined) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("planHyperchartRunRewindToSeq / rewindHyperchartRunToSeq", () => {
	it("rewinds existing branches to their head at targetSeqId and empties branches created after it", async () => {
		const rootDir = mkdtempSync(join(tmpdir(), "hyperchart-rewind-seq-"));
		tempDirs.push(rootDir);
		const storage = { kind: "jsonl" as const, rootDir };
		const runId = "rewind-seq-test";
		const cwd = rootDir;

		await withRunStorage(storage, async () => {
			await saveRunMeta(runId, {
				chartPath: join(rootDir, "chart.ts"),
				workDir: cwd,
				chartId: "test-chart",
				createdAt: new Date().toISOString(),
			});

			let targetSeqId = 0;
			const store = await openRunLogStore(runId, { access: "writer" });
			try {
				await store.initializeRootBranch();
				const [r1] = await store.appendDrafts([{ type: "args", state: "root", args: { x: 1 } }]);
				if (r1 === undefined) {
					throw new Error("Expected initial record");
				}
				targetSeqId = r1.seqId;

				// Advance main after targetSeqId
				await store.appendDrafts([
					{
						type: "failure_intent",
						state: "root",
						error: "503 Service Unavailable",
					},
				]);

				// Wait 5ms so createdAt > targetRecord.timestamp, then create a cascade-spawned branch
				await new Promise((r) => setTimeout(r, 5));
				await store.createBranch("ghost", targetSeqId);
				await store.forBranch("ghost").appendDrafts([
					{
						type: "failure_intent",
						state: "child",
						error: "503 Service Unavailable",
					},
				]);
			} finally {
				await store.close();
			}

			const plan = await planHyperchartRunRewindToSeq({
				runId,
				targetSeqId,
				cwd,
			});
			expect(plan.failedBranches).toBe(2);
			expect(plan.createdBranches).toBe(1);
			expect(plan.moves).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						branchId: "main",
						targetHeadSeqId: targetSeqId,
						createdAfterTarget: false,
						failedAfterTarget: true,
					}),
					expect.objectContaining({
						branchId: "ghost",
						targetHeadSeqId: null,
						createdAfterTarget: true,
						failedAfterTarget: true,
					}),
				]),
			);

			await rewindHyperchartRunToSeq({ runId, targetSeqId, cwd });

			const verify = await openRunLogStore(runId, { access: "read" });
			try {
				expect((await verify.getBranch("main")).headSeqId).toBe(targetSeqId);
				expect((await verify.getBranch("ghost")).headSeqId).toBeNull();
			} finally {
				await verify.close();
			}
		});
	});
});
