import { Value } from "typebox/value";
import type { ZodType } from "zod";
import { errorMessage } from "../../utils/errors.js";
import type { RuntimeContractMetadata } from "../../core/schema_contract.js";
import type { SchemaRegistryLike as SchemaRegistry } from "../../core/schema_registry.js";
import type { SchemaAst } from "../../core/types.js";

export type SchemaCheck = { ok: true } | { ok: false; errors: string[] };

const MAX_ERRORS = 10;

/**
 * Synchronous schema check. Uses the original Zod schema when a chart-scoped registry is
 * supplied (explicit `contract()` entries fail closed without a registry; ordinary schemas fall
 * back to JSON Schema when no registry is supplied). Async refinements fail closed here and
 * should use `checkSchemaAsync`.
 */
export function checkSchema(schema: SchemaAst, value: unknown, registry?: SchemaRegistry): SchemaCheck {
	if (schema.runtimeContract !== undefined) {
		return checkRuntimeSchemaSync(schema.runtimeContract, value, registry);
	}
	const original = registry?.getForAst?.(schema);
	if (original !== undefined) {
		return checkZodSchemaSync(original, value);
	}
	return checkJsonSchema(schema, value);
}

/**
 * Exact validation for both sync and async Zod schemas. Explicit `contract()` schemas fail
 * closed if their registry is unavailable; ordinary Zod schemas use `safeParseAsync` whenever
 * registered in `registry` and fall back to JSON Schema when no registry is supplied.
 */
export async function checkSchemaAsync(
	schema: SchemaAst,
	value: unknown,
	registry?: SchemaRegistry,
): Promise<SchemaCheck> {
	if (schema.runtimeContract !== undefined) {
		const original = registry?.get(schema.runtimeContract);
		if (original === undefined) {
			return missingRuntimeContract(schema.runtimeContract);
		}
		return checkZodSchemaAsync(original, value, contractLabel(schema.runtimeContract));
	}
	const original = registry?.getForAst?.(schema);
	if (original !== undefined) {
		return checkZodSchemaAsync(original, value);
	}
	return checkJsonSchema(schema, value);
}

function checkRuntimeSchemaSync(
	contract: RuntimeContractMetadata,
	value: unknown,
	registry: SchemaRegistry | undefined,
): SchemaCheck {
	const original = registry?.get(contract);
	if (original === undefined) {
		return missingRuntimeContract(contract);
	}
	return checkZodSchemaSync(original, value, contractLabel(contract));
}

function checkZodSchemaSync(original: ZodType, value: unknown, label?: string): SchemaCheck {
	try {
		const result = original.safeParse(value);
		return result.success ? { ok: true } : zodIssues(result.error.issues);
	} catch (error) {
		const subject = label === undefined ? "schema" : `runtime contract ${label}`;
		return {
			ok: false,
			errors: [`${subject} requires async validation: ${errorMessage(error)}`],
		};
	}
}

async function checkZodSchemaAsync(original: ZodType, value: unknown, label?: string): Promise<SchemaCheck> {
	try {
		const result = await original.safeParseAsync(value);
		return result.success ? { ok: true } : zodIssues(result.error.issues);
	} catch (error) {
		const subject = label === undefined ? "schema" : `runtime contract ${label}`;
		return {
			ok: false,
			errors: [`${subject} validation failed: ${errorMessage(error)}`],
		};
	}
}

function missingRuntimeContract(contract: RuntimeContractMetadata): SchemaCheck {
	return {
		ok: false,
		errors: [`runtime contract ${contractLabel(contract)} is unavailable; refusing JSON Schema fallback`],
	};
}

function checkJsonSchema(schema: SchemaAst, value: unknown): SchemaCheck {
	try {
		if (Value.Check(schema.schema, value)) {
			return { ok: true };
		}
		const errors = [...Value.Errors(schema.schema, value)]
			.slice(0, MAX_ERRORS)
			.map((error) => `${error.instancePath || "/"}: ${error.message}`);
		return { ok: false, errors: errors.length === 0 ? ["value does not match schema"] : errors };
	} catch (error) {
		return {
			ok: false,
			errors: [`schema validation failed: ${errorMessage(error)}`],
		};
	}
}

function zodIssues(issues: readonly { path: PropertyKey[]; message: string }[]): SchemaCheck {
	const errors = issues.slice(0, MAX_ERRORS).map((issue) => `${formatIssuePath(issue.path)}: ${issue.message}`);
	return { ok: false, errors: errors.length === 0 ? ["value does not match runtime contract"] : errors };
}

function formatIssuePath(path: readonly PropertyKey[]): string {
	if (path.length === 0) {
		return "/";
	}
	return `/${path.map((segment) => String(segment).replaceAll("~", "~0").replaceAll("/", "~1")).join("/")}`;
}

function contractLabel(contract: RuntimeContractMetadata): string {
	return `${contract.id}@${contract.version}`;
}
