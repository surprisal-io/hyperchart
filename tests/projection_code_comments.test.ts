/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chart, final, tsAction } from "../packages/hyperchart/src/core/dsl.js";
import { inspectChartAst, normalizeChartConfig } from "../packages/hyperchart/src/index.js";
import {
	canonicalCodeForComparison,
	stripCodeCommentsForDiff,
} from "../packages/hyperchart/src/projection/code-comments.js";
import type { HyperchartExtraction } from "../packages/hyperchart/src/projection/document.js";
import { diffCharts, isCodeChanged, isNodeChanged } from "../packages/hyperchart/src/projection/renderer/chart-diff.js";
import { CodeDiffDialog, changedLineCounts } from "../packages/hyperchart/src/projection/renderer/CodeDiffView.js";
import { diffStateCode } from "../packages/hyperchart/src/projection/renderer/code-diff.js";
import { summaryCounts } from "../packages/hyperchart/src/projection/renderer/summary.js";
import type { CodeSource } from "../packages/hyperchart/src/react/components/inspector/code/state-code.js";
import { HyperchartUiThemeProvider } from "../packages/hyperchart/src/react/support/HyperchartUiThemeProvider.js";

describe("code comment stripping", () => {
	it("strips JS/TS line, inline, and block comments while keeping strings, templates, and regexes", () => {
		const source = [
			"// Header comment",
			"",
			'const url = "https://example.com/*not-a-comment*/"; // trailing note',
			"const pattern = /https?:\\/\\/foo\\/*bar*/g;",
			`const msg = \`prefix // kept \${/* inner */ value} /* kept */\`;`,
			"/* multi-line",
			"   block comment */",
			"const ratio = a / b / c;",
			"export function run() {",
			"  return/*sep*/1;",
			"}",
			"// Footer comment",
		].join("\n");

		const stripped = stripCodeCommentsForDiff(source, "typescript");
		expect(stripped.text).toBe(
			[
				'const url = "https://example.com/*not-a-comment*/";',
				"const pattern = /https?:\\/\\/foo\\/*bar*/g;",
				`const msg = \`prefix // kept \${ value} /* kept */\`;`,
				"const ratio = a / b / c;",
				"export function run() {",
				"  return 1;",
				"}",
			].join("\n"),
		);
		expect(stripped.lineNumbers).toEqual([3, 4, 5, 8, 9, 10, 11]);
	});

	it("preserves shebangs and strings while stripping hash comments in bash and python", () => {
		const bash = [
			"#!/usr/bin/env bash",
			"# Comment line",
			'echo "keep # inside double quotes" # inline comment',
			"echo 'keep # inside single quotes'",
		].join("\n");
		expect(stripCodeCommentsForDiff(bash, "bash").text).toBe(
			["#!/usr/bin/env bash", 'echo "keep # inside double quotes"', "echo 'keep # inside single quotes'"].join("\n"),
		);

		const py = ["# Top note", 'text = """', "# inside triple string", '"""', "x = 1  # inline"].join("\n");
		expect(stripCodeCommentsForDiff(py, "python").text).toBe(
			['text = """', "# inside triple string", '"""', "x = 1"].join("\n"),
		);
	});

	it("strips comments in SQL, Lua, PowerShell, Go, and Rust", () => {
		expect(canonicalCodeForComparison("-- note\nSELECT 'a--b' /* inline */ FROM t;", "sql")).toBe(
			"SELECT 'a--b'  FROM t;",
		);
		expect(canonicalCodeForComparison("--[[ block\ncomment ]]\nlocal x = 1 -- inline\n", "lua")).toBe("local x = 1");
		expect(canonicalCodeForComparison("<# block\ncomment #>\n$x = 1 # inline\n", "powershell")).toBe("$x = 1");
		expect(canonicalCodeForComparison("// note\nconst s = `a // b`\n", "go")).toBe("const s = `a // b`");
		expect(
			canonicalCodeForComparison(
				"/* outer /* nested */ still comment */\nfn f<'a>(x: &'a str) -> char { 'a' }\n",
				"rust",
			),
		).toBe("fn f<'a>(x: &'a str) -> char { 'a' }");
	});

	it("produces identical canonical code when only comments and surrounding blank lines change", () => {
		const plain = "export const LIMIT = 3;\nexport function check(x: number) {\n  return x < LIMIT;\n}\n";
		const commented = [
			"/**",
			" * Explains LIMIT.",
			" */",
			"",
			"export const LIMIT = 3; // threshold",
			"",
			"// Check helper",
			"export function check(x: number) {",
			"  /* inline */",
			"  return x < LIMIT;",
			"}",
			"// End",
		].join("\n");

		expect(canonicalCodeForComparison(plain, "typescript")).toBe(canonicalCodeForComparison(commented, "typescript"));
	});

	it("preserves blank line changes inside multiline template literals", () => {
		const before = "const s = `a\n\nb`;\n";
		const after = "const s = `a\nb`;\n";
		expect(canonicalCodeForComparison(before, "typescript")).not.toBe(canonicalCodeForComparison(after, "typescript"));
	});
});

