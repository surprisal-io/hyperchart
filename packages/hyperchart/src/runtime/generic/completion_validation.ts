import type { ChartEvent, SchemaAst } from "../../core/types.js";
import type { RenderedArtifact } from "../../core/machine.js";
import type { SchemaRegistryLike } from "../../core/schema_registry.js";
import { checkArtifactFile } from "./artifacts.js";
import { checkSchemaAsync } from "./schema.js";

export type CompletionContract = Readonly<{
	events: readonly string[];
	reply?: SchemaAst;
	artifacts?: readonly RenderedArtifact[];
}>;

export type CompletionValidationOptions = Readonly<{
	workDir: string;
	schemaRegistry?: SchemaRegistryLike;
	label: string;
}>;

const eventFailureKinds = new WeakMap<ChartEvent, "validation" | "protocol" | "runtime">();

/** @internal Tag a synthesized FAILED ChartEvent with its structured failure kind without altering its shape. */
export function tagActionFailureKind<T extends ChartEvent>(event: T, kind: "validation" | "protocol" | "runtime"): T {
	eventFailureKinds.set(event, kind);
	return event;
}

/** @internal Read the failure kind tagged on a synthesized FAILED ChartEvent, if any. */
export function actionFailureKind(event: ChartEvent): "validation" | "protocol" | "runtime" | undefined {
	return eventFailureKinds.get(event);
}

/** Shared action-boundary validation used before script and imported-action completion admission. */
export async function validateActionCompletion(
	contract: CompletionContract,
	event: ChartEvent,
	opts: CompletionValidationOptions,
): Promise<ChartEvent> {
	if (!contract.events.includes(event.type)) {
		return tagActionFailureKind(
			{
				type: "FAILED",
				error: `${opts.label} emitted unsupported event '${event.type}'; allowed: ${contract.events.join(", ")}`,
			},
			"validation",
		);
	}
	if (event.type === "FAILED") {
		if (!("error" in event)) {
			return tagActionFailureKind(
				{ type: "FAILED", error: `${opts.label} emitted FAILED without an error` },
				"validation",
			);
		}
	} else if (contract.reply !== undefined) {
		const error = await replyValidationError(contract.reply, event, opts.schemaRegistry);
		if (error !== undefined) {
			return tagActionFailureKind({ type: "FAILED", error: `${opts.label} ${error}` }, "validation");
		}
	}
	const artifactErrors = await validateArtifacts(contract.artifacts, opts.workDir, opts.schemaRegistry);
	if (artifactErrors.length > 0) {
		return tagActionFailureKind(
			{ type: "FAILED", error: `${opts.label} deliverables are invalid: ${artifactErrors.join("; ")}` },
			"validation",
		);
	}
	return event;
}

export async function replyValidationError(
	reply: SchemaAst,
	event: ChartEvent,
	schemaRegistry?: SchemaRegistryLike,
): Promise<string | undefined> {
	const check = await checkSchemaAsync(reply, "output" in event ? event.output : undefined, schemaRegistry);
	return check.ok ? undefined : `output does not match reply schema: ${check.errors.join("; ")}`;
}

export async function validateArtifacts(
	artifacts: readonly RenderedArtifact[] | undefined,
	workDir: string,
	schemaRegistry?: SchemaRegistryLike,
): Promise<string[]> {
	const errors: string[] = [];
	for (const artifact of artifacts ?? []) {
		if (artifact.rollback !== undefined) {
			continue;
		}
		const check = await checkArtifactFile(artifact, workDir, schemaRegistry);
		if (!check.ok) {
			errors.push(...check.errors);
		}
	}
	return errors;
}
