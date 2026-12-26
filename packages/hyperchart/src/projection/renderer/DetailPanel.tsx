import { ArrowLeftIcon, ArrowTopRightOnSquareIcon, FolderIcon, UserCircleIcon } from "@heroicons/react/24/outline";
import { useCallback, useState } from "react";
import { StateCodeContext } from "../../react/components/inspector/code/state-code.js";
import { HyperchartInspectorSidePanel } from "../../react/components/inspector/HyperchartInspectorSidePanel.js";
import { visibleStateIdsForScope } from "../../react/components/inspector/helpers/scope.js";
import { stateDisplayName, stateKindMeta } from "../../react/components/inspector/helpers/state.js";
import { Section as InspectorSection } from "../../react/components/inspector/ui/Section.js";
import type { HyperchartStateInfo } from "../../react/types.js";
import { CodeChanges } from "./CodeChanges.js";
import { type ChartDiff, type ItemDiff, isCodeChanged, isNodeChanged, type NodeDiff } from "./chart-diff.js";
import { stateCodeOf } from "./code-diff.js";
import type { ChartRuns } from "./runs.js";
import { DiffSection, SectionList, TransitionList } from "./SectionList.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { NodeStatusBadge } from "./StatusBadge.js";
import { type ChangeStatus, itemSections } from "./sections.js";

type Tab = "changes" | "before" | "after";

const TAB_LABELS: Record<Tab, string> = {
	changes: "Changes",
	before: "Base",
	after: "Head",
};

export interface PanelProps {
	chart: ChartDiff;
	runs: ChartRuns;
	onNavigate: (path: string | null) => void;
	onOpenScope: (path: string) => void;
}

function AgentDiff({ agent, open }: { agent: ItemDiff; open: boolean }) {
	return (
		<DiffSection title={`Agent definition @${agent.label}`} icon={UserCircleIcon} status={agent.status} open={open}>
			<SectionList sections={itemSections(agent.before, agent.after)} />
		</DiffSection>
	);
}

