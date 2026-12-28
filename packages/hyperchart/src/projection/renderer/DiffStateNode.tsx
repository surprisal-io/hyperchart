import type { NodeProps } from "@xyflow/react";
import { HyperchartStateGraphNode } from "../../react/components/inspector/graph/HyperchartStateGraphNode.js";
import type { StateNode } from "../../react/components/inspector/types.js";
import { isCodeChanged, type NodeDiff } from "./chart-diff.js";
import { StatusBadge } from "./StatusBadge.js";

export type DiffNode = StateNode & { data: { diff?: NodeDiff | undefined } };

/** The Inspector's own state card, with its change marked on the border. */
export function DiffStateNode(props: NodeProps<DiffNode>) {
	const { diff } = props.data;
	const status = diff?.status ?? "unchanged";
	const inside = diff?.changedInside ?? 0;
	const agentChanged = status === "unchanged" && diff?.changedAgent !== undefined;
	const codeChanged = status === "unchanged" && diff !== undefined && isCodeChanged(diff);
	return (
		<div
			className="hcp-node relative"
			data-entity-id={diff?.item.id}
			data-status={status}
			data-touched={inside > 0 || agentChanged || codeChanged ? "" : undefined}
			data-projections-selected={props.selected || undefined}
		>
			<HyperchartStateGraphNode {...props} />
			{status !== "unchanged" && (
				<div className="hcp-node-badge pointer-events-none absolute right-3 flex">
					<StatusBadge status={status} />
				</div>
			)}
			{/* Where the card would show a duration, which a definition never has. */}
			<div className="hcp-node-inside pointer-events-none absolute bottom-2 right-3 flex gap-1">
				{inside > 0 && <StatusBadge status="modified">{inside} changed inside</StatusBadge>}
				{agentChanged && <StatusBadge status="modified">Agent changed</StatusBadge>}
				{codeChanged && <StatusBadge status="modified">Script changed</StatusBadge>}
			</div>
		</div>
	);
}
