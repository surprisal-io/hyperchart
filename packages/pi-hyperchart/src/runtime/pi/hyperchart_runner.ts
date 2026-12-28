import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import {
	createHyperchartRunnerController,
	parseRunnerConfig,
	readRunnerConfig,
	readRunnerConfigFromStdin,
	type HyperchartRunnerConfig as GenericRunnerConfig,
} from "@surprisal/hyperchart/runner";
import { resolvePiSubagentDefinitionDirs } from "./agent_definitions.js";
import { PiAgentExecutor } from "./pi_agent_executor.js";

export type PiRunnerModules = {
	codingAgent: string;
	typebox: string;
};

export type HyperchartRunnerConfig = GenericRunnerConfig & {
	agentDir: string;
	/** Exact modules supplied by the active Pi host for the detached runner bootstrap. */
	piModules: PiRunnerModules;
};

export async function main(argv = process.argv.slice(2), preloadedConfig?: unknown): Promise<void> {
	const configPath = argv[0];
	const source = preloadedConfig !== undefined ? "stdin" : (configPath ?? "stdin");
	const config =
		preloadedConfig !== undefined
			? parseRunnerConfig(preloadedConfig, "stdin")
			: configPath !== undefined
				? readRunnerConfig(configPath)
				: await readRunnerConfigFromStdin();
	const agentDir = config.agentDir;
	if (agentDir === undefined) {
		throw new Error(`Invalid hyperchart runner config: ${source} (agentDir is required)`);
	}
	const controller = await createHyperchartRunnerController(
		config,
		async ({ config: runnerConfig, schemaRegistry, sessionsDir, sessionProgress }) => {
			return new PiAgentExecutor({
				workDir: runnerConfig.workDir,
				projectDir: runnerConfig.projectDir,
				agentDir,
				definitionDirs: resolvePiSubagentDefinitionDirs(runnerConfig.projectDir, agentDir, runnerConfig.chartPath),
				// Each concurrent session loads its own ambient extension instances (such as
				// pi-antigravity-bridge / pi-claude-bridge) and registers stateful providers,
				// so each session must receive an isolated ModelRuntime.
				modelRuntime: () => createModelRuntime(agentDir),
				sessionsDir,
				sessionProgress,
				branchId: runnerConfig.branchId,
				...(runnerConfig.defaultModel === undefined ? {} : { defaultModel: runnerConfig.defaultModel }),
				...(runnerConfig.modelRoles === undefined ? {} : { modelRoles: runnerConfig.modelRoles }),
				...(runnerConfig.toolsets === undefined ? {} : { toolsets: runnerConfig.toolsets }),
				schemaRegistry,
			});
		},
	);

	// This process is the run's own: a signal stops the run, and the process ends with it.
	const stop = () => void controller.stop();
	process.once("SIGTERM", stop);
	process.once("SIGINT", stop);
	const { state } = await controller.start();
	process.off("SIGTERM", stop);
	process.off("SIGINT", stop);
	switch (state) {
		case "complete":
			return;
		case "failed":
			process.exitCode = 1;
			return;
		case "stopped":
			process.exit();
	}
}

async function createModelRuntime(agentDir: string): Promise<ModelRuntime> {
	return ModelRuntime.create({
		authPath: join(agentDir, "auth.json"),
		modelsPath: join(agentDir, "models.json"),
	});
}

if (process.argv[1]?.endsWith("hyperchart_runner.ts")) {
	void main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
