import manifest from "./renderer.json" with { type: "json" };
import type { HyperchartExtraction, ProjectionEntity, ProjectionRelationship } from "../document.js";
import { entityDataForComparison } from "./code-diff.js";
import { type ChangeStatus, statusOf } from "./sections.js";

interface Noun {
	singular: string;
	plural: string;
}

/** One figure of the host's summary bar: a kind's total in the head, and how it changed. */
export interface SummaryCount {
	type: "count";
	collection: "entities" | "relationships";
	kind: string;
	noun: Noun;
	count: number;
	added?: number;
	removed?: number;
	modified?: number;
}

const COLLECTIONS = ["entities", "relationships"] as const;

function facts(
	extraction: HyperchartExtraction | undefined,
	collection: SummaryCount["collection"],
	item: ProjectionEntity | ProjectionRelationship,
) {
	if (collection === "entities") {
		const entity = item as ProjectionEntity;
		return { from: undefined, to: undefined, data: entityDataForComparison(extraction, entity) };
	}
	const relationship = item as ProjectionRelationship;
	return { from: relationship.from, to: relationship.to, data: relationship.data };
}

function countKind(
	collection: SummaryCount["collection"],
	kind: string,
	noun: Noun,
	before: HyperchartExtraction | undefined,
	after: HyperchartExtraction | undefined,
	comparing: boolean,
): SummaryCount {
	const ofKind = (extraction: HyperchartExtraction | undefined) =>
		new Map(
			(extraction?.[collection] ?? [])
				.filter((item) => item.kind === kind)
				.map((item) => [item.id, facts(extraction, collection, item)]),
		);
	const left = ofKind(before);
	const right = ofKind(after);
	const statuses = comparing
		? [...new Set([...left.keys(), ...right.keys()])].map((id) => statusOf(left.get(id), right.get(id)))
		: [];
	const changed = (status: ChangeStatus) => {
		const count = statuses.filter((value) => value === status).length;
		return count > 0 ? { [status]: count } : {};
	};
	return {
		type: "count",
		collection,
		kind,
		noun,
		count: right.size,
		...changed("added"),
		...changed("removed"),
		...changed("modified"),
	};
}

/** The figures of every kind the manifest names; kinds drawn only as nesting are left out. */
export function summaryCounts(
	before: HyperchartExtraction | undefined,
	after: HyperchartExtraction | undefined,
	comparing: boolean,
): SummaryCount[] {
	return Object.entries(manifest.nouns)
		.flatMap(([kind, noun]) =>
			noun === false
				? []
				: COLLECTIONS.map((collection) => countKind(collection, kind, noun as Noun, before, after, comparing)),
		)
		.filter(({ count, removed }) => count > 0 || removed !== undefined);
}
