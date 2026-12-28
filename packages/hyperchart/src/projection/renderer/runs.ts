import { hyperchartRunFromInspectResult } from "../../host/index.js";
import type { HyperchartRunInfo } from "../../host/index.js";
import type { ChartDiff } from "./chart-diff.js";

/** The Inspector's view models of a chart: each side, and both merged into one picture. */
export interface ChartRuns {
	before?: HyperchartRunInfo;
	after?: HyperchartRunInfo;
	union: HyperchartRunInfo;
}

export function chartRuns(chart: ChartDiff): ChartRuns {
	const run = (side: keyof ChartRuns) => {
		const inspection = chart[side];
		return (
			inspection &&
			hyperchartRunFromInspectResult(inspection, {
				runId: `${chart.key}:${side}`,
				createdAt: 0,
				updatedAt: 0,
			})
		);
	};
	const before = run("before");
	const after = run("after");
	return {
		...(before && { before }),
		...(after && { after }),
		union: run("union") as HyperchartRunInfo,
	};
}
