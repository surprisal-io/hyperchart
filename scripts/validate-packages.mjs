import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readdirSync,
	rmSync,
	statSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const root = resolve(import.meta.dirname, "..");
const temp = mkdtempSync(join(tmpdir(), "hyperchart-pack-"));

try {
	const packageSpecs = [
		{
			dir: "packages/hyperchart",
			expected: [
				"dist/index.js",
				"dist/index.d.ts",
				"dist/runtime/index.js",
				"dist/runner/index.js",
				"dist/inspect/index.js",
				"dist/sessions/index.js",
				"dist/react/index.js",
				"dist/react/styles.css",
				"dist/inspector-web/client.js",
				"dist/inspector-web/styles.css",
				"dist/projection/index.js",
				"dist/projection/index.d.ts",
				"dist/projection/extract.js",
				"dist/projection/embed.js",
				"dist/projection-renderer/index.html",
				"dist/projection-renderer/renderer.json",
				"LICENSE",
				"README.md",
			],
		},
		{
			dir: "packages/pi-durable-hyperchart",
			expected: ["dist/index.js", "dist/index.d.ts", "LICENSE", "README.md"],
		},
		{
			dir: "packages/claude-hyperchart",
			expected: [
				"dist/index.js",
				"dist/index.d.ts",
				"dist/mcp/server.js",
				"dist/claude/hyperchart_runner.js",
				"src/claude/hyperchart_runner.mjs",
				"bin/hyperchart-mcp.mjs",
				".claude-plugin/plugin.json",
				"hooks/hooks.json",
				"hooks/session_start.mjs",
				"skills/hyperchart/SKILL.md",
				"LICENSE",
				"README.md",
			],
		},
		{
			dir: "packages/pi-hyperchart",
			expected: [
				"dist/command.js",
				"dist/runtime/pi/host_adapter.js",
				"dist/react/index.js",
				"dist/react/styles.css",
				"extensions/hyperchart.ts",
				"skills/hyperchart/SKILL.md",
				"docs/api/dsl.md",
				"docs/api/pi.md",
				"docs/safety.md",
				"examples/quickstart.chart.ts",
				"assets/readme/architecture.svg",
				"LICENSE",
				"README.md",
			],
		},
	];

	const tarballs = [];
	for (const item of packageSpecs) {
		const output = execFileSync("npm", ["pack", "--json", "--pack-destination", temp, `./${item.dir}`], {
			cwd: root,
			encoding: "utf8",
			stdio: ["ignore", "pipe", "inherit"],
		});
		const report = JSON.parse(output)[0];
		const names = new Set(report.files.map((file) => file.path));
		for (const expected of item.expected) {
			if (!names.has(expected)) {
				throw new Error(`${item.dir} tarball missing ${expected}`);
			}
		}
		for (const forbidden of ["tests/", "node_modules/", "storybook-static/", ".pi/", "tla/"]) {
			if ([...names].some((name) => name.startsWith(forbidden))) {
				throw new Error(`${item.dir} tarball unexpectedly contains ${forbidden}`);
			}
		}
		tarballs.push(resolve(temp, report.filename));
		console.log(`${report.name}@${report.version}: ${report.entryCount} files, ${report.size} packed bytes`);
	}

	validateManifests();
	validateCrossPackageImports();
	validateMarkdownLinks();
	validateCleanConsumer(tarballs);
} finally {
	rmSync(temp, { recursive: true, force: true });
}

function validateManifests() {
	const core = JSON.parse(readFileSync(resolve(root, "packages/hyperchart/package.json"), "utf8"));
	const pi = JSON.parse(readFileSync(resolve(root, "packages/pi-hyperchart/package.json"), "utf8"));
	const piDurable = JSON.parse(readFileSync(resolve(root, "packages/pi-durable-hyperchart/package.json"), "utf8"));
	const claude = JSON.parse(readFileSync(resolve(root, "packages/claude-hyperchart/package.json"), "utf8"));
	for (const pkg of [core, pi, piDurable, claude]) {
		if (pkg.private === true) {
			throw new Error("publishable packages must not be private");
		}
		if (pkg.version !== core.version) {
			throw new Error("package versions must stay in lockstep");
		}
	}
	for (const pkg of [pi, piDurable, claude]) {
		if (pkg.dependencies?.[core.name] !== core.version) {
			throw new Error(`${pkg.name} must pin the matching core version`);
		}
	}
	const plugin = JSON.parse(
		readFileSync(resolve(root, "packages/claude-hyperchart/.claude-plugin/plugin.json"), "utf8"),
	);
	if (plugin.version !== claude.version) {
		throw new Error("Claude plugin manifest version must match the package version");
	}
	if (!pi.keywords?.includes("pi-package")) {
		throw new Error("Pi package must include the pi-package keyword");
	}
	if (!Array.isArray(pi.pi?.extensions) || !Array.isArray(pi.pi?.skills)) {
		throw new Error("Pi package must declare pi.extensions and pi.skills");
	}
	if (pi["pi-package"] !== undefined) {
		throw new Error("pi-package is a keyword, not a manifest object");
	}
}

