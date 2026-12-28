/**
 * Projections extractor of a repository's charts, for one revision. Runs as a library, as the command of a
 * `projection.json` (the request comes on standard input), or by itself with `--root`.
 */
import { existsSync, globSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import { inspectChartAst } from "../core/inspect_ast.js";
import { parseChartExport } from "../core/parser.js";
import { createAgentDefaultsResolver } from "../runtime/generic/agent_definitions.js";
import { parseSimpleFrontmatter } from "../runtime/generic/frontmatter.js";
import { astNode, chartItems, type ProjectedChart, stateAction } from "./chart-document.js";
import { importChartModule, installedCheckout, withPackages } from "./chart-loader.js";
import { type CodeCollector, createCodeCollector, resolveRepositoryFile } from "./code-sources.js";
import type {
	CodeFile,
	HyperchartExtraction,
	JsonRecord,
	ProjectionEntity,
	ProjectionRelationship,
	StateCodeReferences,
} from "./document.js";

export const DEFAULT_CHART_PATTERNS: readonly string[] = [".hypercharts/*/chart.ts"];

const SKIPPED_DIRECTORIES = new Set(["node_modules", ".git"]);

export interface ExtractHyperchartsOptions {
	/** The examined revision. */
	root: string;
	/** Globs of the chart modules, relative to `root`; `.hypercharts/<name>/chart.ts` unless given. */
	charts?: readonly string[] | undefined;
	/** The checkout whose installed packages the charts import, for a revision that has none of its own. */
	toolchainRoot?: string | undefined;
	/** The revision's own files, from `root`. Given, no other file is read as a chart or a script. */
	files?: readonly string[] | undefined;
}

interface AgentFile {
	name: string;
	file: string;
	settings: JsonRecord;
	instructions: string;
}

function chartFiles(root: string, patterns: readonly string[], listed: ReadonlySet<string> | undefined): string[] {
	for (const pattern of patterns) {
		if (path.isAbsolute(pattern) || pattern.split(/[\\/]/).includes("..")) {
			throw new Error(`A chart pattern must stay inside the repository: ${pattern}`);
		}
	}
	return globSync([...patterns], { cwd: root, exclude: (name) => SKIPPED_DIRECTORIES.has(path.basename(name)) })
		.map((file) => file.split(path.sep).join("/"))
		.filter((file) => listed === undefined || listed.has(file))
		.sort();
}

/**
 * The name of a chart file in IDs: `review` for `.hypercharts/review/chart.ts`, `docs.quickstart` for
 * `docs/quickstart.chart.ts`. It depends on nothing but the path, so both sides of a comparison agree on it.
 */
function chartFileKey(file: string): string {
	const segments = file.split("/").filter((segment) => segment !== ".hypercharts");
	const name = segments.pop()?.replace(/\.[cm]?[jt]sx?$/, "") ?? "";
	return [...segments, ...(name === "chart" ? [] : [name.replace(/\.chart$/, "")])].join(".") || "chart";
}

function keyedChartFiles(files: readonly string[]): Map<string, string> {
	const byKey = new Map<string, string>();
	for (const file of files) {
		const key = chartFileKey(file);
		const other = byKey.get(key);
		if (other !== undefined) {
			throw new Error(`${other} and ${file} would both be named "${key}".`);
		}
		byKey.set(key, file);
	}
	return byKey;
}

function readAgents(root: string, chartDirectory: string, listed?: ReadonlySet<string>): AgentFile[] {
	const folder = path.posix.join(chartDirectory, "agents");
	const directory = path.join(root, folder);
	const agents: AgentFile[] = [];
	for (const name of existsSync(directory) ? readdirSync(directory).sort() : []) {
		if (!name.endsWith(".md")) {
			continue;
		}
		const file = resolveRepositoryFile(root, path.join(directory, name), listed);
		if (file === undefined) {
			continue;
		}
		const { frontmatter, body } = parseSimpleFrontmatter(readFileSync(path.join(root, file), "utf8"));
		agents.push({
			name: typeof frontmatter.name === "string" ? frontmatter.name : name.slice(0, -".md".length),
			file,
			settings: frontmatter,
			instructions: body.trim(),
		});
	}
	return agents;
}

function agentEntity(key: string, agent: AgentFile): ProjectionEntity {
	return {
		id: `agent:${key}/${agent.name}`,
		kind: "agent",
		label: agent.name,
		data: { ...agent.settings, instructions: agent.instructions },
		evidence: [{ kind: "file", source: agent.file }],
	};
}

function codeEntity([file, { language, bytes, sha256 }]: [string, CodeFile]): ProjectionEntity {
	return {
		id: `script:${file}`,
		kind: "script",
		label: file,
		data: { language, bytes, sha256 },
		evidence: [{ kind: "file", source: file }],
	};
}

function isChart(value: unknown): boolean {
	return typeof value === "object" && value !== null && "kind" in value && value.kind === "chart";
}

function constantsOf(module: Record<string, unknown>): JsonRecord {
	return Object.fromEntries(
		Object.entries(module)
			.filter(([, value]) => ["string", "number", "boolean"].includes(typeof value))
			.sort(([left], [right]) => (left < right ? -1 : 1)),
	);
}

/** Agents defined next to the chart get their settings; the host's own agents are unknown here, not missing. */
function agentDefaults(directory: string, agents: readonly AgentFile[]) {
	const names = new Set(agents.map((agent) => agent.name));
	const resolve = createAgentDefaultsResolver([directory]);
	return (name: string) => (names.has(name) ? resolve(name) : undefined);
}

async function readChartFile(root: string, fileKey: string, file: string, agents: AgentFile[]) {
	const absolute = path.join(root, file);
	const module = await importChartModule(absolute);
	const exported = Object.entries(module)
		.filter(([, value]) => isChart(value))
		.sort(([left], [right]) => (left < right ? -1 : 1));
	if (exported.length === 0) {
		throw new Error(`${file} exports no chart.`);
	}
	const shared = { file, source: readFileSync(absolute, "utf8"), constants: constantsOf(module) };
	const defaults = agentDefaults(path.join(path.dirname(absolute), "agents"), agents);
	return exported.map(([exportName, value]): ProjectedChart => {
		const parsed = parseChartExport(value, { path: file, exportName });
		if (!parsed.ok) {
			const problems = parsed.diagnostics
				.map(({ path: at, message }) => (at ? `${at}: ${message}` : message))
				.join("\n");
			throw new Error(`${file} (export ${exportName}) is not a valid chart for the installed Hyperchart:\n${problems}`);
		}
		const { definitionSource: _wholeChart, ...inspected } = inspectChartAst(parsed.ast, {
			exportName,
			agentDefaults: defaults,
		});
		const key = exportName === "default" ? fileKey : `${fileKey}/${exportName}`;
		return { ...shared, key, exportName, ast: parsed.ast, inspected };
	});
}

function chartCode({ ast, inspected, file }: ProjectedChart, collector: CodeCollector) {
	const states: Record<string, StateCodeReferences> = {};
	for (const state of inspected.states) {
		const code = collector.collect(stateAction(astNode(ast, state)), path.posix.dirname(file));
		if (code !== undefined) {
			states[state.id] = code;
		}
	}
	return states;
}

function sortedById<T extends { id: string }>(items: T[]): T[] {
	return items.sort((left, right) => (left.id < right.id ? -1 : 1));
}

/** A chart may build absolute paths from its own location; each revision is read from another directory. */
function withoutRoot(document: HyperchartExtraction, root: string): HyperchartExtraction {
	const prefixes = [`${pathToFileURL(root).href}/`, `${root}${path.sep}`];
	return JSON.parse(
		JSON.stringify(document, (_, value: unknown) =>
			typeof value === "string" ? prefixes.reduce((text, prefix) => text.replaceAll(prefix, ""), value) : value,
		),
	) as HyperchartExtraction;
}

async function extractFrom(
	root: string,
	charts: Map<string, string>,
	listed: ReadonlySet<string> | undefined,
): Promise<HyperchartExtraction> {
	const collector = createCodeCollector(root, listed);
	const entities: ProjectionEntity[] = [];
	const relationships: ProjectionRelationship[] = [];
	const inspections: Record<string, ProjectedChart["inspected"]> = {};
	const states: Record<string, Record<string, StateCodeReferences>> = {};
	for (const [fileKey, file] of charts) {
		const agents = readAgents(root, path.posix.dirname(file), listed);
		entities.push(...agents.map((agent) => agentEntity(fileKey, agent)));
		for (const chart of await readChartFile(root, fileKey, file, agents)) {
			const items = chartItems(chart);
			entities.push(...items.entities);
			relationships.push(...items.relationships);
			inspections[chart.key] = chart.inspected;
			states[chart.key] = chartCode(chart, collector);
		}
	}
	entities.push(...Object.entries(collector.files).map(codeEntity));
	return withoutRoot(
		{
			protocolVersion: 0,
			schema: "graph/v0",
			presence: "present",
			entities: sortedById(entities),
			relationships: sortedById(relationships),
			metadata: { charts: inspections, code: { files: collector.files, states } },
		},
		root,
	);
}

/** Reads every chart of a revision into a Projections `graph/v0` document. */
export async function extractHypercharts(options: ExtractHyperchartsOptions): Promise<HyperchartExtraction> {
	const patterns = options.charts ?? DEFAULT_CHART_PATTERNS;
	const listed = options.files && new Set(options.files);
	const charts = keyedChartFiles(chartFiles(options.root, patterns, listed));
	if (charts.size === 0) {
		return {
			protocolVersion: 0,
			schema: "graph/v0",
			presence: "absent",
			missingInputs: [...patterns],
			entities: [],
			relationships: [],
		};
	}
	const revision = withPackages(options.root, options.toolchainRoot);
	try {
		return await extractFrom(revision.root, charts, listed);
	} finally {
		revision.dispose();
	}
}

/** The part of a Projections extractor request this extractor reads. */
interface ExtractorRequest {
	repository: { root: string; checkout?: string; files?: { file: string } };
}

async function readRequest(): Promise<ExtractorRequest> {
	const chunks: Buffer[] = [];
	for await (const chunk of process.stdin) {
		chunks.push(chunk);
	}
	return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

function environmentPatterns(): string[] | undefined {
	const patterns = (process.env.HYPERCHART_PROJECTION_CHARTS ?? "")
		.split(",")
		.map((pattern) => pattern.trim())
		.filter((pattern) => pattern !== "");
	return patterns.length === 0 ? undefined : patterns;
}

async function main(): Promise<void> {
	const { values } = parseArgs({
		options: {
			charts: { type: "string", multiple: true },
			root: { type: "string" },
			toolchain: { type: "string" },
		},
	});
	const { repository }: ExtractorRequest =
		values.root === undefined ? await readRequest() : { repository: { root: values.root } };
	const extraction = await extractHypercharts({
		root: repository.root,
		charts: values.charts ?? environmentPatterns(),
		toolchainRoot: values.toolchain ?? process.env.HYPERCHART_TOOLCHAIN ?? repository.checkout ?? installedCheckout(),
		files: repository.files && JSON.parse(readFileSync(repository.files.file, "utf8")),
	});
	process.stdout.write(`${JSON.stringify(extraction)}\n`, () => process.exit());
}

function isMainModule(url: string): boolean {
	if (process.argv[1] === undefined) {
		return false;
	}
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
	} catch {
		return false;
	}
}

if (isMainModule(import.meta.url)) {
	// Standard output carries the document alone, whatever a chart module prints while it loads.
	console.log = console.error;
	console.info = console.error;
	await main();
}
