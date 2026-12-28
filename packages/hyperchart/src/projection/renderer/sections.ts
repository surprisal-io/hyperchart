import type { JsonRecord } from "../document.js";
import { isRecord, schemaText } from "./schema-text.js";

export type ChangeStatus = "added" | "removed" | "modified" | "unchanged";

/** One titled part of an item, as text on each side; a side without the part is undefined. */
export interface Section {
	key: string;
	title: string;
	status: ChangeStatus;
	before?: string;
	after?: string;
}

const TITLES: Record<string, string> = {
	prompt: "Task prompt",
	action: "Action",
	reads: "Reads",
	inputs: "Input",
	map: "Map over",
	reentry: "Re-entry",
	retryFrom: "Retry from",
	validation: "Validation",
	artifacts: "Artifact",
	reply: "Reply schema",
	emits: "Emits",
	final: "Final outcome",
	protocol: "Message",
	inputSchema: "Input schema",
	instructions: "Agent instructions",
	args: "Chart argument",
	completions: "Completion",
	constants: "Chart constants",
};

/** Fields holding one named part per key, each compared on its own. */
const NAMED_PARTS = new Set(["inputs", "artifacts", "protocol", "args"]);
const SCHEMA_FIELDS = new Set(["schema", "reply", "inputSchema"]);
const NO_DATA: JsonRecord = {};

export function sameValue(left: unknown, right: unknown): boolean {
	if (left === right) {
		return true;
	}
	if (Array.isArray(left) && Array.isArray(right)) {
		return left.length === right.length && left.every((item, index) => sameValue(item, right[index]));
	}
	if (!isRecord(left) || !isRecord(right)) {
		return false;
	}
	const keys = Object.keys(left);
	return (
		keys.length === Object.keys(right).length && keys.every((key) => key in right && sameValue(left[key], right[key]))
	);
}

export function statusOf(before: unknown, after: unknown): ChangeStatus {
	if (before === undefined) {
		return after === undefined ? "unchanged" : "added";
	}
	if (after === undefined) {
		return "removed";
	}
	return sameValue(before, after) ? "unchanged" : "modified";
}

function isScalarList(value: unknown): value is unknown[] {
	return Array.isArray(value) && value.every((item) => typeof item !== "object" || item === null);
}

function isMessageReply(value: unknown): boolean {
	return isRecord(value) && (value.kind === "void" || value.kind === "single" || value.kind === "named");
}

function fieldText(name: string, value: unknown): string {
	if (SCHEMA_FIELDS.has(name) && !isMessageReply(value)) {
		return `${name}: ${schemaText(value)}`;
	}
	const text = valueText(value);
	return text.includes("\n") ? `${name}:\n${text.replaceAll(/^/gm, "  ")}` : `${name}: ${text}`;
}

/** Any authored value as readable lines; multi-line strings keep their own lines. */
function valueText(value: unknown): string {
	if (typeof value === "string") {
		return value;
	}
	if (isScalarList(value)) {
		return value.length === 0 ? "[]" : value.join(", ");
	}
	if (Array.isArray(value)) {
		return value.map(valueText).join("\n\n");
	}
	if (isRecord(value)) {
		return Object.entries(value)
			.map(([name, child]) => fieldText(name, child))
			.join("\n");
	}
	return JSON.stringify(value) ?? "";
}

function sectionText(key: string, value: unknown): string {
	return SCHEMA_FIELDS.has(key) ? schemaText(value) : valueText(value);
}

function section(key: string, title: string, field: string, before: unknown, after: unknown): Section {
	const status = statusOf(before, after);
	const read = (toText: (value: unknown) => string): Section => ({
		key,
		title,
		status,
		...(before === undefined ? {} : { before: toText(before) }),
		...(after === undefined ? {} : { after: toText(after) }),
	});
	const readable = read((value) => sectionText(field, value));
	// The readable text must never hide a change; the raw value shows whatever it leaves out.
	return status === "modified" && readable.before === readable.after
		? read((value) => JSON.stringify(value, null, 2))
		: readable;
}

function unionKeys(before: JsonRecord, after: JsonRecord): string[] {
	return [...new Set([...Object.keys(after), ...Object.keys(before)])];
}

function namedParts(field: string, before: unknown, after: unknown): Section[] {
	const left = isRecord(before) ? before : NO_DATA;
	const right = isRecord(after) ? after : NO_DATA;
	return unionKeys(left, right).map((name) =>
		section(`${field}.${name}`, `${TITLES[field]} · ${name}`, field, left[name], right[name]),
	);
}

/** Emitted events are a list, matched by event name. */
function byEvent(value: unknown): JsonRecord | undefined {
	return Array.isArray(value) ? Object.fromEntries(value.map((item) => [String(item.event), item])) : undefined;
}

function fieldSections(field: string, before: unknown, after: unknown): Section[] {
	if (NAMED_PARTS.has(field)) {
		return namedParts(field, before, after);
	}
	if (field === "emits") {
		return namedParts(field, byEvent(before), byEvent(after));
	}
	return [section(field, TITLES[field] ?? field, field, before, after)];
}

const READING_ORDER = Object.keys(TITLES);

/** Untitled fields are plain settings, such as a state's type; they come first. */
function fieldOrder(field: string): number {
	return READING_ORDER.indexOf(field);
}

/** Every field of an item's data as sections, in reading order. */
export function itemSections(before: JsonRecord | undefined, after: JsonRecord | undefined): Section[] {
	const left = before ?? NO_DATA;
	const right = after ?? NO_DATA;
	return unionKeys(left, right)
		.sort((one, other) => fieldOrder(one) - fieldOrder(other))
		.flatMap((field) => fieldSections(field, left[field], right[field]));
}
