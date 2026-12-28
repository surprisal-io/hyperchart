import type { JsonRecord } from "../document.js";

export function isRecord(value: unknown): value is JsonRecord {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Keywords already told by the type expression itself. */
const STRUCTURAL = new Set([
	"$defs",
	"$ref",
	"$schema",
	"additionalProperties",
	"allOf",
	"anyOf",
	"const",
	"description",
	"enum",
	"items",
	"oneOf",
	"prefixItems",
	"properties",
	"required",
	"type",
]);

const ZOD_INTEGER_LIMIT = Number.MAX_SAFE_INTEGER;

function isImpliedLimit(schema: JsonRecord, keyword: string): boolean {
	return (
		schema.type === "integer" &&
		((keyword === "maximum" && schema.maximum === ZOD_INTEGER_LIMIT) ||
			(keyword === "minimum" && schema.minimum === -ZOD_INTEGER_LIMIT))
	);
}

function constraints(schema: JsonRecord): string {
	const notes = Object.keys(schema)
		.filter((keyword) => !STRUCTURAL.has(keyword) && !isImpliedLimit(schema, keyword))
		.map((keyword) => `${keyword}: ${JSON.stringify(schema[keyword])}`);
	return notes.length === 0 ? "" : ` (${notes.join(", ")})`;
}

function unionText(members: unknown[], joiner: string, indent: string): string {
	return members.map((member) => typeText(member, indent)).join(joiner);
}

function objectText(schema: JsonRecord, indent: string): string {
	const inner = `${indent}  `;
	const properties = isRecord(schema.properties) ? schema.properties : {};
	const required = new Set(Array.isArray(schema.required) ? schema.required : []);
	const lines = Object.entries(properties).flatMap(([name, property]) => {
		const described = isRecord(property) ? property.description : undefined;
		const line = `${inner}${name}${required.has(name) ? "" : "?"}: ${typeText(property, inner)}`;
		return typeof described === "string"
			? [...described.split("\n").map((text) => `${inner}// ${text}`), line]
			: [line];
	});
	if (schema.additionalProperties !== false) {
		lines.push(`${inner}[key]: ${typeText(schema.additionalProperties, inner)}`);
	}
	return lines.length === 0 ? "{}" : `{\n${lines.join("\n")}\n${indent}}`;
}

function arrayText(schema: JsonRecord, indent: string): string {
	return Array.isArray(schema.prefixItems)
		? `[${unionText(schema.prefixItems, ", ", indent)}]`
		: `Array<${typeText(schema.items, indent)}>`;
}

function namedTypeText(schema: JsonRecord, indent: string): string {
	if (Array.isArray(schema.type)) {
		return schema.type.join(" | ");
	}
	switch (schema.type) {
		case "object":
			return objectText(schema, indent);
		case "array":
			return arrayText(schema, indent);
		case undefined:
			return "unknown";
		default:
			return String(schema.type);
	}
}

function expressionText(schema: JsonRecord, indent: string): string {
	if (typeof schema.$ref === "string") {
		return schema.$ref;
	}
	if ("const" in schema) {
		return JSON.stringify(schema.const);
	}
	if (Array.isArray(schema.enum)) {
		return schema.enum.map((value) => JSON.stringify(value)).join(" | ");
	}
	const union = schema.anyOf ?? schema.oneOf;
	if (Array.isArray(union)) {
		return unionText(union, " | ", indent);
	}
	if (Array.isArray(schema.allOf)) {
		return unionText(schema.allOf, " & ", indent);
	}
	return namedTypeText(schema, indent);
}

function typeText(value: unknown, indent: string): string {
	return isRecord(value) ? `${expressionText(value, indent)}${constraints(value)}` : "unknown";
}

/**
 * A JSON Schema as TypeScript-like text that keeps every constraint, so two schemas that accept
 * different values never read the same.
 */
export function schemaText(schema: unknown): string {
	const root = typeText(schema, "");
	if (!isRecord(schema)) {
		return root;
	}
	const definitions = isRecord(schema.$defs) ? schema.$defs : {};
	const heading = typeof schema.description === "string" ? `// ${schema.description}\n` : "";
	return [
		`${heading}${root}`,
		...Object.entries(definitions).map(([name, definition]) => `#/$defs/${name} = ${typeText(definition, "")}`),
	].join("\n\n");
}
