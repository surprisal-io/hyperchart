import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, expect, it, vi } from "vitest";
import type { AgentEffect, AgentOutcome } from "../../packages/hyperchart/src/core/machine.js";
import {
	PiAgentExecutor,
	type PiSessionOverridesContext,
} from "../../packages/pi-hyperchart/src/runtime/pi/pi_agent_executor.js";

const roots: string[] = [];
afterEach(async () => {
	vi.restoreAllMocks();
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

it("passes resolved declaredArtifacts keyed by artifact name to resolveSessionOverrides", async () => {
	const root = await mkdtemp(join(tmpdir(), "hyperchart-declared-artifacts-"));
	roots.push(root);
	await mkdir(join(root, "sessions"));
	await writeFile(join(root, "worker.md"), "---\ndescription: fixture\n---\nCall finish.\n");
	await writeFile(
		join(root, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					baseUrl: "https://fixture.invalid/v1",
					apiKey: "fixture-key",
					models: [{ id: "model", name: "Model", contextWindow: 32000, maxTokens: 1000 }],
				},
			},
		}),
	);
	const modelRuntime = await ModelRuntime.create({
		authPath: join(root, "auth.json"),
		modelsPath: join(root, "models.json"),
		modelsStorePath: join(root, "models-store.json"),
		allowModelNetwork: false,
	});
	vi.spyOn(globalThis, "fetch").mockImplementation(
		async () => new Response(JSON.stringify({ error: { message: "fixture stop" } }), { status: 400 }),
	);
	const seen: PiSessionOverridesContext[] = [];
	const executor = new PiAgentExecutor({
		workDir: root,
		agentDir: root,
		definitionDirs: [root],
		sessionsDir: join(root, "sessions"),
		branchId: "main",
		modelRuntime,
		extensionPolicy: "isolated",
		resolveSessionOverrides: async (context) => {
			seen.push(context);
			return undefined;
		},
	});
	const actionUid = { chart: "test", state: "measures#0.measure", action: "worker" };
	const effect: AgentEffect = {
		kind: "agent",
		id: "test:measures#0.measure:worker:1:1",
		actionUid,
		action: {
			kind: "agent",
			uid: actionUid,
			name: "worker",
			model: "fixture/model",
			tools: ["read", "finish"],
			onFail: { nudge: 0, restart: 0 },
		},
		artifacts: [
			{ name: "measure", path: "artifacts/candidate-batches/measures-2/measure-0.json" },
			{ path: "artifacts/unnamed.json" },
		],
		events: ["MEASURED"],
		sessionId: "measure-session",
	};
	try {
		await new Promise<AgentOutcome>((resolve) => executor.start(effect, resolve));
	} finally {
		await executor.dispose();
	}
	expect(seen).toHaveLength(1);
	expect(seen[0]?.declaredArtifacts).toEqual({
		measure: "artifacts/candidate-batches/measures-2/measure-0.json",
	});
});
