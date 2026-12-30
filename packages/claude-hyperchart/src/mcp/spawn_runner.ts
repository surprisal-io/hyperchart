import { openRunLogStore, recoverStaleRunStatus } from "@surprisal/hyperchart/runtime";
import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { spawn } from "node:child_process";
import type { HyperchartRunnerConfig } from "@surprisal/hyperchart/runner";
import { isRunLive, isTerminalRunState, type HyperchartRunStatus } from "@surprisal/hyperchart/sessions";

function runnerEntry(): string {
	const moduleDir = dirname(fileURLToPath(import.meta.url));
	const candidates = [
		// Source module (jiti/tests): src/mcp -> src/claude. Built module: dist/mcp -> src/claude (the
		// .mjs shim ships in the tarball's src tree and loads TypeScript through jiti).
		resolve(moduleDir, "../claude/hyperchart_runner.mjs"),
		resolve(moduleDir, "../../src/claude/hyperchart_runner.mjs"),
	];
	const found = candidates.find((candidate) => existsSync(candidate));
	if (found === undefined) {
		throw new Error(`Claude hyperchart runner shim not found near ${moduleDir}`);
	}
	return found;
}

/** Spawns the detached runner process, delivers config on stdin, and returns its pid. */
export async function spawnDetachedRunner(config: HyperchartRunnerConfig): Promise<number> {
	const { hostServices: _hostServices, startInitialBranches: _startInitialBranches, ...serializable } = config;
	const child = spawn(process.execPath, [runnerEntry()], {
		cwd: config.workDir,
		detached: true,
		stdio: ["pipe", "ignore", "ignore"],
		env: process.env,
	});
	if (child.pid === undefined) {
		throw new Error("hyperchart runner did not produce a pid");
	}
	const stdin = child.stdin;
	if (stdin === null) {
		throw new Error("hyperchart runner stdin pipe is unavailable");
	}
	await new Promise<void>((resolveWrite, rejectWrite) => {
		stdin.once("error", (error) => rejectWrite(new Error(`Failed to send runner config on stdin: ${error.message}`)));
		stdin.end(`${JSON.stringify(serializable)}\n`, "utf8", () => resolveWrite());
	});
	child.unref();
	return child.pid;
}

/** Resolves when the run reaches terminal status, recovering a dead runner in run status. */
export async function watchRun(runId: string): Promise<HyperchartRunStatus> {
	const store = await openRunLogStore(runId, { access: "read" });
	try {
		for (;;) {
			// Armed before reading so a terminal write landing mid-read wakes this at once;
			// the one-second fallback covers lost notifications.
			const wait = store.watchRunChange(["status"], { timeoutMs: 1_000 });
			const status = await store.readRunStatus();
			if (status !== undefined) {
				if (isTerminalRunState(status.state)) {
					wait.cancel();
					return status;
				}
				if (!isRunLive(status) && Date.now() - status.updatedAt > 20_000) {
					const recovered = await recoverStaleRunStatus(runId);
					if (recovered !== undefined && isTerminalRunState(recovered.state)) {
						wait.cancel();
						return recovered;
					}
				}
			}
			await wait.changed;
		}
	} finally {
		await store.close();
	}
}
