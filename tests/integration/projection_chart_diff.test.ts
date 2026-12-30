import { describe, expect, it } from "vitest";
import type { HyperchartExtraction } from "../../packages/hyperchart/src/projection/document.js";
import { extractHypercharts } from "../../packages/hyperchart/src/projection/extract.js";
import {
	type ChartDiff,
	diffCharts,
	edgeStatus,
	isCodeChanged,
	isNodeChanged,
	type ItemDiff,
} from "../../packages/hyperchart/src/projection/renderer/chart-diff.js";
import { changedLineCounts } from "../../packages/hyperchart/src/projection/renderer/CodeDiffView.js";
import { stateCodeOf } from "../../packages/hyperchart/src/projection/renderer/code-diff.js";
import { type ChangeStatus, itemSections } from "../../packages/hyperchart/src/projection/renderer/sections.js";
import { summaryCounts } from "../../packages/hyperchart/src/projection/renderer/summary.js";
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

const extract = (files: RevisionFiles) => extractHypercharts({ root: makeRevision(files) });

const REVIEW_STATE = /\t? {4}review: \{[\s\S]*?\n {4}\},\n/;
const REVIEW_MAP = `    collect: {
      kind: "state",
      action: tsAction("./scripts/collect.mjs", "collect", { reply: Finding }),
      transitions: { COLLECTED: "each" },
    },
    reviews: map({
      over: arg("tasks"),
      initial: "judge",
      states: {
        judge: {
          kind: "state",
          action: agent("judge", { task: t\`Judge \${item("reviews")}.\`, reply: Finding }),
          transitions: { JUDGED: "done" },
        },
        done: final(),
      },
      onDone: "collect",
    }),
`;

/** The sample with its review step replaced by a map of judges, as a second version of the chart. */
const RESTRUCTURED: RevisionFiles = {
	...SAMPLE,
	[SAMPLE_CHART]: (SAMPLE[SAMPLE_CHART] ?? "")
		.replace(REVIEW_STATE, () => REVIEW_MAP)
		.replace('WRITTEN: "review"', 'WRITTEN: "reviews"')
		.replace("CHART_VERSION = 1", "CHART_VERSION = 2")
		.replace("Write attempt", "Draft attempt"),
	".hypercharts/sample/scripts/collect.mjs": "export const collect = () => ({ type: 'COLLECTED' });\n",
	".hypercharts/sample/agents/judge.md": "---\nname: judge\n---\n\nJudge one finding.\n",
};

function onlyChart(before: HyperchartExtraction | undefined, after: HyperchartExtraction, comparing = true): ChartDiff {
	const [chart] = diffCharts(before, after, comparing);
	if (chart === undefined) {
		throw new Error("No chart to compare");
	}
	return chart;
}

const statesWith = (chart: ChartDiff, status: ChangeStatus) =>
	[...chart.nodes.values()]
		.filter((node) => node.status === status)
		.map(({ path }) => path)
		.sort();

const changedSections = (item: ItemDiff | undefined) =>
	itemSections(item?.before, item?.after)
		.filter(({ status }) => status !== "unchanged")
		.map(({ title }) => title);

const before = await extract(SAMPLE);
const after = await extract(RESTRUCTURED);

describe("a restructured chart", () => {
	const chart = onlyChart(before, after);

	it("pairs the states of both versions", () => {
		expect(statesWith(chart, "removed")).toEqual(["review"]);
		expect(statesWith(chart, "added")).toEqual(["collect", "reviews", "reviews.done", "reviews.judge"]);
		expect(statesWith(chart, "modified")).toEqual(["write"]);
		expect(chart.nodes.get("reviews")?.changedInside).toBe(2);
	});

	it("names what changed in the chart, a state and the agents", () => {
		expect(changedSections(chart.chart)).toEqual(["Chart constants"]);
		expect(changedSections(chart.nodes.get("write")?.item)).toEqual(["Task prompt"]);
		expect(chart.agents.filter(({ status }) => status === "added").map(({ label }) => label)).toEqual(["judge"]);
	});

	it("draws a rewired transition as a removed and an added edge", () => {
		const write = chart.nodes.get("write");
		expect(write?.transitions).toMatchObject([
			{ event: "WRITTEN", status: "modified", before: { target: "review" }, after: { target: "reviews" } },
		]);
		expect(edgeStatus(write, "review")).toBe("removed");
		expect(edgeStatus(write, "reviews")).toBe("added");
		expect(edgeStatus(chart.nodes.get("each"), "note")).toBe("unchanged");
	});

	it("merges both sides into one picture, removed states in their old place", () => {
		const order = chart.union.states.map(({ id }) => id);
		expect(new Set(order).size).toBe(order.length);
		expect(order.indexOf("review")).toBe(order.indexOf("write") + 1);
		const targets = chart.union.states.find(({ id }) => id === "write")?.transitions?.map(({ target }) => target);
		expect(targets).toEqual(["reviews", "review"]);
	});

	it("reports the counts the host checks against its own", () => {
		const counts = Object.fromEntries(
			summaryCounts(before, after, true).map(({ kind, count, added, removed, modified }) => [
				kind,
				[count, added, removed, modified],
			]),
		);
		expect(counts).toMatchObject({
			chart: [1, undefined, undefined, 1],
			agent: [2, 1, undefined, undefined],
			script: [3, 1, 1, undefined],
		});
	});
});

