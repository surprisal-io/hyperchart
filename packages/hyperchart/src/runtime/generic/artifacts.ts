import { promises as fsp } from "node:fs";
import { isAbsolute, relative, resolve, sep } from "node:path";
import type { RenderedArtifact } from "../../core/machine.js";
import { errorMessage } from "../../utils/errors.js";
import { checkSchemaAsync, type SchemaCheck } from "./schema.js";
import type { SchemaRegistryLike as SchemaRegistry } from "../../core/schema_registry.js";

export async function resolveArtifactValue(artifact: RenderedArtifact, registry?: SchemaRegistry): Promise<unknown> {
	const filePath = artifact.path;
	let content: string;
	try {
		content = await fsp.readFile(filePath, "utf8");
	} catch (error) {
		throw new Error(`Artifact ${artifact.path}: cannot read ${filePath}: ${errorMessage(error)}`);
	}

	if (artifact.shape === undefined && artifact.select === undefined) {
		return content;
	}

	const parsed = parseJsonArtifact(content, artifact.path);
	if (artifact.shape !== undefined) {
		const check = await checkSchemaAsync(artifact.shape, parsed, registry);
		if (!check.ok) {
			throw new Error(`Artifact ${artifact.path}: schema mismatch: ${check.errors.join("; ")}`);
		}
	}

	return selectArtifactPath(parsed, artifact.select, artifact.path);
}

export function serializeEnvValue(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	const serialized = JSON.stringify(value);
	if (serialized === undefined) {
		throw new Error("Environment value is not JSON-serializable");
	}
	return serialized;
}

export async function checkArtifactFile(
	artifact: RenderedArtifact,
	workDir: string,
	registry?: SchemaRegistry,
): Promise<SchemaCheck> {
	let filePath: string;
	try {
		filePath = artifactPath(artifact, workDir);
	} catch (error) {
		return { ok: false, errors: [errorMessage(error)] };
	}
	let content: string;
	try {
		content = await fsp.readFile(filePath, "utf8");
	} catch (error) {
		return { ok: false, errors: [`${artifact.path}: cannot read ${filePath}: ${errorMessage(error)}`] };
	}

	return checkArtifactContent(artifact, content, registry);
}

/** Schema check against explicit content bytes — used to validate a snapshotted revision. */
export async function checkArtifactContent(
	artifact: RenderedArtifact,
	content: string,
	registry?: SchemaRegistry,
): Promise<SchemaCheck> {
	if (artifact.shape === undefined) {
		return { ok: true };
	}

	let parsed: unknown;
	try {
		parsed = JSON.parse(content);
	} catch (error) {
		return { ok: false, errors: [`${artifact.path}: invalid JSON: ${errorMessage(error)}`] };
	}

	const check = await checkSchemaAsync(artifact.shape, parsed, registry);
	return check.ok ? check : { ok: false, errors: check.errors.map((message) => `${artifact.path}: ${message}`) };
}

/** Resolve a rendered artifact path inside workDir, rejecting URLs and workDir escapes. */
export function renderedArtifactPath(artifact: RenderedArtifact, workDir: string): string {
	return artifactPath(artifact, workDir);
}

function artifactPath(artifact: RenderedArtifact, workDir: string): string {
	if (/^[a-z][a-z\d+.-]*:\/\//i.test(artifact.path)) {
		throw new Error(
			`Artifact ${artifact.path}: web URLs are not local artifacts; use a browser/search tool or acquire a local asset first`,
		);
	}
	const root = resolve(workDir);
	const filePath = resolve(root, artifact.path);
	const relativePath = relative(root, filePath);
	if (relativePath === ".." || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
		throw new Error(`Artifact ${artifact.path}: path escapes workDir ${root}`);
	}
	return filePath;
}

/** Parsed JSON content of one artifact revision, narrowed by the read's `select` dot-path. */
export function selectedArtifactContent(artifact: RenderedArtifact, content: string): unknown {
	return selectArtifactPath(parseJsonArtifact(content, artifact.path), artifact.select, artifact.path);
}

function parseJsonArtifact(content: string, artifactPath: string): unknown {
	try {
		return JSON.parse(content);
	} catch (error) {
		throw new Error(`Artifact ${artifactPath}: invalid JSON: ${errorMessage(error)}`);
	}
}

function selectArtifactPath(value: unknown, select: string | undefined, artifactPath: string): unknown {
	if (select === undefined) {
		return value;
	}
	let current = value;
	for (const segment of select.split(".")) {
		if (typeof current !== "object" || current === null || !(segment in current)) {
			throw new Error(`Artifact ${artifactPath}: selector '${select}' cannot resolve segment '${segment}'`);
		}
		current = (current as Record<string, unknown>)[segment];
	}
	return current;
}