function validateCrossPackageImports() {
	for (const dir of ["packages/pi-hyperchart", "packages/pi-durable-hyperchart", "packages/claude-hyperchart"]) {
		const sourceFiles = [];
		walk(resolve(root, dir), sourceFiles);
		for (const file of sourceFiles.filter((file) => /\.(?:ts|tsx|mjs)$/.test(file))) {
			const text = readFileSync(file, "utf8");
			if (
				/from\s+["'][.]{1,2}\/.*packages\/(?:hyperchart|pi-hyperchart|pi-durable-hyperchart|claude-hyperchart)/.test(
					text,
				)
			) {
				throw new Error(`private cross-package relative import: ${file}`);
			}
		}
	}
}

function validateMarkdownLinks() {
	const markdown = [];
	for (const base of [
		"README.md",
		"docs",
		"skills",
		"packages/hyperchart/README.md",
		"packages/pi-hyperchart/README.md",
		"packages/pi-durable-hyperchart/README.md",
		"packages/claude-hyperchart/README.md",
	]) {
		const path = resolve(root, base);
		if (statSync(path).isDirectory()) {
			walkMarkdown(path, markdown);
		} else {
			markdown.push(path);
		}
	}
	for (const file of markdown) {
		const text = readFileSync(file, "utf8");
		for (const match of text.matchAll(/\[[^\]]*\]\(([^)]+)\)/g)) {
			const target = match[1].split("#")[0];
			if (!target || /^(?:https?:|mailto:)/.test(target)) {
				continue;
			}
			if (!existsSync(resolve(dirname(file), decodeURIComponent(target)))) {
				throw new Error(`broken link in ${file}: ${match[1]}`);
			}
		}
	}
	console.log(`Validated ${markdown.length} Markdown files and package boundaries.`);
}