function makeExtraction(scriptText: string, rawSha256: string, rawBytes = scriptText.length): HyperchartExtraction {
	const normalized = normalizeChartConfig(
		chart({
			kind: "chart",
			id: "demo",
			initial: "work",
			states: {
				work: {
					kind: "state",
					action: tsAction("./scripts/work.ts", "work"),
					transitions: { DONE: "done" },
				},
				done: final(),
			},
		}),
	);
	if (!normalized.ok) {
		throw new Error("Expected valid chart");
	}
	const inspected = inspectChartAst(normalized.ast);
	const file = ".hypercharts/demo/scripts/work.ts";
	return {
		protocolVersion: 0,
		schema: "graph/v0",
		presence: "present",
		entities: [
			{ id: "chart:demo", kind: "chart", label: "demo", data: { chartId: "demo" } },
			{ id: "state:demo/work", kind: "state", label: "work", data: { type: "tsImport" } },
			{ id: "state:demo/done", kind: "state", label: "done", data: { type: "final" } },
			{
				id: `script:${file}`,
				kind: "script",
				label: file,
				data: { language: "typescript", bytes: rawBytes, sha256: rawSha256 },
			},
		],
		relationships: [
			{
				id: "transition:demo/work:DONE",
				kind: "transition",
				from: "state:demo/work",
				to: "state:demo/done",
				data: { event: "DONE" },
			},
		],
		metadata: {
			charts: { demo: inspected },
			code: {
				files: {
					[file]: {
						language: "typescript",
						bytes: rawBytes,
						sha256: rawSha256,
						text: scriptText,
					},
				},
				states: {
					demo: {
						work: {
							action: [{ path: file, export: "work" }],
						},
					},
				},
			},
		},
	};
}

