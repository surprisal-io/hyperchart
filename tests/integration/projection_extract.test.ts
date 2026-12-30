import { spawnSync } from "node:child_process";
import { mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { MAX_CODE_FILE_BYTES } from "../../packages/hyperchart/src/projection/code-sources.js";
import type { HyperchartExtraction } from "../../packages/hyperchart/src/projection/document.js";
import {
	type ExtractHyperchartsOptions,
	extractHypercharts,
} from "../../packages/hyperchart/src/projection/extract.js";
import { statusOf } from "../../packages/hyperchart/src/projection/renderer/sections.js";
import {
	CHECK_GUARD,
	makeRevision,
	PUBLISH_SCRIPT,
	REVIEW_SCRIPT,
	type RevisionFiles,
	SAMPLE,
	SAMPLE_CHART,
	sampleWith,
} from "../helpers/projection_revisions.js";

const extract = (files: RevisionFiles, options: Partial<ExtractHyperchartsOptions> = {}) =>
	extractHypercharts({ root: makeRevision(files), ...options });

type Item = { id: string; to?: string; from?: string; data?: Record<string, unknown> };

const itemsById = ({ entities, relationships }: HyperchartExtraction) =>
	new Map<string, Item>([...entities, ...relationships].map((item) => [item.id, item]));

/** The IDs of the items the default comparator would report, with how each changed. */
function changes(before: HyperchartExtraction, after: HyperchartExtraction): Record<string, string> {
	const left = itemsById(before);
	const right = itemsById(after);
	const facts = (item: Item | undefined) => item && { to: item.to, data: item.data };
	return Object.fromEntries(
		[...new Set([...left.keys(), ...right.keys()])]
			.sort()
			.map((id) => [id, statusOf(facts(left.get(id)), facts(right.get(id)))] as const)
			.filter(([, status]) => status !== "unchanged"),
	);
}

async function changesOf(file: string, search: string, replacement: string) {
	const [before, after] = await Promise.all([extract(SAMPLE), extract(sampleWith(file, search, replacement))]);
	return changes(before, after);
}

const MINIMAL_CHART = `import { chart, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "minimal", initial: "done", states: { done: final() } });
`;

describe("extraction of a chart", () => {
	it("records every authored part of its states", async () => {
		const items = itemsById(await extract(SAMPLE));
		const data = (id: string) => items.get(id)?.data;

		expect(data("chart:sample")).toMatchObject({
			constants: { CHART_VERSION: 1 },
			recovery: { nudge: 2, restart: 1 },
			completions: [{ name: "finished", event: "FINISHED" }],
		});
		expect(data("state:sample/write")).toMatchObject({
			type: "agent",
			initial: true,
			prompt: 'Write attempt {input("attempt")}.',
			action: { agent: "writer", tools: ["read"] },
			inputs: { attempt: { required: false, schema: { maximum: 3 } } },
			reentry: { mode: "resume", message: "Try again." },
			validation: { guard: { module: "./validators/check.js", env: { LIMIT: "3" } } },
			artifacts: { draft: { path: "artifacts/draft.json" } },
			reply: { properties: { title: { maxLength: 72 } } },
		});
		expect(data("state:sample/review")?.retryFrom).toEqual({ state: "write", whenCodes: ["STALE"] });
		expect(data("state:sample/each")?.map).toEqual({ over: 'arg("tasks")', concurrency: 2 });
		expect(data("actor:sample/@log")).toMatchObject({ protocol: { NOTE: { reply: { kind: "void" } } } });
		expect(data("agent:sample/writer")).toMatchObject({
			tools: "read, grep",
			instructions: "Write one finding.",
		});
		expect(items.get("transition:sample/each:onDone")).toMatchObject({
			from: "state:sample/each",
			to: "state:sample/note",
		});
		expect(items.get("contains:sample/each.check")?.from).toBe("state:sample/each");
	});

	it("gives the same document for the same revision, wherever it is checked out", async () => {
		const located = {
			...SAMPLE,
			[SAMPLE_CHART]: SAMPLE[SAMPLE_CHART]?.replace(
				'"exec $HYPERCHART_PROJECT_DIR/tools/publish.sh --all"',
				'new URL("../../tools/publish.sh", import.meta.url).pathname',
			) as string,
		};
		const [one, other] = await Promise.all([extract(located), extract(located)]);
		expect(JSON.stringify(one)).toBe(JSON.stringify(other));
		expect(itemsById(one).get("state:sample/each.publish")?.data?.action).toEqual({
			command: "bash -c tools/publish.sh",
		});
		expect(one.metadata?.code.states.sample?.["each.publish"]).toEqual({ action: [{ path: PUBLISH_SCRIPT }] });
	});
});

describe("the code states run", () => {
	it("holds each script and module once, by its path in the repository", async () => {
		const { metadata, entities } = await extract(SAMPLE);
		expect(metadata?.code.states).toEqual({
			sample: {
				write: { guard: [{ path: CHECK_GUARD, export: "check" }] },
				review: { action: [{ path: REVIEW_SCRIPT, export: "review" }] },
				"each.publish": { action: [{ path: PUBLISH_SCRIPT }] },
			},
		});
		expect(metadata?.code.files[REVIEW_SCRIPT]).toMatchObject({
			language: "javascript",
			text: SAMPLE[REVIEW_SCRIPT],
		});
		expect(metadata?.code.files[CHECK_GUARD]?.language).toBe("typescript");
		expect(metadata?.code.files[PUBLISH_SCRIPT]?.language).toBe("bash");
		expect(entities.filter(({ kind }) => kind === "script").map(({ id }) => id)).toEqual(
			[CHECK_GUARD, PUBLISH_SCRIPT, REVIEW_SCRIPT].map((file) => `script:${file}`).sort(),
		);
	});

	it("reports an edited script as one change, without its text in the entity", async () => {
		const changed = await changesOf(REVIEW_SCRIPT, "LIMIT = 3", "LIMIT = 4");
		expect(changed).toEqual({ [`script:${REVIEW_SCRIPT}`]: "modified" });
		const entity = itemsById(await extract(SAMPLE)).get(`script:${REVIEW_SCRIPT}`);
		expect(Object.keys(entity?.data ?? {})).toEqual(["language", "sha256"]);
	});

	it("ignores comment-only edits in scripts and agent frontmatter", async () => {
		expect(await changesOf(REVIEW_SCRIPT, "const LIMIT = 3;", "// Explain limit\nconst LIMIT = 3; // inline")).toEqual(
			{},
		);
		expect(await changesOf(REVIEW_SCRIPT, "/** Accepts a finding that is short enough. */\n", "")).toEqual({});
		expect(await changesOf(PUBLISH_SCRIPT, 'echo "published"', '# Publish step\necho "published" # inline')).toEqual(
			{},
		);
		expect(
			await changesOf(".hypercharts/sample/agents/writer.md", "name: writer", "# agent note\nname: writer"),
		).toEqual({});
	});

	it("keeps the size of a file over the limit, but not its text", async () => {
		const { metadata } = await extract({ ...SAMPLE, [REVIEW_SCRIPT]: `//${"x".repeat(MAX_CODE_FILE_BYTES)}` });
		expect(metadata?.code.files[REVIEW_SCRIPT]).toMatchObject({ bytes: MAX_CODE_FILE_BYTES + 2 });
		expect(metadata?.code.files[REVIEW_SCRIPT]).not.toHaveProperty("text");
	});

	it("never reads outside the repository, through a path or a link, nor a file the revision does not list", async () => {
		const outside = makeRevision({ "secret.mjs": "export const review = 'secret';\n" });
		const reviewCode = async (files: RevisionFiles, link?: string, listed?: string[]) => {
			const root = makeRevision(files);
			if (link !== undefined) {
				symlinkSync(link, path.join(root, ".hypercharts/sample/scripts/linked.mjs"));
			}
			const { metadata } = await extractHypercharts({ root, files: listed });
			return metadata?.code.states.sample?.review;
		};
		const pointedAt = (module: string) => sampleWith(SAMPLE_CHART, "./scripts/review.mjs", module);

		expect(await reviewCode(pointedAt(path.join(outside, "secret.mjs")))).toBeUndefined();
		expect(await reviewCode(pointedAt("./scripts/linked.mjs"), path.join(outside, "secret.mjs"))).toBeUndefined();
		expect(await reviewCode(pointedAt("some-package"))).toBeUndefined();
		const listed = Object.keys(SAMPLE).filter((file) => file !== REVIEW_SCRIPT);
		expect(await reviewCode(SAMPLE, undefined, listed)).toBeUndefined();
	});
});

describe("what counts as a change", () => {
	it("ignores comments, formatting and the framework's inherited settings", async () => {
		expect(
			await changesOf(SAMPLE_CHART, "export const CHART_VERSION", "// Note\n\nexport const CHART_VERSION"),
		).toEqual({});
		expect(
			await changesOf(SAMPLE_CHART, '  id: "sample",', '  id: "sample",\n  recovery: { nudge: 5, restart: 0 },'),
		).toEqual({ "chart:sample": "modified" });
	});

	it.each([
		["map over", 'over: arg("tasks")', 'over: arg("chosen")', "each"],
		["re-entry", "Try again.", "Start over.", "write"],
		["retryFrom", '"STALE"', '"OLD"', "review"],
		["validation", 'LIMIT: "3"', 'LIMIT: "4"', "write"],
		["tools", 'tools: ["read"]', 'tools: ["read", "write"]', "write"],
	])("marks only the state whose %s changed", async (_, from, to, state) => {
		expect(await changesOf(SAMPLE_CHART, from, to)).toEqual({ [`state:sample/${state}`]: "modified" });
	});

	it("follows an imported schema to every state that uses it", async () => {
		expect(await changesOf("src/core/events.ts", "max(72)", "max(80)")).toEqual({
			"actor:sample/@log": "modified",
			"chart:sample": "modified",
			"state:sample/each.check": "modified",
			"state:sample/review": "modified",
			"state:sample/write": "modified",
		});
	});

	it("keeps a rewired transition one item and reports an edited agent file once", async () => {
		expect(await changesOf(SAMPLE_CHART, 'ACCEPTED: "each"', 'ACCEPTED: "note"')).toEqual({
			"transition:sample/review:ACCEPTED": "modified",
		});
		expect(await changesOf(".hypercharts/sample/agents/writer.md", "one finding", "two findings")).toEqual({
			"agent:sample/writer": "modified",
		});
	});
});

describe("the charts of a repository", () => {
	it("finds charts elsewhere by pattern and names them by their path", async () => {
		const files = {
			"docs/quickstart.chart.ts": MINIMAL_CHART,
			"packages/a/.hypercharts/review/chart.ts": MINIMAL_CHART,
			"node_modules/pkg/.hypercharts/review/chart.ts": MINIMAL_CHART,
		};
		const charts = ["docs/*.chart.ts", "**/.hypercharts/*/chart.ts"];
		const { metadata } = await extract(files, { charts });
		expect(Object.keys(metadata?.charts ?? {})).toEqual(["docs.quickstart", "packages.a.review"]);
		await expect(extract(files, { charts: ["../*.ts"] })).rejects.toThrow(/inside the repository/);
	});

	it("reports a revision without charts as absent", async () => {
		expect(await extract({ "src/a.ts": "" })).toMatchObject({
			presence: "absent",
			missingInputs: [".hypercharts/*/chart.ts"],
			entities: [],
		});
	});

	it("fails with Hyperchart's own diagnostics on an invalid chart", async () => {
		await expect(extract(sampleWith(SAMPLE_CHART, 'ACCEPTED: "each"', 'ACCEPTED: "nowhere"'))).rejects.toThrow(
			/sample\/chart\.ts.*not a valid chart[\s\S]*nowhere/,
		);
	});

	it("lends a bare revision the packages of the checkout", async () => {
		const files = {
			".hypercharts/minimal/chart.ts": `import { LABEL } from "esm-only";\nexport const label = LABEL;\n${MINIMAL_CHART}`,
		};
		const toolchainRoot = makeRevision({
			"node_modules/esm-only/package.json": '{"name":"esm-only","type":"module","exports":{"import":"./index.js"}}',
			"node_modules/esm-only/index.js": 'export const LABEL = "lent";\n',
		});
		await expect(extract(files)).rejects.toThrow(/esm-only/);
		const items = itemsById(await extract(files, { toolchainRoot }));
		expect(items.get("chart:minimal")?.data?.constants).toEqual({ label: "lent" });
	});

	it("skips unlisted agent files and symlinks pointing outside the repository", async () => {
		const outside = makeRevision({ "secret.md": "---\nname: leak\n---\nSecret instructions.\n" });
		const root = makeRevision(SAMPLE);
		writeFileSync(path.join(root, ".hypercharts/sample/agents/local.md"), "---\nname: local\n---\nLocal.\n");
		symlinkSync(path.join(outside, "secret.md"), path.join(root, ".hypercharts/sample/agents/leak.md"));
		const document = await extractHypercharts({ root, files: Object.keys(SAMPLE) });
		const ids = document.entities.map(({ id }) => id);
		expect(ids).not.toContain("agent:sample/local");
		expect(ids).not.toContain("agent:sample/leak");
	});
});

describe("the extractor command", () => {
	it("can be imported as a library when process.argv[1] is not a file", () => {
		const indexUrl = new URL("../../packages/hyperchart/dist/projection/index.js", import.meta.url).href;
		const run = spawnSync(
			process.execPath,
			[
				"-e",
				`import(${JSON.stringify(indexUrl)}).then((m) => console.log(typeof m.extractHypercharts, typeof m.embedComparison))`,
				"nonexistent-arg",
			],
			{ encoding: "utf8" },
		);
		expect(run.status).toBe(0);
		expect(run.stdout.trim()).toBe("function function");
	});
	it("answers a Projections request with the document alone on standard output", () => {
		const root = makeRevision({ ...SAMPLE, [SAMPLE_CHART]: `console.log("loading");\n${SAMPLE[SAMPLE_CHART]}` });
		mkdirSync(path.join(root, ".hypercharts/ignored"));
		writeFileSync(path.join(root, ".hypercharts/ignored/chart.ts"), "throw new Error('not listed');\n");
		const listing = path.join(makeRevision({}), "files.json");
		writeFileSync(listing, JSON.stringify(Object.keys(SAMPLE)));
		const run = spawnSync(
			process.execPath,
			[
				path.join(path.dirname(createRequire(import.meta.url).resolve("jiti/package.json")), "lib/jiti-cli.mjs"),
				path.join(import.meta.dirname, "../../packages/hyperchart/src/projection/extract.ts"),
			],
			{
				input: JSON.stringify({ repository: { root, files: { file: listing } } }),
				env: { PATH: process.env.PATH },
				encoding: "utf8",
				maxBuffer: 2 ** 27,
			},
		);
		expect(run.stderr).toContain("loading");
		const document = JSON.parse(run.stdout) as HyperchartExtraction;
		expect(document).toMatchObject({ protocolVersion: 0, schema: "graph/v0", presence: "present" });
		const ids = new Set(document.entities.map(({ id }) => id));
		expect(ids.size).toBe(document.entities.length);
		for (const { from, to } of document.relationships) {
			expect(ids).toContain(from);
			expect(ids).toContain(to);
		}
	});
});
