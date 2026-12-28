import type { Meta, StoryObj } from "@storybook/react-vite";
import { useState } from "react";
import { expect, userEvent, within } from "storybook/test";
import { z } from "zod";
import { agent, artifact, artifactOf, chart, final, item, key, map, t, tsAction } from "../../core/dsl.js";
import { inspectChartAst } from "../../core/inspect_ast.js";
import { normalizeChartConfig } from "../../core/normalize.js";
import type { ChartCst } from "../../core/types.js";
import { chartItems } from "../../projection/chart-document.js";
import type { HyperchartExtraction, ProjectionCode } from "../../projection/document.js";
import { App } from "../../projection/renderer/App.js";
import { diffCharts } from "../../projection/renderer/chart-diff.js";
import type { ColorMode, ComparisonMode } from "../../projection/renderer/host.js";
import "../../projection/renderer/styles.css";

const CHART_KEY = "candidate-review";

const PUBLISH_BEFORE = `export async function publishBatch(params) {
  const accepted = params.ITEMS.filter((item) => item.score >= 0.7);
  return {
    type: "PUBLISHED",
    output: { count: accepted.length },
  };
}
`;

const PUBLISH_AFTER = `export async function publishBatch(params) {
  const accepted = params.ITEMS.filter(
    (item) => item.verdict === "approved" && item.confidence >= 0.8,
  );
  if (accepted.length === 0) {
    throw new Error("No candidates passed review");
  }
  return {
    type: "PUBLISHED",
    output: { count: accepted.length, titles: accepted.map((item) => item.title) },
  };
}
`;

const PREPARE_SOURCE = `export async function prepareReview(params) {
  return {
    type: "READY",
    output: { total: params.ITEMS.length },
  };
}
`;

const beforeChart = chart({
	kind: "chart",
	id: CHART_KEY,
	initial: "draft",
	states: {
		draft: {
			kind: "state",
			action: agent("drafter", {
				task: t`Draft candidate proposals and score each one from 0 to 1.`,
				artifacts: {
					batch: artifact(
						"artifacts/batch.json",
						z.object({
							items: z.array(z.object({ title: z.string(), score: z.number() })),
						}),
					),
				},
			}),
			transitions: { DRAFTED: "check_batch" },
		},
		check_batch: {
			kind: "state",
			action: tsAction("./scripts/check.mjs", "checkBatch", {
				env: { ITEMS: artifactOf("draft", { artifact: "batch", select: "items" }) },
			}),
			transitions: { CHECKED: "publish" },
		},
		publish: {
			kind: "state",
			action: tsAction("./scripts/publish.mjs", "publishBatch", {
				env: { ITEMS: artifactOf("draft", { artifact: "batch", select: "items" }) },
			}),
			transitions: { PUBLISHED: "done" },
		},
		done: final(),
	},
});

const afterChart = chart({
	kind: "chart",
	id: CHART_KEY,
	initial: "draft",
	states: {
		draft: {
			kind: "state",
			action: agent("drafter", {
				task: t`Draft candidate proposals with a short review rubric instead of a numeric score.`,
				artifacts: {
					batch: artifact(
						"artifacts/batch.json",
						z.object({
							items: z.array(z.object({ title: z.string(), rubric: z.string() })),
						}),
					),
				},
			}),
			transitions: { DRAFTED: "prepare_review" },
		},
		prepare_review: {
			kind: "state",
			action: tsAction("./scripts/prepare.mjs", "prepareReview", {
				env: { ITEMS: artifactOf("draft", { artifact: "batch", select: "items" }) },
			}),
			transitions: { READY: "reviews" },
		},
		reviews: map({
			over: artifactOf("draft", { artifact: "batch", select: "items" }),
			concurrency: 3,
			initial: "evaluate",
			states: {
				evaluate: {
					kind: "state",
					action: agent("reviewer", {
						task: t`Review candidate ${key("reviews")}: ${item("reviews", "title")} (${item("reviews", "rubric")}).`,
					}),
					transitions: { REVIEWED: "reviewed" },
				},
				reviewed: final(),
			},
			onDone: "publish",
		}),
		publish: {
			kind: "state",
			action: tsAction("./scripts/publish.mjs", "publishBatch", {
				env: { ITEMS: artifactOf("draft", { artifact: "batch", select: "items" }) },
			}),
			transitions: { PUBLISHED: "done" },
		},
		done: final(),
	},
});

