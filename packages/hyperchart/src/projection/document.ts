import type { HyperchartInspectResult } from "../core/inspect_ast.js";

export type JsonRecord = Record<string, unknown>;

/** A state, an actor, an agent definition, a script file or a chart, as one entity of a `graph/v0` document. */
export interface ProjectionEntity {
	id: string;
	kind: string;
	label: string;
	data?: JsonRecord;
	evidence?: ProjectionEvidence[];
}

export interface ProjectionRelationship {
	id: string;
	kind: string;
	from: string;
	to: string;
	data?: JsonRecord;
	evidence?: ProjectionEvidence[];
}

export interface ProjectionEvidence {
	kind: "file";
	source: string;
	location?: { line: number };
}

/** A script or module the charts run, once per revision however many states use it. */
export interface CodeFile {
	/** The language to highlight it as, by Prism's name. */
	language: string;
	bytes: number;
	sha256: string;
	/** Absent when the file is over the size limit. */
	text?: string;
}

/** A state's use of a code file: the whole script, or one export of a module. */
export interface CodeReference {
	/** Key of the file in `ProjectionCode.files`: its path from the repository's root. */
	path: string;
	export?: string;
}

export interface StateCodeReferences {
	action?: CodeReference[];
	guard?: CodeReference[];
}

export interface ProjectionCode {
	files: Record<string, CodeFile>;
	/** By chart key, then by state ID; only states that run a file of the repository. */
	states: Record<string, Record<string, StateCodeReferences>>;
}

/** The document the extractor writes: Projections' `graph/v0`, with what the renderer draws in its metadata. */
export interface HyperchartExtraction {
	protocolVersion: 0;
	schema: "graph/v0";
	presence: "present" | "absent";
	missingInputs?: string[];
	entities: ProjectionEntity[];
	relationships: ProjectionRelationship[];
	metadata?: { charts: Record<string, HyperchartInspectResult>; code: ProjectionCode };
}

/** A saved comparison, as `projections compare --json` prints it. */
export interface HyperchartComparison {
	before: { extraction: HyperchartExtraction };
	after: { extraction: HyperchartExtraction };
}

/** ID of the script element in which a page made by `embedComparison` holds its comparison. */
export const EMBEDDED_DOCUMENT_ID = "hyperchart-projection-document";
