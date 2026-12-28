import type { Meta, StoryObj } from "@storybook/react-vite";
import { expect, userEvent, within } from "storybook/test";
import { chart, final, tsAction } from "../../core/dsl.js";
import { inspectChartAst } from "../../core/inspect_ast.js";
import { normalizeChartConfig } from "../../core/normalize.js";
import { hyperchartRunFromInspectResult } from "../../host/index.js";
import { type StateCode, StateCodeContext } from "../components/inspector/code/state-code.js";
import scoreModule from "../fixtures/code/score.mjs?raw";
import { HyperchartInspectorSidePanel } from "../HyperchartInspectorDialog.js";

const parsed = normalizeChartConfig(
	chart({
		kind: "chart",
		id: "candidate-scoring",
		initial: "score",
		states: {
			score: {
				kind: "state",
				action: tsAction("./score.mjs", "scoreCandidate", { env: { RATINGS: "artifacts/ratings.json" } }),
				transitions: { PASSED: "done", REJECTED: "done" },
			},
			done: final(),
		},
	}),
);
if (!parsed.ok) {
	throw new Error(parsed.diagnostics.map(({ message }) => message).join("\n"));
}
const run = hyperchartRunFromInspectResult(inspectChartAst(parsed.ast), {
	runId: "inspect:candidate-scoring",
	createdAt: 0,
	updatedAt: 0,
});

const code: StateCode = {
	action: [
		{
			path: "charts/score.mjs",
			export: "scoreCandidate",
			language: "javascript",
			bytes: scoreModule.length,
			text: scoreModule,
		},
	],
	guard: [],
};

const meta = {
	title: "Hyperchart/Inspector/State Details/Code",
	render: () => (
		<StateCodeContext.Provider value={(stateId) => (stateId === "score" ? code : undefined)}>
			<div className="w-[430px]">
				<HyperchartInspectorSidePanel run={run} selectedStateId="score" />
			</div>
		</StateCodeContext.Provider>
	),
	parameters: { controls: { disable: true } },
} satisfies Meta;
export default meta;
type Story = StoryObj<typeof meta>;

/** A host that has the sources names the file of a function action; the name opens it. */
export const FunctionSource: Story = {};

/** The module opens at the function the state calls. */
export const FunctionSourceOpen: Story = {
	play: async ({ canvasElement }) => {
		const page = within(canvasElement.ownerDocument.body);
		await userEvent.click(page.getByRole("button", { name: /score\.mjs\s*·\s*scoreCandidate/ }));
		await expect(await page.findByRole("dialog", { name: /scoreCandidate/ })).toBeVisible();
	},
};
