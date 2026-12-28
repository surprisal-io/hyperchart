export type {
	CodeFile,
	CodeReference,
	HyperchartComparison,
	HyperchartExtraction,
	ProjectionCode,
	ProjectionEntity,
	ProjectionEvidence,
	ProjectionRelationship,
	StateCodeReferences,
} from "./document.js";
export { embedComparison, readRendererPage } from "./embed.js";
export { DEFAULT_CHART_PATTERNS, extractHypercharts } from "./extract.js";
export type { ExtractHyperchartsOptions } from "./extract.js";
