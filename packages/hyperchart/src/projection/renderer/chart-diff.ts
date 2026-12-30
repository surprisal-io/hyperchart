import type {
	HyperchartInspectResult,
	HyperchartInspectState,
	HyperchartInspectTransition,
} from "../../core/inspect_ast.js";
import type { HyperchartExtraction, JsonRecord, ProjectionEntity } from "../document.js";
import { type CodeDiff, diffStateCode, entityDataForComparison } from "./code-diff.js";
import { type ChangeStatus, statusOf } from "./sections.js";

export interface ItemDiff {
	id: string;
	label: string;
	status: ChangeStatus;
	before?: JsonRecord;
	after?: JsonRecord;
}

export interface TransitionEnd {
	target: string;
	input?: Record<string, string>;
}

export interface TransitionDiff {
	event: string;
	status: ChangeStatus;
	before?: TransitionEnd;
	after?: TransitionEnd;
}

/** A state or an actor of a chart, on whichever sides it exists. */
export interface NodeDiff {
	item: ItemDiff;
	path: string;
	/** Of the node with its outgoing transitions, but without what lies inside it. */
	status: ChangeStatus;
	transitions: TransitionDiff[];
	/** The scripts and functions it runs, itself and to validate. */
	code: CodeDiff[];
	/** How many states nested in it changed, at any depth. */
	changedInside: number;
	/** The changed definition file of the agent it runs. */
	changedAgent?: ItemDiff;
}

export interface ChartDiff {
	key: string;
	chart: ItemDiff;
	nodes: Map<string, NodeDiff>;
	/** Agent definition files next to the chart. */
	agents: ItemDiff[];
	/** Script files its states run. */
	scripts: ItemDiff[];
	before?: HyperchartInspectResult;
	after?: HyperchartInspectResult;
	/** Every state and transition of either side, in the head's order. */
	union: HyperchartInspectResult;
	changeCount: number;
}

type Extraction = HyperchartExtraction | undefined;

function itemsOfKind(extraction: Extraction, kinds: readonly string[]): Map<string, ProjectionEntity> {
	return new Map(
		extraction?.entities.filter((entity) => kinds.includes(entity.kind)).map((entity) => [entity.id, entity]),
	);
}

/** Pairs items by ID; one extraction alone, without a comparison, changed nothing. */
function pairItems(before: Extraction, after: Extraction, kinds: readonly string[], comparing: boolean): ItemDiff[] {
	const left = itemsOfKind(before, kinds);
	const right = itemsOfKind(after, kinds);
	return [...new Set([...right.keys(), ...left.keys()])].map((id) => {
		const old = left.get(id);
		const current = right.get(id);
		const oldData = old && (old.data ?? {});
		const currentData = current && (current.data ?? {});
		const oldComparable = old && entityDataForComparison(before, old);
		const currentComparable = current && entityDataForComparison(after, current);
		return {
			id,
			label: (current ?? old)?.label ?? id,
			status: comparing ? statusOf(oldComparable, currentComparable) : "unchanged",
			...(oldData && { before: oldData }),
			...(currentData && { after: currentData }),
		};
	});
}

/** The owner and the path of an item ID: `state:<chart key>/<path>`; a path holds no slash. */
function ownerOf(id: string): string {
	return id.slice(id.indexOf(":") + 1, id.lastIndexOf("/"));
}

export function pathOf(id: string): string {
	return id.slice(id.lastIndexOf("/") + 1);
}

function transitionsBySource(extraction: Extraction): Map<string, Map<string, TransitionEnd>> {
	const bySource = new Map<string, Map<string, TransitionEnd>>();
	for (const { kind, from, to, data } of extraction?.relationships ?? []) {
		if (kind !== "transition") {
			continue;
		}
		const events = bySource.get(from) ?? new Map<string, TransitionEnd>();
		const input = data?.input as TransitionEnd["input"];
		events.set(String(data?.event), {
			target: pathOf(to),
			...(input && { input }),
		});
		bySource.set(from, events);
	}
	return bySource;
}

function pairTransitions(
	before: Map<string, TransitionEnd> | undefined,
	after: Map<string, TransitionEnd> | undefined,
	comparing: boolean,
): TransitionDiff[] {
	const events = new Set([...(after?.keys() ?? []), ...(before?.keys() ?? [])]);
	return [...events].map((event) => {
		const old = before?.get(event);
		const current = after?.get(event);
		return {
			event,
			status: comparing ? statusOf(old, current) : "unchanged",
			...(old && { before: old }),
			...(current && { after: current }),
		};
	});
}

function dottedParent(path: string): string | undefined {
	const dot = path.lastIndexOf(".");
	return dot === -1 ? undefined : path.slice(0, dot);
}

/** The parent of every state and actor; actor internals name theirs explicitly. */
function parentPaths(union: HyperchartInspectResult): Map<string, string | undefined> {
	return new Map([
		...union.states.map((state) => [state.id, state.scopeParentId ?? dottedParent(state.id)] as const),
		...(union.actorDeclarations ?? []).map((actor) => [actor.declarationPath, actor.ownerPath] as const),
	]);
}

function sameTransition(left: HyperchartInspectTransition, right: HyperchartInspectTransition): boolean {
	return left.event === right.event && left.target === right.target;
}

function unionState(before: HyperchartInspectState | undefined, after: HyperchartInspectState): HyperchartInspectState {
	const kept = after.transitions ?? [];
	const gone = (before?.transitions ?? []).filter((old) => !kept.some((current) => sameTransition(old, current)));
	return gone.length === 0 ? after : { ...after, transitions: [...kept, ...gone] };
}

