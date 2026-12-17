import type { HyperchartStateInfo } from "../../../types.js";
import { asSchemaRecord, schemaAtPath } from "./schema.js";

export function parseDslCallArgs(token: string, name: string): string[] | undefined {
	const trimmed = token.trim();
	const prefix = `${name}(`;
	if (!trimmed.startsWith(prefix) || !trimmed.endsWith(")")) {
		return undefined;
	}
	const body = trimmed.slice(prefix.length, -1).trim();
	if (body.length === 0) {
		return [];
	}
	const args: string[] = [];
	let rest = body;
	while (rest.length > 0) {
		const match = /^"((?:\\.|[^"\\])*)"\s*(?:,\s*|$)/.exec(rest);
		if (!match) {
			return undefined;
		}
		try {
			args.push(JSON.parse(`"${match[1] ?? ""}"`) as string);
		} catch {
			return undefined;
		}
		rest = rest.slice(match[0].length);
	}
	return args;
}

export function stateInputRefSchema(
	state: HyperchartStateInfo,
	name: string,
	path?: string,
): HyperchartStateInfo["replySchema"] | undefined {
	const schema = state.inputs?.find((input) => input.name === name)?.schema;
	if (!schema) {
		return undefined;
	}
	return schemaAtPath(schema, path) ?? schema;
}

export function mapForRef(
	state: HyperchartStateInfo,
	allStates: HyperchartStateInfo[],
	mapId: string | undefined,
): HyperchartStateInfo | undefined {
	if (mapId !== undefined) {
		return allStates.find(
			(candidate) => candidate.type === "map" && (candidate.id === mapId || candidate.runtimeStatePath === mapId),
		);
	}
	let candidateId = state.scopeParentId ?? state.id;
	while (candidateId.length > 0) {
		const direct = allStates.find((candidate) => candidate.type === "map" && candidate.id === candidateId);
		if (direct !== undefined) {
			return direct;
		}
		const materialized = /^(.*)#[^.]+(?:\..*)?$/.exec(candidateId)?.[1];
		if (materialized !== undefined) {
			const map = allStates.find((candidate) => candidate.type === "map" && candidate.id === materialized);
			if (map !== undefined) {
				return map;
			}
		}
		const dot = candidateId.lastIndexOf(".");
		if (dot < 0) {
			break;
		}
		candidateId = candidateId.slice(0, dot);
	}
	return undefined;
}

export function mapItemSchema(map: HyperchartStateInfo | undefined): HyperchartStateInfo["replySchema"] | undefined {
	const over = asSchemaRecord(map?.mapConfig?.overSchema?.schema);
	if (over === undefined) {
		return undefined;
	}
	const item = over.type === "array" ? over.items : over.additionalProperties;
	const itemSchema = asSchemaRecord(item);
	return itemSchema === undefined ? undefined : { schema: itemSchema };
}
