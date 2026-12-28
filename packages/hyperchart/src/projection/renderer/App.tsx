import { FolderIcon } from "@heroicons/react/24/outline";
import { Fragment, useEffect, useMemo, useState } from "react";
import { scopeStackForState, visibleStateIdsForScope } from "../../react/components/inspector/helpers/scope.js";
import { HyperchartUiThemeProvider } from "../../react/support/HyperchartUiThemeProvider.js";
import { useMobile } from "../../react/support/useMobile.js";
import { ChartGraph, type DrawnCounts } from "./ChartGraph.js";
import { type ChartDiff, pathOf } from "./chart-diff.js";
import { DetailPanel, InspectorDetails } from "./DetailPanel.js";
import type { ColorMode, ComparisonMode, Pane } from "./host.js";
import { type ChartRuns, chartRuns } from "./runs.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { StatusBadge } from "./StatusBadge.js";

export interface AppProps {
	charts: ChartDiff[];
	comparing: boolean;
	mode: ComparisonMode;
	/** The side this frame shows, when the host gives each side a frame of its own. */
	pane?: Pane | undefined;
	colorMode: ColorMode;
	/** Height at the top that the host's own labels cover. */
	insetTop?: string | undefined;
	highlight: boolean;
	/** An item's extraction ID. */
	selectedId: string | null;
	onSelect: (id: string | null) => void;
	/** Lets the person switch modes; absent where the host's own controls do. */
	onMode?: ((mode: ComparisonMode) => void) | undefined;
	onDrawn: (counts: DrawnCounts) => void;
}

type Side = Pane | "union";

const MODES = [
	["diff", "Diff"],
	["side-by-side", "Side by side"],
] as const;

const SIDE_TITLES: Record<Pane, string> = { before: "Base", after: "Head" };

function chartOf(charts: ChartDiff[], id: string | null) {
	return charts.find(({ chart, nodes }) => chart.id === id || (id !== null && nodes.get(pathOf(id))?.item.id === id));
}

/** The Inspector's header, naming the chart, and its strip of runs, here of charts. */
function ChartHeader({
	charts,
	current,
	onChart,
}: {
	charts: ChartDiff[];
	current: ChartDiff;
	onChart: (chart: ChartDiff) => void;
}) {
	const { status } = current.chart;
	return (
		<>
			<header className="flex items-center gap-2 border-b border-[var(--border-primary)] px-4 py-2">
				<FolderIcon className="h-5 w-5 text-[var(--hc-blue-text)]" aria-hidden="true" />
				<span className="truncate text-sm font-semibold text-[var(--text-primary)]">{current.key}</span>
				{current.changeCount > 0 && <StatusBadge status={status === "unchanged" ? "modified" : status} />}
			</header>
			{charts.length > 1 && (
				<div
					className="flex shrink-0 gap-1 overflow-x-auto border-b border-[var(--border-primary)] px-3 py-2"
					role="tablist"
					aria-label="Charts"
				>
					{charts.map((chart) => (
						<button
							key={chart.key}
							type="button"
							role="tab"
							aria-selected={chart === current}
							onClick={() => onChart(chart)}
							className={`inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-[10px] ${chart === current ? "border-blue-500/60 bg-blue-500/10 text-[var(--hc-blue-text)]" : "border-[var(--border-secondary)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"}`}
						>
							{chart.key}
							{chart.changeCount > 0 && ` · ${chart.changeCount} changed`}
						</button>
					))}
				</div>
			)}
		</>
	);
}

