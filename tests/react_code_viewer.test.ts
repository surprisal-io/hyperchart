/** @vitest-environment jsdom */
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { createElement } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { agent, chart, final, tsAction, tsImport } from "../packages/hyperchart/src/core/dsl.js";
import { hyperchartRunFromInspectResult } from "../packages/hyperchart/src/host/adapters.js";
import { inspectChartAst, normalizeChartConfig } from "../packages/hyperchart/src/index.js";
import { exportedLines } from "../packages/hyperchart/src/react/components/inspector/code/exported-lines.js";
import {
	type CodeSource,
	StateCodeContext,
} from "../packages/hyperchart/src/react/components/inspector/code/state-code.js";
import { HyperchartInspectorSidePanel } from "../packages/hyperchart/src/react/components/inspector/HyperchartInspectorSidePanel.js";

const REVIEW = `import { readFile } from "node:fs/promises";

export async function review(
  input,
) {
  const label = \`\${input.title}\`;
  return { type: "DONE", label };
}

export const other = 1;
`;

const called = (text: string, name: string, language = "typescript") => {
	const range = exportedLines(text, name, language);
	return range && text.split("\n").slice(range.first - 1, range.last);
};

describe("the lines of an export", () => {
	it("spans a function with its parameters and body", () => {
		expect(exportedLines(REVIEW, "review", "javascript")).toEqual({ first: 3, last: 8 });
		expect(called(REVIEW, "other")).toEqual(["export const other = 1;"]);
	});

	it("follows a renamed export and a default export", () => {
		expect(called("function run() {\n  go();\n}\nexport { run as start };\n", "start")).toEqual([
			"function run() {",
			"  go();",
			"}",
		]);
		expect(called("const a = 1;\nexport default () => {\n  a();\n};\n", "default")).toHaveLength(3);
	});

	it("reads Python, and finds nothing for an unknown name", () => {
		expect(called("import os\n\ndef run(x):\n    return x\n\ndef other():\n    pass\n", "run", "python")).toEqual([
			"def run(x):",
			"    return x",
		]);
		expect(exportedLines(REVIEW, "missing", "javascript")).toBeUndefined();
	});
});

describe("the code of a state in the Inspector's panel", () => {
	const scrollIntoView = vi.fn();
	beforeEach(() => {
		scrollIntoView.mockClear();
		HTMLElement.prototype.scrollIntoView = scrollIntoView;
	});
	afterEach(cleanup);

	const parsed = normalizeChartConfig(
		chart({
			kind: "chart",
			id: "code",
			initial: "write",
			states: {
				write: {
					kind: "state",
					action: agent("writer", { validation: { guard: tsImport("./check.mjs", "check") } }),
					transitions: { DONE: "review" },
				},
				review: { kind: "state", action: tsAction("./review.mjs", "review"), transitions: { DONE: "done" } },
				done: final(),
			},
		}),
	);
	if (!parsed.ok) {
		throw new Error("The test chart is invalid");
	}
	const run = hyperchartRunFromInspectResult(inspectChartAst(parsed.ast), {
		runId: "code",
		createdAt: 0,
		updatedAt: 0,
	});
	const source = (path: string, name: string, text?: string): CodeSource => ({
		path,
		export: name,
		language: "javascript",
		bytes: 300 * 1024,
		...(text !== undefined && { text }),
	});
	const code = new Map([
		["write", { action: [], guard: [source("charts/check.mjs", "check")] }],
		["review", { action: [source("charts/review.mjs", "review", REVIEW)], guard: [] }],
	]);
	const show = (stateId: string, provided = true) => {
		const panel = createElement(HyperchartInspectorSidePanel, { run, selectedStateId: stateId });
		return render(
			provided ? createElement(StateCodeContext.Provider, { value: (id: string) => code.get(id) }, panel) : panel,
		);
	};

	it("opens a module at the function the state calls, highlighted, and closes on Escape", () => {
		show("review");
		fireEvent.click(screen.getByRole("button", { name: /charts\/review\.mjs · review/ }));
		const dialog = screen.getByRole("dialog", { name: "charts/review.mjs · review" });
		const marked = [...dialog.querySelectorAll("[data-called]")].map((line) => line.textContent);
		expect(marked).toHaveLength(6);
		expect(marked[0]).toBe("3export async function review(");
		expect(scrollIntoView).toHaveBeenCalledTimes(1);
		const keyword = [...dialog.querySelectorAll("span")].find(({ textContent }) => textContent === "async");
		expect(keyword?.style.color).not.toBe("");
		fireEvent.keyDown(document, { key: "Escape" });
		expect(screen.queryByRole("dialog")).toBeNull();
	});

	it("says when a guard's file is too large to show", () => {
		show("write");
		fireEvent.click(screen.getByRole("button", { name: /charts\/check\.mjs/ }));
		expect(screen.getByRole("dialog").textContent).toContain("charts/check.mjs is 300 KB, too large to show here.");
	});

	it("offers nothing where the host has no sources", () => {
		show("review", false);
		expect(screen.queryByRole("button", { name: /review\.mjs/ })).toBeNull();
	});
});
