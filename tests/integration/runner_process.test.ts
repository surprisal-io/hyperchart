import { spawn } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { initializeRun } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { type RunStorage, withRunStorage } from "../../packages/hyperchart/src/runtime/generic/run_paths.js";
import { readRunStatus } from "../../packages/hyperchart/src/runtime/generic/run_status.js";

const at = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const HOSTS = {
	pi: at("packages/pi-hyperchart/src/runtime/pi/hyperchart_runner.mjs"),
	claude: at("packages/claude-hyperchart/src/claude/hyperchart_runner.mjs"),
};

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

/** Starts a host's runner process, as the host does, on a chart whose only action is `node -e <code>`. */
async function startRunner(host: keyof typeof HOSTS, code: string) {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-runner-process-"));
	roots.push(root);
	const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "run-id" };
	const chartPath = join(root, "chart.ts");
	writeFileSync(
		chartPath,
		`import { chart, final, script } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "process", initial: "work", states: {
	work: { kind: "state", action: script("node", ["-e", ${JSON.stringify(code)}]), transitions: { DONE: "done" } },
	done: final(),
} });`,
	);
	await withRunStorage(storage, () => initializeRun("run"));
	const child = spawn(process.execPath, [HOSTS[host]], { cwd: root, stdio: ["pipe", "ignore", "ignore"] });
	const exited = new Promise<number | null>((resolve) => child.once("exit", resolve));
	child.stdin.end(
		JSON.stringify({
			runId: "run",
			storage,
			chartId: "process",
			chartPath,
			workDir: root,
			branchId: "main",
			agentDir: join(root, "agent"),
			piModules: {
				codingAgent: at("node_modules/@earendil-works/pi-coding-agent/dist/index.js"),
				typebox: at("node_modules/typebox/build/index.mjs"),
			},
		}),
	);
	return { child, exited, status: () => withRunStorage(storage, () => readRunStatus("run")) };
}

describe.each(["pi", "claude"] as const)("%s runner process", (host) => {
	it("stops its run on SIGTERM and exits", { timeout: 60_000 }, async () => {
		const runner = await startRunner(host, "setInterval(() => {}, 1000)");
		await expect.poll(async () => (await runner.status())?.state, { timeout: 40_000 }).toBe("running");
		runner.child.kill("SIGTERM");
		expect(await runner.exited).toBe(0);
		const status = await runner.status();
		expect(status?.state).toBe("stopped");
		expect(status?.error).toBeUndefined();
	});

	it("exits with 1 when its run fails", { timeout: 60_000 }, async () => {
		const runner = await startRunner(host, "process.exit(3)");
		expect(await runner.exited).toBe(1);
		expect((await runner.status())?.state).toBe("failed");
	});
});