function Breadcrumbs({ scope, onScope }: { scope: string[]; onScope: (scope: string[]) => void }) {
	const crumb = (label: string, target: string[]) => (
		<button
			type="button"
			onClick={() => onScope(target)}
			className={`rounded px-1.5 py-0.5 ${target.length === scope.length ? "text-[var(--text-primary)]" : "text-[var(--hc-blue-text)] hover:bg-blue-500/10"}`}
		>
			{label}
		</button>
	);
	return (
		<nav
			className="inline-flex shrink-0 items-center gap-1 rounded border border-[var(--border-secondary)] bg-[var(--bg-secondary)] px-1.5 py-1 text-[11px]"
			aria-label="Scope"
		>
			{crumb("root", [])}
			{scope.map((path, index) => (
				<Fragment key={path}>
					<span className="text-[var(--text-muted)]">/</span>
					{crumb(path.slice(path.lastIndexOf(".") + 1), scope.slice(0, index + 1))}
				</Fragment>
			))}
		</nav>
	);
}

function graphSides({ comparing, mode, pane }: AppProps): Side[] {
	if (!comparing) {
		return ["after"];
	}
	if (mode === "diff") {
		return ["union"];
	}
	return pane === undefined ? ["before", "after"] : [pane];
}

/** One side's graph, or a word on why there is none: the chart or the scope is only on the other. */
function GraphPane({
	side,
	titled,
	runs,
	...graph
}: Omit<Parameters<typeof ChartGraph>[0], "run"> & {
	side: Side;
	titled: boolean;
	runs: ChartRuns;
}) {
	const run = runs[side];
	const { chart, scopeId, onDrawn } = graph;
	const empty = run === undefined || visibleStateIdsForScope(run.states, { scopeId }).size === 0;
	return (
		<section className="relative min-w-0 flex-1 border-r border-[var(--border-primary)]" data-projections-content="">
			{titled && side !== "union" && (
				<h2 className="absolute left-3 top-3 z-10 rounded border border-[var(--border-secondary)] bg-[var(--bg-secondary)] px-1.5 py-1 text-[11px] text-[var(--text-primary)]">
					{SIDE_TITLES[side]}
				</h2>
			)}
			{empty ? (
				<EmptyPane onDrawn={onDrawn}>Not in this revision.</EmptyPane>
			) : (
				<ChartGraph key={`${chart.key}:${side}:${scopeId}`} run={run} {...graph} />
			)}
		</section>
	);
}

function EmptyPane({ children, onDrawn }: { children: string; onDrawn?: AppProps["onDrawn"] | undefined }) {
	useEffect(() => {
		onDrawn?.({ items: 0, changes: 0 });
	}, [onDrawn]);
	return <p className="p-6 text-xs text-[var(--text-muted)]">{children}</p>;
}

/** The Inspector's bar above the canvas: the view on the left, the scope, and what the colors mean. */
function CanvasToolbar({
	app,
	scope,
	onScope,
}: {
	app: AppProps;
	scope: string[];
	onScope: (scope: string[]) => void;
}) {
	return (
		<div className="flex shrink-0 items-center gap-2 overflow-x-auto border-b border-r border-[var(--border-primary)] px-3 py-2 text-xs">
			{app.onMode !== undefined && app.comparing && (
				<SegmentedControl options={MODES} value={app.mode} onChange={app.onMode} />
			)}
			<Breadcrumbs scope={scope} onScope={onScope} />
			{app.comparing && (
				<div className="ml-auto flex shrink-0 gap-1">
					<StatusBadge status="added" />
					<StatusBadge status="removed" />
					<StatusBadge status="modified" />
				</div>
			)}
		</div>
	);
}

