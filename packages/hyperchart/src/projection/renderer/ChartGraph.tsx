import {
	Controls,
	type Edge,
	MarkerType,
	MiniMap,
	type Node,
	ReactFlow,
	ReactFlowProvider,
	useReactFlow,
	useStoreApi,
} from "@xyflow/react";
import { useEffect, useMemo, useState } from "react";
import { nodeMiniMapColor, useGraphLayout } from "../../react/components/inspector/graph/graphModel.js";
import { HyperchartTransitionEdge } from "../../react/components/inspector/graph/HyperchartTransitionEdge.js";
import { visibleStateIdsForScope } from "../../react/components/inspector/helpers/scope.js";
import { useHyperchartTheme } from "../../react/support/theme-context.js";
import { useMobile } from "../../react/support/useMobile.js";
import type { HyperchartRunInfo } from "../../react/types.js";
import { type ChartDiff, edgeStatus, isCodeChanged, type NodeDiff } from "./chart-diff.js";
import { type DiffNode, DiffStateNode } from "./DiffStateNode.js";
import { afterFrames } from "./frames.js";
import type { ChangeStatus } from "./sections.js";

export interface DrawnCounts {
	items: number;
	changes: number;
}

export interface ChartGraphProps {
	chart: ChartDiff;
	run: HyperchartRunInfo;
	scopeId: string | null;
	selectedPath: string | null;
	/** Whether changes are marked at all; a host turns this off for a plain picture. */
	highlight: boolean;
	onSelect: (path: string | null) => void;
	onOpenScope: (path: string) => void;
	/** Called once the graph is laid out and painted, with what it draws. */
	onDrawn?: ((counts: DrawnCounts) => void) | undefined;
}

const nodeTypes = { hyperchartState: DiffStateNode };
const edgeTypes = { transition: HyperchartTransitionEdge };
/** The layout runs in an unobservable promise; past this the fallback positions are the picture. */
const LAYOUT_DEADLINE_MS = 5_000;

type VisibleChange = Exclude<ChangeStatus, "unchanged">;

const CHANGE_COLORS: Record<VisibleChange, string> = {
	added: "var(--hcp-added)",
	removed: "var(--hcp-removed)",
	modified: "var(--hcp-modified)",
};

/** The Inspector draws the overview map only for graphs larger than this. */
const MINIMAP_FROM_NODES = 8;

const SMALLEST_OPENING_ZOOM = 0.3;
/** Frames after which the opening fit has been applied, so a selection is judged against it. */
const FRAMES_TO_SELECTION = 3;
/** Frames until the fitted view is on screen: the fit, the selection's move and the paint. */
const FRAMES_TO_FITTED_PAINT = 6;

/** Colors a changed edge; any other stays as the Inspector draws it. */
function markEdge(edge: Edge, status: ChangeStatus): Edge {
	if (status === "unchanged") {
		return edge;
	}
	const color = CHANGE_COLORS[status];
	return {
		...edge,
		markerEnd: { type: MarkerType.ArrowClosed, color, width: 12, height: 12 },
		style: {
			...edge.style,
			stroke: color,
			strokeWidth: 1.6,
			opacity: 1,
			...(status === "removed" && { strokeDasharray: "6 4" }),
		},
		zIndex: 1,
	};
}

function useLayoutSettled(edges: Edge[]): boolean {
	const routed = edges.length === 0 || edges.some((edge) => edge.data?.points !== undefined);
	const [expired, setExpired] = useState(false);
	useEffect(() => {
		if (routed) {
			return;
		}
		const timer = window.setTimeout(() => setExpired(true), LAYOUT_DEADLINE_MS);
		return () => window.clearTimeout(timer);
	}, [routed]);
	return routed || expired;
}

/** How a node counts as changed: itself, or for what it holds or runs. */
function visibleChange(diff: NodeDiff | undefined): VisibleChange | undefined {
	if (diff === undefined) {
		return undefined;
	}
	if (diff.status !== "unchanged") {
		return diff.status;
	}
	return diff.changedInside > 0 || diff.changedAgent !== undefined || isCodeChanged(diff) ? "modified" : undefined;
}

function miniMapColor(node: Node): string {
	const change = visibleChange((node as DiffNode).data.diff);
	return change === undefined ? nodeMiniMapColor(node) : CHANGE_COLORS[change];
}