/** Adds the items only `before` has, each behind the one it followed there. */
function mergeOrdered<T>(before: readonly T[], after: readonly T[], idOf: (item: T) => string): T[] {
	const merged = [...after];
	const present = new Set(after.map(idOf));
	before.forEach((item, index) => {
		if (present.has(idOf(item))) {
			return;
		}
		const previous = before[index - 1];
		const position = previous === undefined ? 0 : merged.findIndex((other) => idOf(other) === idOf(previous)) + 1;
		merged.splice(position, 0, item);
		present.add(idOf(item));
	});
	return merged;
}

function unionInspection(
	before: HyperchartInspectResult | undefined,
	after: HyperchartInspectResult | undefined,
): HyperchartInspectResult | undefined {
	if (before === undefined || after === undefined) {
		return after ?? before;
	}
	const oldStates = new Map(before.states.map((state) => [state.id, state]));
	const actors = mergeOrdered(
		before.actorDeclarations ?? [],
		after.actorDeclarations ?? [],
		(actor) => actor.declarationPath,
	);
	return {
		...after,
		states: mergeOrdered(
			before.states,
			after.states.map((state) => unionState(oldStates.get(state.id), state)),
			(state) => state.id,
		),
		...(actors.length > 0 && { actorDeclarations: actors }),
	};
}

function nodeStatus(item: ItemDiff, transitions: TransitionDiff[]): ChangeStatus {
	if (item.status !== "unchanged") {
		return item.status;
	}
	return transitions.some(({ status }) => status !== "unchanged") ? "modified" : "unchanged";
}

function agentOf(item: ItemDiff): string | undefined {
	const action = (item.after ?? item.before)?.action as JsonRecord | undefined;
	return typeof action?.agent === "string" ? action.agent : undefined;
}

/** Whether a state that runs the same function as before now runs other code. */
export function isCodeChanged(node: NodeDiff): boolean {
	return node.code.some(({ status }) => status === "modified");
}

/** Whether a node changed itself or in the code it runs. */
export function isNodeChanged(node: NodeDiff): boolean {
	return node.status !== "unchanged" || isCodeChanged(node);
}

function countInside(nodes: Map<string, NodeDiff>, parents: Map<string, string | undefined>): void {
	for (const node of nodes.values()) {
		if (!isNodeChanged(node)) {
			continue;
		}
		let parent = parents.get(node.path);
		while (parent !== undefined) {
			const container = nodes.get(parent);
			if (container !== undefined) {
				container.changedInside += 1;
			}
			parent = parents.get(parent);
		}
	}
}

const changed = ({ status }: { status: ChangeStatus }) => status !== "unchanged";

/**
 * Compares the charts of two extractions. A single extraction (`before` undefined and not comparing)
 * gives the same structure with nothing changed.
 */
export function diffCharts(before: Extraction, after: Extraction, comparing: boolean): ChartDiff[] {
	const oldTransitions = transitionsBySource(before);
	const newTransitions = transitionsBySource(after);
	const nodeItems = pairItems(before, after, ["state", "actor"], comparing);
	const agentItems = pairItems(before, after, ["agent"], comparing);
	const scriptItems = pairItems(before, after, ["script"], comparing);
	const charts = pairItems(before, after, ["chart"], comparing);

	return charts.flatMap((chart) => {
		const key = chart.label;
		const fileKey = key.split("/", 1)[0] ?? key;
		const left = before?.metadata?.charts[key];
		const right = after?.metadata?.charts[key];
		const union = unionInspection(left, right);
		if (union === undefined) {
			return [];
		}
		const agents = agentItems.filter(({ id }) => ownerOf(id) === fileKey);
		const changedAgents = new Map(agents.filter(changed).map((agent) => [agent.label, agent]));
		const nodes = new Map<string, NodeDiff>();
		for (const item of nodeItems.filter(({ id }) => ownerOf(id) === key)) {
			const path = pathOf(item.id);
			const transitions = pairTransitions(oldTransitions.get(item.id), newTransitions.get(item.id), comparing);
			const changedAgent = changedAgents.get(agentOf(item) ?? "");
			nodes.set(path, {
				item,
				path,
				status: nodeStatus(item, transitions),
				transitions,
				code: diffStateCode(before, after, key, path, comparing),
				changedInside: 0,
				...(changedAgent && { changedAgent }),
			});
		}
		countInside(nodes, parentPaths(union));
		const used = new Set(
			[...nodes.values()].flatMap(({ code }) => code.flatMap((diff) => [diff.before?.path, diff.after?.path])),
		);
		const scripts = scriptItems.filter(({ label }) => used.has(label));
		const changes = [chart, ...nodes.values(), ...agents, ...scripts].filter(changed);
		return [
			{
				key,
				chart,
				nodes,
				agents,
				scripts,
				...(left && { before: left }),
				...(right && { after: right }),
				union,
				changeCount: changes.length,
			},
		];
	});
}

/** How the edge that joins two states changed, over every transition it stands for. */
export function edgeStatus(node: NodeDiff | undefined, target: string): ChangeStatus {
	const relevant = (node?.transitions ?? []).filter(
		(transition) => transition.before?.target === target || transition.after?.target === target,
	);
	const existed = relevant.some((transition) => transition.before?.target === target);
	const exists = relevant.some((transition) => transition.after?.target === target);
	if (!relevant.some(changed)) {
		return "unchanged";
	}
	if (existed && exists) {
		return "modified";
	}
	return exists ? "added" : "removed";
}
