import type { ReactNode } from "react";
import { hyperchartStatusClasses } from "../../react/hyperchart-display.js";
import { isCodeChanged, type NodeDiff } from "./chart-diff.js";
import type { ChangeStatus } from "./sections.js";

const LABELS: Record<ChangeStatus, string> = {
	added: "Added",
	removed: "Removed",
	modified: "Modified",
	unchanged: "Unchanged",
};

/** The Inspector's run status in whose colors each kind of change is shown. */
const COLORED_AS: Record<ChangeStatus, string> = {
	added: "done",
	removed: "failed",
	modified: "waiting",
	unchanged: "pending",
};

/** The Inspector's status chip, saying how something changed. */
export function StatusBadge({ status, children = LABELS[status] }: { status: ChangeStatus; children?: ReactNode }) {
	return (
		<span className="inline-flex shrink-0 rounded bg-[var(--bg-secondary)]">
			<span
				className={`inline-flex items-center rounded border px-1.5 py-0.5 text-[9px] font-semibold uppercase tracking-wide ${hyperchartStatusClasses(COLORED_AS[status])}`}
			>
				{children}
			</span>
		</span>
	);
}

/** How a node changed; one that is written as before but runs changed code says so. */
export function NodeStatusBadge({ node }: { node: NodeDiff }) {
	return node.status === "unchanged" && isCodeChanged(node) ? (
		<StatusBadge status="modified">Script changed</StatusBadge>
	) : (
		<StatusBadge status={node.status} />
	);
}
