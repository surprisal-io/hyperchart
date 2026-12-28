import {
	createHyperchartRunnerController,
	readRunnerConfig,
	readRunnerConfigFromStdin,
} from "@surprisal/hyperchart/runner";
import { ClaudeAgentExecutor } from "./claude_agent_executor.js";
import { resolveClaudeSubagentDefinitionDirs } from "./agent_definitions.js";

export type { HyperchartRunnerConfig } from "@surprisal/hyperchart/runner";

export async function main(argv = process.argv.slice(2)): Promise<void> {
	const configPath = argv[0];
	const config = configPath !== undefined ? readRunnerConfig(configPath) : await readRunnerConfigFromStdin();
	const controller = await createHyperchartRunnerController(
		config,
		({ config: runnerConfig, schemaRegistry, sessionsDir, sessionProgress }) => {
			return new ClaudeAgentExecutor({
				workDir: runnerConfig.workDir,
				projectDir: runnerConfig.projectDir,
				sessionsDir,
				sessionProgress,
				branchId: runnerConfig.branchId,
				definitionDirs: resolveClaudeSubagentDefinitionDirs(runnerConfig.projectDir, runnerConfig.chartPath),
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

if (process.argv[1]?.endsWith("hyperchart_runner.ts")) {
	void main().catch((error) => {
		console.error(error);
		process.exit(1);
	});
}