function ChartView({ app, chart, selectedPath }: { app: AppProps; chart: ChartDiff; selectedPath: string | null }) {
	const runs = useMemo(() => chartRuns(chart), [chart]);
	const [scope, setScope] = useState<string[]>([]);
	const [shownSelection, setShownSelection] = useState<string | null>(null);
	if (shownSelection !== selectedPath) {
		// A selection from a list or the host may lie in another scope than the one on screen.
		setShownSelection(selectedPath);
		if (selectedPath !== null) {
			setScope(scopeStackForState(runs.union.states, selectedPath));
		}
	}

	const node = selectedPath === null ? undefined : chart.nodes.get(selectedPath);
	const navigate = (path: string | null) =>
		app.onSelect(path === null ? null : (chart.nodes.get(path)?.item.id ?? null));
	const openScope = (path: string) => {
		const inner = visibleStateIdsForScope(runs.union.states, { scopeId: path });
		if (inner.size > 0) {
			app.onSelect(null);
			setScope([...scopeStackForState(runs.union.states, path), path]);
		}
	};
	const isMobile = useMobile();
	const sides = graphSides(app);
	const ownFrame = app.comparing && app.mode !== "diff" && app.pane !== undefined;
	const details = { chart, runs, onNavigate: navigate, onOpenScope: openScope };

	const columns = isMobile
		? "grid-cols-1 grid-rows-[minmax(220px,45svh)_minmax(0,1fr)]"
		: "grid-cols-[minmax(0,1fr)_390px]";

	return (
		<div className={`relative min-h-0 flex-1 ${ownFrame ? "flex" : `grid ${columns}`}`}>
			<main className="flex min-h-0 min-w-0 flex-1 flex-col">
				<CanvasToolbar
					app={app}
					scope={scope}
					onScope={(next) => {
						app.onSelect(null);
						setScope(next);
					}}
				/>
				<div className="flex min-h-0 flex-1 bg-[var(--bg-primary)]">
					{sides.map((side) => (
						<GraphPane
							key={side}
							side={side}
							titled={sides.length > 1}
							chart={chart}
							runs={runs}
							scopeId={scope.at(-1) ?? null}
							selectedPath={selectedPath}
							highlight={app.highlight && app.comparing}
							onSelect={navigate}
							onOpenScope={openScope}
							onDrawn={side === sides.at(-1) ? app.onDrawn : undefined}
						/>
					))}
				</div>
			</main>
			{(!ownFrame || node !== undefined) && (
				<div
					className={`flex min-h-0 flex-col ${ownFrame ? "hcp-panel-over border-l border-[var(--border-primary)] bg-[var(--bg-secondary)]" : ""}`}
				>
					{app.comparing && !ownFrame ? (
						<DetailPanel key={node?.item.id ?? chart.key} node={node} {...details} />
					) : (
						<InspectorDetails side={app.pane ?? "after"} path={selectedPath} {...details} />
					)}
				</div>
			)}
		</div>
	);
}

function Charts(props: AppProps) {
	const { charts, selectedId, onSelect } = props;
	const [openKey, setOpenKey] = useState<string | null>(null);
	const [shownId, setShownId] = useState<string | null>(null);
	const selected = chartOf(charts, selectedId);
	if (shownId !== selectedId) {
		setShownId(selectedId);
		if (selected !== undefined) {
			setOpenKey(selected.key);
		}
	}
	const current =
		charts.find(({ key }) => key === openKey) ?? charts.find(({ changeCount }) => changeCount > 0) ?? charts[0];
	if (current === undefined) {
		return <EmptyPane onDrawn={props.onDrawn}>No Hyperchart charts.</EmptyPane>;
	}
	const selectedPath =
		selectedId !== null && selected === current && selectedId !== current.chart.id ? pathOf(selectedId) : null;
	return (
		<>
			<ChartHeader
				charts={charts}
				current={current}
				onChart={(chart) => {
					onSelect(null);
					setOpenKey(chart.key);
				}}
			/>
			<ChartView key={current.key} app={props} chart={current} selectedPath={selectedPath} />
		</>
	);
}

export function App(props: AppProps) {
	const { colorMode, insetTop } = props;
	return (
		<HyperchartUiThemeProvider theme={{ resolved: colorMode, themeName: colorMode }}>
			<div
				className="flex h-full flex-col overflow-hidden bg-[var(--bg-secondary)]"
				data-hyperchart-root=""
				data-theme={colorMode}
				style={insetTop === undefined ? undefined : { paddingTop: insetTop }}
			>
				<Charts {...props} />
			</div>
		</HyperchartUiThemeProvider>
	);
}