describe("documents without a comparison", () => {
	it("shows one extraction with nothing changed, and its code", () => {
		const chart = onlyChart(undefined, after, false);
		expect(chart.changeCount).toBe(0);
		expect([...chart.nodes.values()].filter(isNodeChanged)).toEqual([]);
		expect(stateCodeOf(chart.nodes.get("collect")?.code ?? [], "after").action).toMatchObject([
			{ path: ".hypercharts/sample/scripts/collect.mjs", export: "collect" },
		]);
	});

	it("shows a chart only one side has as added or removed", () => {
		const empty: HyperchartExtraction = {
			protocolVersion: 0,
			schema: "graph/v0",
			presence: "absent",
			entities: [],
			relationships: [],
		};
		const added = onlyChart(empty, after);
		expect(added.chart.status).toBe("added");
		expect(added.before).toBeUndefined();
		const removed = onlyChart(before, empty);
		expect(removed.chart.status).toBe("removed");
		expect(removed.nodes.get("each.publish")?.code).toMatchObject([{ status: "removed" }]);
	});
});

describe("effects on states written as before", () => {
	it("points a state to its agent's edited definition", async () => {
		const edited = await extract(sampleWith(".hypercharts/sample/agents/writer.md", "one finding", "two findings"));
		const chart = onlyChart(before, edited);
		expect(chart.nodes.get("write")).toMatchObject({ status: "unchanged", changedAgent: { label: "writer" } });
		expect(chart.changeCount).toBe(1);
	});

	it.each([
		["an action's module", REVIEW_SCRIPT, "LIMIT = 3", "LIMIT = 4", "review", "action"],
		["a guard's module", CHECK_GUARD, '"WRITTEN"', '"DRAFTED"', "write", "guard"],
		["a script in a map", PUBLISH_SCRIPT, "published", "sent", "each.publish", "action"],
	])("marks the state that runs %s when only that file changed", async (_, file, from, to, state, role) => {
		const chart = onlyChart(before, await extract(sampleWith(file, from, to)));
		const changed = [...chart.nodes.values()].filter(isCodeChanged);
		expect(changed).toMatchObject([
			{ path: state, status: "unchanged", code: [{ role, status: "modified", before: { path: file } }] },
		]);
		expect(chart.changeCount).toBe(1);
		expect(chart.nodes.get("each")?.changedInside).toBe(state.startsWith("each.") ? 1 : 0);
	});

	it("ignores comment-only edits in scripts and reports only real changes when mixed", async () => {
		const commentedOnly = await extract({
			...sampleWith(REVIEW_SCRIPT, "const LIMIT = 3;", "// Header note\nconst LIMIT = 3; // inline"),
			[PUBLISH_SCRIPT]: (SAMPLE[PUBLISH_SCRIPT] ?? "").replace('echo "published"', '# note\necho "published"'),
		});
		const noChangeChart = onlyChart(before, commentedOnly);
		expect(noChangeChart.changeCount).toBe(0);
		expect([...noChangeChart.nodes.values()].filter(isCodeChanged)).toEqual([]);
		expect(noChangeChart.nodes.get("each")?.changedInside).toBe(0);
		expect(summaryCounts(before, commentedOnly, true).find((item) => item.kind === "script")?.modified).toBeUndefined();

		const mixed = await extract(
			sampleWith(
				REVIEW_SCRIPT,
				"const LIMIT = 3;",
				"// Added comment\n/* Block comment */\nconst LIMIT = 40; // inline comment",
			),
		);
		const mixedChart = onlyChart(before, mixed);
		expect(mixedChart.changeCount).toBe(1);
		const reviewNode = mixedChart.nodes.get("review");
		expect(reviewNode && isCodeChanged(reviewNode)).toBe(true);
		const [codeDiff] = reviewNode?.code ?? [];
		expect(codeDiff?.before && codeDiff?.after && changedLineCounts(codeDiff.before, codeDiff.after)).toEqual({
			added: 1,
			removed: 1,
		});
	});

	it("compares a state's code with that of the file it moved to", async () => {
		const moved = sampleWith(SAMPLE_CHART, "./scripts/review.mjs", "./scripts/judge.mjs");
		const same = await extract({ ...moved, ".hypercharts/sample/scripts/judge.mjs": SAMPLE[REVIEW_SCRIPT] ?? "" });
		const [code] = onlyChart(before, same).nodes.get("review")?.code ?? [];
		expect(code).toMatchObject({
			status: "unchanged",
			before: { path: REVIEW_SCRIPT },
			after: { path: ".hypercharts/sample/scripts/judge.mjs" },
		});
	});
});