function Graph({ chart, run, scopeId, selectedPath, highlight, onSelect, onOpenScope, onDrawn }: ChartGraphProps) {
	const flow = useReactFlow();
	const store = useStoreApi();
	const isMobile = useMobile();
	const { resolved } = useHyperchartTheme();
	const visibleIds = useMemo(() => visibleStateIdsForScope(run.states, { scopeId }), [run, scopeId]);
	const layout = useGraphLayout(run, visibleIds);
	const settled = useLayoutSettled(layout.edges);
	const nodes = useMemo(
		() =>
			layout.nodes.map(
				(node): DiffNode => ({
					...node,
					selected: node.id === selectedPath,
					data: {
						...node.data,
						diff: highlight ? chart.nodes.get(node.id) : undefined,
					},
				}),
			),
		[layout.nodes, selectedPath, highlight, chart],
	);
	const edges = useMemo(
		() =>
			layout.edges.map((edge) =>
				markEdge(edge, highlight ? edgeStatus(chart.nodes.get(edge.source), edge.target) : "unchanged"),
			),
		[layout.edges, highlight, chart],
	);

	const changedIds = useMemo(
		() => layout.nodes.map((node) => node.id).filter((path) => visibleChange(chart.nodes.get(path)) !== undefined),
		[layout.nodes, chart],
	);
	// Fitted when the layout is final, to the changes when there are any; afterwards the view is the
	// person's own.
	useEffect(() => {
		if (!settled) {
			return;
		}
		return afterFrames(1, () => {
			const { width, height } = store.getState();
			const first = changedIds[0];
			const bounds = flow.getNodesBounds(changedIds);
			const zoom = Math.min(width / bounds.width, height / bounds.height);
			if (first !== undefined && zoom < SMALLEST_OPENING_ZOOM) {
				// Changes too far apart to read in one view: open on the first, at a readable size.
				flow.fitView({ nodes: [{ id: first }], minZoom: 0.6, maxZoom: 0.6 });
				return;
			}
			flow.fitView({
				padding: 0.12,
				minZoom: SMALLEST_OPENING_ZOOM,
				maxZoom: 1,
				...(first !== undefined && {
					nodes: changedIds.map((id) => ({ id })),
				}),
			});
		});
	}, [settled, flow, store, changedIds]);

	// Brings a state chosen in the panel or by the host into view, without changing the zoom.
	useEffect(() => {
		if (!settled || selectedPath === null) {
			return;
		}
		return afterFrames(FRAMES_TO_SELECTION, () => {
			const { width, height } = store.getState();
			const { x, y, zoom } = flow.getViewport();
			const node = flow.getNodesBounds([selectedPath]);
			const left = node.x * zoom + x;
			const top = node.y * zoom + y;
			const visible = left >= 0 && top >= 0 && left + node.width * zoom <= width && top + node.height * zoom <= height;
			if (!visible) {
				flow.setCenter(node.x + node.width / 2, node.y + node.height / 2, {
					zoom,
				});
			}
		});
	}, [settled, selectedPath, flow, store]);

	useEffect(() => {
		if (!settled || onDrawn === undefined) {
			return;
		}
		return afterFrames(FRAMES_TO_FITTED_PAINT, () =>
			onDrawn({
				items: visibleIds.size,
				changes: highlight ? changedIds.length : 0,
			}),
		);
	}, [settled, onDrawn, visibleIds, highlight, changedIds]);

	return (
		<ReactFlow
			nodes={nodes}
			edges={edges}
			nodeTypes={nodeTypes}
			edgeTypes={edgeTypes}
			minZoom={0.12}
			maxZoom={1.6}
			nodesDraggable={false}
			nodesConnectable={false}
			// The canvas's own double-click zoom would swallow the one that opens a scope.
			zoomOnDoubleClick={false}
			onNodeClick={(_, node) => onSelect(node.id)}
			onNodeDoubleClick={(_, node) => onOpenScope(node.id)}
			onPaneClick={() => onSelect(null)}
		>
			<Controls position="bottom-left" />
			{!isMobile && nodes.length > MINIMAP_FROM_NODES && (
				<MiniMap
					pannable
					zoomable
					nodeColor={miniMapColor}
					maskColor={resolved === "light" ? "rgba(0, 0, 0, 0.14)" : "rgba(0, 0, 0, 0.45)"}
					bgColor={resolved === "light" ? "#f0f0f0" : "#1e1e1e"}
					style={{ width: 148, height: 96 }}
				/>
			)}
		</ReactFlow>
	);
}

/** One scope of a chart, laid out and drawn as in the Inspector's Structure canvas. */
export function ChartGraph(props: ChartGraphProps) {
	return (
		<ReactFlowProvider>
			<Graph {...props} />
		</ReactFlowProvider>
	);
}