function validateCleanConsumer(tarballs) {
	const consumer = resolve(temp, "consumer");
	writeFileSync(
		resolve(temp, "consumer-package.json"),
		JSON.stringify({ name: "hyperchart-pack-smoke", private: true, type: "module" }),
	);
	execFileSync("mkdir", ["-p", consumer]);
	writeFileSync(resolve(consumer, "package.json"), readFileSync(resolve(temp, "consumer-package.json")));
	execFileSync(
		"npm",
		[
			"install",
			"--ignore-scripts",
			"--no-audit",
			"--no-fund",
			...tarballs,
			"@earendil-works/chord@^1.10.0",
			"@earendil-works/pi-ai@^1.10.0",
			"@earendil-works/pi-coding-agent@^0.81.1",
			"@earendil-works/pi-durable@^1.10.0",
			"@earendil-works/pi-schema@^1.10.0",
			"@earendil-works/pi-tui@^0.81.1",
			"typebox@^1.3.3",
			"react@^19.0.0",
			"react-dom@^19.0.0",
			"@xyflow/react@^12.11.1",
			"elkjs@^0.11.1",
			"react-syntax-highlighter@^16.1.1",
		],
		{ cwd: consumer, stdio: "ignore" },
	);

	writeFileSync(
		resolve(consumer, "smoke.mjs"),
		`import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { createJiti } from "jiti";
import * as core from "@surprisal/hyperchart";
import * as host from "@surprisal/hyperchart/host";
import * as runtime from "@surprisal/hyperchart/runtime";
import * as runner from "@surprisal/hyperchart/runner";
import * as inspect from "@surprisal/hyperchart/inspect";
import * as sessions from "@surprisal/hyperchart/sessions";
import * as coreReact from "@surprisal/hyperchart/react";
import * as projection from "@surprisal/hyperchart/projection";
import * as claudeHost from "@surprisal/claude-hyperchart";
import * as piDurable from "@surprisal/pi-durable-hyperchart";
import * as command from "@surprisal/pi-hyperchart/command";
import * as piHost from "@surprisal/pi-hyperchart/pi-host";
import * as react from "@surprisal/pi-hyperchart/react";
if (typeof core.currentVersion !== "function" || typeof core.artifactVersion !== "function" || typeof core.ArtifactVersionSchema?.parse !== "function") throw new Error("artifact version exports missing");
if (typeof core.refs !== "function" || "start" in core || "loadBranchProjection" in core) throw new Error("core exports invalid");
if (typeof host.hyperchartRunFromInspectResult !== "function" || "hyperchartRunFromRuntime" in host) throw new Error("host exports invalid");
if (typeof runtime.ChartRuntime !== "function" || typeof runtime.JsonlLogStore !== "function" || typeof runtime.materializeWorkspaceFromPins !== "function") throw new Error("runtime exports missing");
if (typeof runner.listHyperchartBranchPage !== "function" || typeof runner.createHyperchartRunnerController !== "function") throw new Error("runner exports missing");
if ("listHyperchartBranchPage" in runtime || "loadBranchProjection" in runtime || "PROJECTOR_VERSION" in runtime || "listHyperchartBranches" in runtime || "latestPinsByPath" in runtime || "materializeWorkspace" in runtime || "finalMachineFailureMessage" in runtime) throw new Error("runtime compatibility/projection exports remain");
if (typeof inspect.hyperchartRunFromRunId !== "function" || typeof inspect.openRunInspector !== "function" || "hyperchartRunFromRunDir" in inspect) throw new Error("inspect exports invalid");
if (typeof sessions.updateSessionProgress !== "function" || typeof sessions.readSessionProgress !== "function") throw new Error("sessions exports missing");
if (typeof piDurable.PiDurableAgentExecutor !== "function" || typeof piDurable.openStandaloneDurableHarness !== "function" || typeof piDurable.HyperchartExtension?.name !== "string" || typeof piDurable.HyperchartInvocationDoc?.definition?.kind !== "string" || typeof piDurable.readFinishOutcome !== "function" || typeof piDurable.abortOrphanedHyperchartConversations !== "function") throw new Error("Pi Durable exports missing");
if (typeof command.requestHyperchartCommand !== "function") throw new Error("command exports missing");
if (typeof piHost.createPiHyperchartHost !== "function" || typeof piHost.piHyperchartHost?.readChartSnapshot !== "function" || typeof piHost.piHyperchartHost?.readRunOverview !== "function" || "readRunSnapshot" in piHost.piHyperchartHost) throw new Error("Pi host exports invalid");
if (typeof projection.extractHypercharts !== "function" || typeof projection.embedComparison !== "function" || !projection.readRendererPage().includes('id="root"')) throw new Error("projection exports missing");
if (typeof coreReact.HyperchartInspectorDialog !== "function") throw new Error("core React exports missing");
if (typeof claudeHost.resolveClaudeSubagentDefinitionDirs !== "function") throw new Error("Claude host exports missing");
if (typeof react.HyperchartInspectorDialog !== "function") throw new Error("React exports missing");
writeFileSync("external.chart.ts", \`import { chart, final } from "@surprisal/hyperchart";\nexport default chart({ kind: "chart", id: "external-smoke", args: { topic: { description: "Subject", default: "Hyperchart" } }, initial: "done", states: { done: final() } });\n\`);
const inspected = core.inspectChartModuleSync(resolve("external.chart.ts"));
if (inspected.chartId !== "external-smoke" || inspected.args?.topic?.default !== "Hyperchart") throw new Error("packed sync chart inspection failed");
const require = createRequire(import.meta.url);
const piRoot = dirname(require.resolve("@surprisal/pi-hyperchart/package.json"));
const extension = await createJiti(import.meta.url, { interopDefault: true }).import(join(piRoot, "extensions/hyperchart.ts"));
if (typeof extension !== "function" && typeof extension.default !== "function") throw new Error("packed Pi extension failed to load");
`,
	);
	execFileSync(process.execPath, ["smoke.mjs"], { cwd: consumer, stdio: "inherit" });
	validateProjectionCommands(consumer);

	writeFileSync(
		resolve(consumer, "smoke.ts"),
		`import { actor, actorInput, call, final, message, protocol, receive, refs, reply, send, t, z, currentVersion, artifactVersion, ArtifactVersionSchema } from "@surprisal/hyperchart";
import type {
  ArtifactCst,
  ArtifactVersion,
  ArtifactVersionCst,
  ArtifactVersionAst,
  ArtifactOfCst,
  BranchFailure,
  BranchFailureKind,
  ChartArgumentAst,
  ChartArgumentCst,
  JoinArtifactOfCst,
  MachineOutputError,
  MachineStartEvent,
  MapStateAst,
  MapStateCst,
  ParseChartModuleOptions,
  RenderedArtifact,
} from "@surprisal/hyperchart";
import type {
  BranchFailure as RunnerBranchFailure,
  BranchFailureKind as RunnerBranchFailureKind,
  RunnerBranchOutcome,
} from "@surprisal/hyperchart/runner";
import { extractHypercharts, type HyperchartExtraction } from "@surprisal/hyperchart/projection";
import type { GuardContext, Runtime, SchemaCheck } from "@surprisal/hyperchart/runtime";
import type {
  HyperchartHostAdapter,
  HyperchartLaunchArgumentInfo,
  HyperchartRunSummaryInfo,
  HyperchartSummaryInfo,
} from "@surprisal/hyperchart/host";
import type { HyperchartInspectorDialogProps, HyperchartRunStripProps } from "@surprisal/pi-hyperchart/react";
import type { DurableExecutorOptions, PiDurableAgentExecutor } from "@surprisal/pi-durable-hyperchart";
export const packedExtraction: Promise<HyperchartExtraction> = extractHypercharts({ root: "." });
const { chart } = refs<{ topic: string }, Record<never, never>>();
const capturedRevision = currentVersion("notes.md");
const revisionRead: ArtifactVersionCst = artifactVersion(capturedRevision);
const inferredRevision: ArtifactVersion = ArtifactVersionSchema.parse({path:"notes.md",hash:"a".repeat(64),size:1});
const revisionAst: ArtifactVersionAst = revisionRead;
void inferredRevision;
void revisionAst;
export const definition = chart({ kind: "chart", id: "smoke", args: { topic: { description: "Subject", default: "Hyperchart" } }, initial: "done", states: { done: final() } });
const PackedProtocol = protocol({ READ: message({ input: z.object({ path: z.string() }), reply: z.object({ text: z.string() }) }) });
const PackedActor = actor({
  input: z.object({ root: z.string() }), protocol: PackedProtocol, initial: "idle",
  states: {
    idle: receive({ on: { READ: "answer" } }),
    answer: reply({ target: "idle", output: { text: "ok" } }),
  },
});
const packedDeclaration = PackedActor({ root: "src" });
export const actorDefinition = {
  kind: "chart" as const, id: "packed-actor", actors: { reader: packedDeclaration }, initial: "read",
  states: { read: call({ to: packedDeclaration, event: "READ", input: { path: "a" }, target: "done" }), done: final() },
};
send({ to: packedDeclaration, event: "READ", input: { path: "a" }, target: "done" });
// @ts-expect-error packed phantom protocol rejects a wrong message input
send({ to: packedDeclaration, event: "READ", input: { nope: "a" }, target: "done" });
// @ts-expect-error packed actor verifier rejects a receive workflow with no reachable reply
actor({ input: z.object({ root: z.string() }), protocol: PackedProtocol, initial: "idle", states: { idle: receive({ on: { READ: "loop" } }), loop: { kind: "state", action: { kind: "agent", name: "reader" }, transitions: { DONE: "loop" } } } });
// @ts-expect-error packed actor verifier preserves actor-input selector checks
actor({ input: z.object({ root: z.string() }), protocol: PackedProtocol, initial: "idle", states: { idle: receive({ on: { READ: "work" } }), work: { kind: "state", action: { kind: "agent", name: "reader", task: t\`\${actorInput("missing")}\` }, transitions: { DONE: "answer" } }, answer: reply({ target: "idle", output: { text: "ok" } }) } });
declare const chartSummaries: HyperchartSummaryInfo[];
export const runStripProps: HyperchartRunStripProps = {
  hypercharts: chartSummaries,
  runs: [],
  onOpenDefinition(summary) {
    const optionalStateCount: number | undefined = summary.stateCount;
    void optionalStateCount;
  },
};
export type SmokeTypes =
  | Runtime
  | BranchFailure
  | BranchFailureKind
  | RunnerBranchFailure
  | RunnerBranchFailureKind
  | RunnerBranchOutcome
  | HyperchartHostAdapter
  | HyperchartLaunchArgumentInfo
  | HyperchartSummaryInfo
  | HyperchartRunSummaryInfo
  | HyperchartInspectorDialogProps
  | HyperchartRunStripProps
  | ArtifactCst
  | ArtifactOfCst
  | ChartArgumentAst
  | ChartArgumentCst
  | JoinArtifactOfCst
  | MachineOutputError
  | MachineStartEvent
  | MapStateAst
  | MapStateCst
  | ParseChartModuleOptions
  | RenderedArtifact
  | GuardContext
  | SchemaCheck
  | DurableExecutorOptions
  | PiDurableAgentExecutor;
`,
	);
	writeFileSync(
		resolve(consumer, "tsconfig.json"),
		JSON.stringify({
			compilerOptions: {
				target: "ES2022",
				module: "NodeNext",
				moduleResolution: "NodeNext",
				strict: true,
				noEmit: true,
				skipLibCheck: true,
			},
			include: ["smoke.ts"],
		}),
	);
	execFileSync(resolve(root, "node_modules/.bin/tsc"), ["-p", "tsconfig.json"], {
		cwd: consumer,
		stdio: "inherit",
	});

	const consumerRequire = createRequire(resolve(consumer, "package.json"));
	const piRoot = dirname(consumerRequire.resolve("@surprisal/pi-hyperchart/package.json"));
	for (const resource of [
		"extensions/hyperchart.ts",
		"skills/hyperchart/SKILL.md",
		"docs/api/dsl.md",
		"docs/api/pi.md",
		"docs/safety.md",
		"examples/quickstart.chart.ts",
	]) {
		if (!existsSync(resolve(piRoot, resource))) {
			throw new Error(`clean Pi install missing ${resource}`);
		}
	}
	console.log("Clean tarball runtime and type imports passed.");
}