function extractionOf(definition: ChartCst, version: number, code: ProjectionCode): HyperchartExtraction {
	const parsed = normalizeChartConfig(definition);
	if (!parsed.ok) {
		throw new Error(parsed.diagnostics.map(({ message }) => message).join("\n"));
	}
	const inspected = inspectChartAst(parsed.ast);
	const { entities, relationships } = chartItems({
		key: CHART_KEY,
		file: `.hypercharts/${CHART_KEY}/chart.ts`,
		source: "",
		exportName: "default",
		constants: { CHART_VERSION: version },
		ast: parsed.ast,
		inspected,
	});
	return {
		protocolVersion: 0,
		schema: "graph/v0",
		presence: "present",
		entities,
		relationships,
		metadata: {
			charts: { [CHART_KEY]: inspected },
			code,
		},
	};
}

const beforeExtraction = extractionOf(beforeChart, 1, {
	files: {
		".hypercharts/candidate-review/scripts/publish.mjs": {
			language: "javascript",
			bytes: PUBLISH_BEFORE.length,
			sha256: "before-publish",
			text: PUBLISH_BEFORE,
		},
	},
	states: {
		[CHART_KEY]: {
			publish: {
				action: [{ path: ".hypercharts/candidate-review/scripts/publish.mjs", export: "publishBatch" }],
			},
		},
	},
});

const afterExtraction = extractionOf(afterChart, 2, {
	files: {
		".hypercharts/candidate-review/scripts/prepare.mjs": {
			language: "javascript",
			bytes: PREPARE_SOURCE.length,
			sha256: "after-prepare",
			text: PREPARE_SOURCE,
		},
		".hypercharts/candidate-review/scripts/publish.mjs": {
			language: "javascript",
			bytes: PUBLISH_AFTER.length,
			sha256: "after-publish",
			text: PUBLISH_AFTER,
		},
	},
	states: {
		[CHART_KEY]: {
			prepare_review: {
				action: [{ path: ".hypercharts/candidate-review/scripts/prepare.mjs", export: "prepareReview" }],
			},
			publish: {
				action: [{ path: ".hypercharts/candidate-review/scripts/publish.mjs", export: "publishBatch" }],
			},
		},
	},
});

const charts = diffCharts(beforeExtraction, afterExtraction, true);

function ProjectionDiffHarness({
	initialMode = "diff",
	initialSelected = `state:${CHART_KEY}/draft`,
	colorMode = "dark",
}: {
	initialMode?: ComparisonMode;
	initialSelected?: string | null;
	colorMode?: ColorMode;
}) {
	const [mode, setMode] = useState<ComparisonMode>(initialMode);
	const [selectedId, setSelectedId] = useState<string | null>(initialSelected);
	return (
		<div className="h-[720px] w-full overflow-hidden rounded-lg border border-[var(--border-primary)]">
			<App
				charts={charts}
				comparing={true}
				mode={mode}
				colorMode={colorMode}
				highlight={true}
				selectedId={selectedId}
				onSelect={setSelectedId}
				onMode={setMode}
				onDrawn={() => {}}
			/>
		</div>
	);
}

const meta = {
	title: "Hyperchart/Inspector/Projection Diff",
	component: ProjectionDiffHarness,
	parameters: {
		layout: "fullscreen",
		controls: { disable: true },
	},
} satisfies Meta<typeof ProjectionDiffHarness>;

export default meta;
type Story = StoryObj<typeof meta>;

/** Unified diff graph with a modified state selected, showing prompt, schema, and transition diffs. */
export const DiffView: Story = {};

/** Light theme side-by-side comparison of Base and Head charts. */
export const SideBySideLight: Story = {
	args: {
		initialMode: "side-by-side",
		colorMode: "light",
	},
};

/** State whose action script changed, with the syntax-highlighted code diff dialog open. */
export const ScriptCodeDiff: Story = {
	args: {
		initialSelected: `state:${CHART_KEY}/publish`,
	},
	play: async ({ canvasElement }) => {
		const page = within(canvasElement.ownerDocument.body);
		const btn = await page.findByRole("button", { name: /publish\.mjs\s*·\s*publishBatch/ });
		await userEvent.click(btn);
		await expect(await page.findByRole("dialog", { name: /publishBatch/ })).toBeVisible();
	},
};

/** Double-clicking an added map container drills into its nested states. */
export const MapDrillDown: Story = {
	args: {
		initialSelected: `state:${CHART_KEY}/reviews`,
	},
	play: async ({ canvasElement }) => {
		const page = within(canvasElement);
		await page.findByText("reviews");
		const mapNode = canvasElement.querySelector<HTMLElement>('.react-flow__node[data-id="reviews"]');
		if (mapNode === null) {
			throw new Error("Expected reviews node in React Flow graph");
		}
		await userEvent.dblClick(mapNode);
		await expect(await page.findByRole("button", { name: "reviews" })).toBeVisible();
	},
};