/** The card the Inspector opens a state's details with. */
function StateCard({
	state,
	node,
	onOpenScope,
}: {
	state: HyperchartStateInfo;
	node: NodeDiff;
	onOpenScope: (() => void) | undefined;
}) {
	const kind = stateKindMeta(state);
	const name = stateDisplayName(state);
	return (
		<div className="rounded-xl border border-[var(--border-primary)] bg-[var(--bg-primary)] p-3">
			<div className="flex items-start justify-between gap-3">
				<div className="min-w-0">
					<div className="truncate font-mono text-sm text-[var(--text-primary)]" title={state.id}>
						{name}
					</div>
					{name !== state.id && (
						<div className="mt-0.5 truncate font-mono text-[10px] text-[var(--text-muted)]" title={state.id}>
							{state.id}
						</div>
					)}
					<div className="mt-1 flex flex-wrap items-center gap-1.5">
						<NodeStatusBadge node={node} />
						<span
							className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 text-[10px] ${kind.className}`}
						>
							<kind.Icon className="h-3 w-3" aria-hidden="true" /> {state.agent ? `@${state.agent}` : kind.label}
						</span>
					</div>
				</div>
				{onOpenScope !== undefined && (
					<button
						type="button"
						onClick={onOpenScope}
						className="inline-flex shrink-0 items-center gap-1 rounded border border-cyan-500/35 bg-cyan-500/10 px-2 py-1 text-[10px] text-[var(--hc-cyan-text)] hover:bg-cyan-500/15"
					>
						<ArrowTopRightOnSquareIcon className="h-3 w-3" aria-hidden="true" />{" "}
						{state.type === "map" ? "Open map" : "Open scope"}
					</button>
				)}
			</div>
		</div>
	);
}

function NodeChanges({ chart, runs, node, onNavigate, onOpenScope }: PanelProps & { node: NodeDiff }) {
	const { states } = runs.union;
	const state = states.find(({ id }) => id === node.path);
	const hasScope = visibleStateIdsForScope(states, { scopeId: node.path }).size > 0;
	const inside = [...chart.nodes.values()].filter(
		(other) => isNodeChanged(other) && other.path.startsWith(`${node.path}.`),
	);
	return (
		<>
			{state !== undefined && (
				<StateCard state={state} node={node} onOpenScope={hasScope ? () => onOpenScope(node.path) : undefined} />
			)}
			{node.transitions.length > 0 && <TransitionList transitions={node.transitions} />}
			<CodeChanges code={node.code} />
			<SectionList sections={itemSections(node.item.before, node.item.after)} />
			{node.changedAgent !== undefined && <AgentDiff agent={node.changedAgent} open />}
			{inside.length > 0 && (
				<InspectorSection title="Changed inside" icon={FolderIcon}>
					<ChangedNodes nodes={inside} onNavigate={onNavigate} />
				</InspectorSection>
			)}
		</>
	);
}

/** Which fields and scripts of a state changed, in words, for the list of changes. */
function changedParts(node: NodeDiff): string {
	if (node.status === "added" || node.status === "removed") {
		return "";
	}
	const parts = itemSections(node.item.before, node.item.after)
		.filter(({ status }) => status !== "unchanged")
		.map(({ title }) => title);
	const transitions = node.transitions.filter(({ status }) => status !== "unchanged").map(({ event }) => `→ ${event}`);
	const scripts = node.code
		.filter(({ status }) => status !== "unchanged")
		.map(({ role, before, after }) => `${role === "guard" ? "Guard script" : "Script"} ${(after ?? before)?.path}`);
	return [...parts, ...transitions, ...scripts].join(", ");
}

function ChangedNodes({ nodes, onNavigate }: { nodes: NodeDiff[]; onNavigate: PanelProps["onNavigate"] }) {
	return (
		<ul className="grid gap-1.5">
			{nodes.map((node) => (
				<li key={node.path}>
					<button
						type="button"
						onClick={() => onNavigate(node.path)}
						className="w-full rounded-lg border border-[var(--border-secondary)] bg-[var(--bg-secondary)] p-2 text-left hover:bg-[var(--bg-hover)]"
					>
						<span className="flex items-center justify-between gap-2">
							<code className="min-w-0 truncate text-[11px] text-[var(--text-primary)]">{node.path}</code>
							<NodeStatusBadge node={node} />
						</span>
						<span className="text-[10px] text-[var(--text-muted)]">{changedParts(node)}</span>
					</button>
				</li>
			))}
		</ul>
	);
}

/** The changed states in the chart's own order, not by status, so they read as the flow does. */
function changedNodes(chart: ChartDiff): NodeDiff[] {
	const order = [
		...chart.union.states.map((state) => state.id),
		...(chart.union.actorDeclarations ?? []).map((actor) => actor.declarationPath),
	];
	return order
		.map((path) => chart.nodes.get(path))
		.filter((node) => node !== undefined)
		.filter(isNodeChanged);
}

function ChartChanges({ chart, onNavigate }: { chart: ChartDiff; onNavigate: PanelProps["onNavigate"] }) {
	const nodes = changedNodes(chart);
	const agents = chart.agents.filter(({ status }) => status !== "unchanged");
	return (
		<>
			<InspectorSection title="Changed states" icon={FolderIcon}>
				{nodes.length === 0 ? (
					<div className="text-[var(--text-muted)]">No state of this chart changed.</div>
				) : (
					<ChangedNodes nodes={nodes} onNavigate={onNavigate} />
				)}
			</InspectorSection>
			{agents.map((agent) => (
				<AgentDiff key={agent.id} agent={agent} open={false} />
			))}
			<SectionList sections={itemSections(chart.chart.before, chart.chart.after)} />
		</>
	);
}

/** A changed item opens on its changes; one that exists on a single side reads best as a whole. */
function openingTab(status: ChangeStatus, touched: boolean): Tab {
	switch (status) {
		case "modified":
			return "changes";
		case "added":
			return "after";
		case "removed":
			return "before";
		case "unchanged":
			return touched ? "changes" : "after";
	}
}

function tabsOf(item: ItemDiff): Tab[] {
	return [
		"changes",
		...(item.before === undefined ? [] : (["before"] as const)),
		...(item.after === undefined ? [] : (["after"] as const)),
	];
}

/** The Inspector's own side panel for the state on one side. */
export function InspectorDetails({
	chart,
	runs,
	side,
	path,
	onNavigate,
	onOpenScope,
}: PanelProps & {
	side: "before" | "after";
	path: string | null;
}) {
	const run = runs[side];
	const stateCode = useCallback(
		(stateId: string) => {
			const node = chart.nodes.get(stateId);
			return node && stateCodeOf(node.code, side);
		},
		[chart, side],
	);
	return run === undefined ? null : (
		<StateCodeContext.Provider value={stateCode}>
			<HyperchartInspectorSidePanel
				run={run}
				selectedStateId={path}
				onClearSelection={() => onNavigate(null)}
				onNavigateToState={onNavigate}
				onOpenScope={onOpenScope}
				className="flex-1"
			/>
		</StateCodeContext.Provider>
	);
}

/** The changes, framed as the Inspector's side panel frames the details of one side. */
function ChangesPanel({ node, ...props }: PanelProps & { node: NodeDiff | undefined }) {
	return (
		<aside
			style={{ paddingRight: "1.5rem", scrollbarGutter: "stable" }}
			className="min-h-0 flex-1 overflow-y-auto overscroll-contain p-2 md:p-3"
		>
			{node !== undefined && (
				<button
					type="button"
					onClick={() => props.onNavigate(null)}
					className="mb-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-medium text-[var(--hc-blue-text)] hover:bg-blue-500/10"
				>
					<ArrowLeftIcon className="h-3.5 w-3.5" aria-hidden="true" />
					Chart overview
				</button>
			)}
			<div className="space-y-3">
				{node === undefined ? (
					<ChartChanges chart={props.chart} onNavigate={props.onNavigate} />
				) : (
					<NodeChanges {...props} node={node} />
				)}
			</div>
		</aside>
	);
}

export function DetailPanel({ node, ...props }: PanelProps & { node: NodeDiff | undefined }) {
	const item = node?.item ?? props.chart.chart;
	const touched =
		node === undefined || node.changedInside > 0 || node.changedAgent !== undefined || isCodeChanged(node);
	const [tab, setTab] = useState<Tab>(() => openingTab(node?.status ?? item.status, touched));
	return (
		<>
			<div className="flex shrink-0 items-center border-b border-[var(--border-primary)] px-3 py-2 text-xs">
				<SegmentedControl
					options={tabsOf(item).map((name) => [name, TAB_LABELS[name]])}
					value={tab}
					onChange={setTab}
				/>
			</div>
			{tab === "changes" ? (
				<ChangesPanel {...props} node={node} />
			) : (
				<InspectorDetails {...props} side={tab} path={node?.path ?? null} />
			)}
		</>
	);
}