describe("projection diff ignores comments end-to-end", () => {
	it("reports zero changes when only comments are added, edited, or removed", () => {
		const before = makeExtraction("export function work() {\n  // old comment\n  return 1;\n}\n", "sha-before");
		const after = makeExtraction(
			"/* new header */\nexport function work() {\n  return 1; // inline comment\n}\n",
			"sha-after",
		);

		const counts = summaryCounts(before, after, true);
		const scriptSummary = counts.find((item) => item.kind === "script");
		expect(scriptSummary).toMatchObject({ count: 1 });
		expect(scriptSummary?.modified).toBeUndefined();
		expect(scriptSummary?.added).toBeUndefined();
		expect(scriptSummary?.removed).toBeUndefined();

		const [diff] = diffCharts(before, after, true);
		expect(diff?.changeCount).toBe(0);
		expect(diff?.scripts.map((item) => item.status)).toEqual(["unchanged"]);
		const workNode = diff?.nodes.get("work");
		expect(workNode && isCodeChanged(workNode)).toBe(false);
		expect(workNode && isNodeChanged(workNode)).toBe(false);

		const stateCode = diffStateCode(before, after, "demo", "work", true);
		expect(stateCode).toMatchObject([{ role: "action", status: "unchanged" }]);
	});

	it("counts and diffs only the real change when real edits are mixed with comment edits", () => {
		const beforeSource: CodeSource = {
			path: ".hypercharts/demo/scripts/work.ts",
			language: "typescript",
			bytes: 120,
			text: [
				"// Old header comment",
				"export function work() {",
				"  // Old explanation",
				"  const limit = 3; // old inline",
				"  return limit;",
				"}",
			].join("\n"),
		};
		const afterSource: CodeSource = {
			path: ".hypercharts/demo/scripts/work.ts",
			language: "typescript",
			bytes: 150,
			text: [
				"// New header comment",
				"/* Multi-line",
				"   added comment */",
				"export function work() {",
				"  const limit = 40; // new inline",
				"  return limit;",
				"}",
			].join("\n"),
		};

		expect(changedLineCounts(beforeSource, afterSource)).toEqual({ added: 1, removed: 1 });
	});
});

describe("CodeDiffDialog hides comment diffs", () => {
	beforeEach(() => {
		Element.prototype.scrollIntoView = vi.fn();
		Object.defineProperty(window, "matchMedia", {
			writable: true,
			value: vi.fn(() => ({ matches: false, addEventListener: vi.fn(), removeEventListener: vi.fn() })),
		});
	});
	afterEach(cleanup);

	it("renders only the real code change and never shows comment diffs in Changes only or Full file", () => {
		const before: CodeSource = {
			path: "scripts/work.ts",
			language: "typescript",
			bytes: 100,
			text: [
				"// REMOVED_HEADER_COMMENT",
				"export function work() {",
				"  // REMOVED_BODY_COMMENT",
				"  const limit = 3; // OLD_INLINE_COMMENT",
				"  return limit;",
				"}",
			].join("\n"),
		};
		const after: CodeSource = {
			path: "scripts/work.ts",
			language: "typescript",
			bytes: 120,
			text: [
				"// ADDED_HEADER_COMMENT",
				"export function work() {",
				"  const limit = 40; // NEW_INLINE_COMMENT",
				"  /* ADDED_BLOCK_COMMENT */",
				"  return limit;",
				"}",
			].join("\n"),
		};

		render(
			createElement(
				HyperchartUiThemeProvider,
				null,
				createElement(CodeDiffDialog, {
					title: "scripts/work.ts · work",
					before,
					after,
					onClose: vi.fn(),
				}),
			),
		);

		const dialog = screen.getByRole("dialog");
		const assertNoComments = () => {
			expect(dialog.textContent).not.toContain("REMOVED_HEADER_COMMENT");
			expect(dialog.textContent).not.toContain("REMOVED_BODY_COMMENT");
			expect(dialog.textContent).not.toContain("OLD_INLINE_COMMENT");
			expect(dialog.textContent).not.toContain("ADDED_HEADER_COMMENT");
			expect(dialog.textContent).not.toContain("NEW_INLINE_COMMENT");
			expect(dialog.textContent).not.toContain("ADDED_BLOCK_COMMENT");
			const removed = [...dialog.querySelectorAll('[data-line="removed"]')].map((el) => el.textContent);
			const added = [...dialog.querySelectorAll('[data-line="added"]')].map((el) => el.textContent);
			expect(removed).toHaveLength(1);
			expect(added).toHaveLength(1);
			expect(removed[0]).toContain("const limit = 3;");
			expect(added[0]).toContain("const limit = 40;");
		};

		assertNoComments();
		fireEvent.click(screen.getByRole("button", { name: "Full file" }));
		assertNoComments();
	});
});