/** Runs the projection the way a downstream `projection.json` and its workflow do, from `node_modules`. */
function validateProjectionCommands(consumer) {
	const chartDirectory = resolve(consumer, ".hypercharts/smoke");
	mkdirSync(chartDirectory, { recursive: true });
	writeFileSync(
		resolve(chartDirectory, "chart.ts"),
		`import { chart, final, tsAction } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "smoke", initial: "run", states: { run: { kind: "state", action: tsAction("./run.mjs", "run"), transitions: { DONE: "done" } }, done: final() } });
`,
	);
	const command = (name, args) =>
		execFileSync(process.execPath, [`node_modules/@surprisal/hyperchart/dist/projection/${name}.js`, ...args], {
			cwd: consumer,
			encoding: "utf8",
		});
	const extractions = [1, 2].map((version) => {
		writeFileSync(
			resolve(chartDirectory, "run.mjs"),
			`export const run = () => ({ type: "DONE", version: ${version} });\n`,
		);
		return JSON.parse(command("extract", ["--root", "."]));
	});
	const [before, after] = extractions.map((extraction) => ({ extraction }));
	if (after.extraction.metadata?.code.files[".hypercharts/smoke/run.mjs"]?.text.includes("version: 2") !== true) {
		throw new Error("packed projection extractor did not read the chart's script");
	}
	writeFileSync(resolve(consumer, "comparison.json"), JSON.stringify({ before, after }));
	command("embed", ["comparison.json", "page.html"]);
	const page = readFileSync(resolve(consumer, "page.html"), "utf8");
	if (!page.includes('id="hyperchart-projection-document"') || !page.includes("version: 2")) {
		throw new Error("packed projection page does not hold the comparison");
	}
	console.log(`Packed projection commands passed; a page is ${Buffer.byteLength(page)} bytes.`);
}

function walk(path, output) {
	for (const name of readdirSync(path)) {
		const child = resolve(path, name);
		statSync(child).isDirectory() ? walk(child, output) : output.push(child);
	}
}

function walkMarkdown(path, output) {
	for (const name of readdirSync(path)) {
		const child = resolve(path, name);
		statSync(child).isDirectory() ? walkMarkdown(child, output) : child.endsWith(".md") && output.push(child);
	}
}
