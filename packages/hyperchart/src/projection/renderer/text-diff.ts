import type { LineSpan } from "../../react/components/inspector/code/HighlightedLines.js";

export type LineKind = "context" | "added" | "removed";

export interface DiffLine {
	kind: LineKind;
	spans: LineSpan[];
}

/** A line of a diff with the 0-based index it has in each version. */
export interface PlacedLine extends DiffLine {
	before?: number;
	after?: number;
}

export function placed(lines: readonly DiffLine[]): PlacedLine[] {
	let before = 0;
	let after = 0;
	const result: PlacedLine[] = [];
	for (const line of lines) {
		result.push({
			...line,
			...(line.kind !== "added" && { before }),
			...(line.kind !== "removed" && { after }),
		});
		before += line.kind === "added" ? 0 : 1;
		after += line.kind === "removed" ? 0 : 1;
	}
	return result;
}

export interface DiffBlock<Line extends DiffLine = DiffLine> {
	type: "lines" | "fold";
	key: string;
	lines: Line[];
}

type Edit<T> = { kind: LineKind; item: T };

function commonPrefix<T>(before: readonly T[], after: readonly T[]): number {
	const limit = Math.min(before.length, after.length);
	let length = 0;
	while (length < limit && before[length] === after[length]) {
		length += 1;
	}
	return length;
}

function commonSuffix<T>(before: readonly T[], after: readonly T[], prefix: number): number {
	const limit = Math.min(before.length, after.length) - prefix;
	let length = 0;
	while (length < limit && before[before.length - 1 - length] === after[after.length - 1 - length]) {
		length += 1;
	}
	return length;
}

function subsequenceLengths<T>(before: readonly T[], after: readonly T[]): Uint32Array[] {
	const table = Array.from({ length: before.length + 1 }, () => new Uint32Array(after.length + 1));
	for (let row = before.length - 1; row >= 0; row -= 1) {
		const current = table[row] as Uint32Array;
		const next = table[row + 1] as Uint32Array;
		for (let column = after.length - 1; column >= 0; column -= 1) {
			current[column] =
				before[row] === after[column]
					? (next[column + 1] as number) + 1
					: Math.max(next[column] as number, current[column + 1] as number);
		}
	}
	return table;
}

function middleEdits<T>(before: readonly T[], after: readonly T[]): Edit<T>[] {
	const table = subsequenceLengths(before, after);
	const edits: Edit<T>[] = [];
	let row = 0;
	let column = 0;
	while (row < before.length && column < after.length) {
		if (before[row] === after[column]) {
			edits.push({ kind: "context", item: after[column] as T });
			row += 1;
			column += 1;
		} else if ((table[row + 1]?.[column] as number) >= (table[row]?.[column + 1] as number)) {
			edits.push({ kind: "removed", item: before[row] as T });
			row += 1;
		} else {
			edits.push({ kind: "added", item: after[column] as T });
			column += 1;
		}
	}
	return [
		...edits,
		...before.slice(row).map((item): Edit<T> => ({ kind: "removed", item })),
		...after.slice(column).map((item): Edit<T> => ({ kind: "added", item })),
	];
}

/** Longest-common-subsequence edits from `before` to `after`. */
function diffSequence<T>(before: readonly T[], after: readonly T[]): Edit<T>[] {
	const prefix = commonPrefix(before, after);
	const suffix = commonSuffix(before, after, prefix);
	const context = (item: T): Edit<T> => ({ kind: "context", item });
	return [
		...after.slice(0, prefix).map(context),
		...middleEdits(before.slice(prefix, before.length - suffix), after.slice(prefix, after.length - suffix)),
		...after.slice(after.length - suffix).map(context),
	];
}

function words(line: string): string[] {
	return line.match(/\s+|[\p{L}\p{N}_]+|[^\s\p{L}\p{N}_]/gu) ?? [];
}

function spansOf(edits: Edit<string>[], side: "added" | "removed"): LineSpan[] {
	const spans: LineSpan[] = [];
	for (const { kind, item } of edits) {
		if (kind !== "context" && kind !== side) {
			continue;
		}
		const changed = kind === side;
		const last = spans.at(-1);
		if (last?.changed === changed) {
			last.text += item;
		} else {
			spans.push({ text: item, changed });
		}
	}
	return spans;
}

function plain(kind: LineKind, text: string): DiffLine {
	return { kind, spans: [{ text, changed: false }] };
}

/** Marks the words that differ, unless the two lines share too little to be one edited line. */
function rewrittenLine(before: string, after: string): [DiffLine, DiffLine] {
	const edits = diffSequence(words(before), words(after));
	const shared = edits
		.filter(({ kind, item }) => kind === "context" && item.trim() !== "")
		.reduce((length, { item }) => length + item.length, 0);
	if (shared * 2 < Math.max(before.trim().length, after.trim().length)) {
		return [plain("removed", before), plain("added", after)];
	}
	return [
		{ kind: "removed", spans: spansOf(edits, "removed") },
		{ kind: "added", spans: spansOf(edits, "added") },
	];
}

function replacedLines(removed: string[], added: string[]): DiffLine[] {
	const pairs = removed.slice(0, added.length).map((line, index) => rewrittenLine(line, added[index] as string));
	return [
		...pairs.map(([before]) => before),
		...removed.slice(pairs.length).map((line) => plain("removed", line)),
		...pairs.map(([, after]) => after),
		...added.slice(pairs.length).map((line) => plain("added", line)),
	];
}

export function diffText(before: string | undefined, after: string | undefined): DiffLine[] {
	const edits = diffSequence(
		before === undefined ? [] : before.split("\n"),
		after === undefined ? [] : after.split("\n"),
	);
	const lines: DiffLine[] = [];
	let removed: string[] = [];
	let added: string[] = [];
	const flush = () => {
		lines.push(...replacedLines(removed, added));
		removed = [];
		added = [];
	};
	for (const { kind, item } of edits) {
		switch (kind) {
			case "removed":
				removed.push(item);
				break;
			case "added":
				added.push(item);
				break;
			case "context":
				flush();
				lines.push(plain("context", item));
				break;
		}
	}
	flush();
	return lines;
}

const CONTEXT_LINES = 3;
/** Folding fewer lines than this saves no space over showing them. */
const SMALLEST_FOLD = 4;

function nearChange(lines: DiffLine[]): boolean[] {
	const near = lines.map(() => false);
	lines.forEach((line, index) => {
		if (line.kind !== "context") {
			near.fill(true, Math.max(0, index - CONTEXT_LINES), index + CONTEXT_LINES + 1);
		}
	});
	return near;
}

/** Splits a diff into shown lines and folded runs of unchanged ones. */
export function foldUnchanged<Line extends DiffLine>(lines: Line[]): DiffBlock<Line>[] {
	const near = nearChange(lines);
	const blocks: DiffBlock<Line>[] = [];
	let start = 0;
	while (start < lines.length) {
		let end = start;
		while (end < lines.length && near[end] === near[start]) {
			end += 1;
		}
		const folded = near[start] === false && end - start >= SMALLEST_FOLD;
		blocks.push({
			type: folded ? "fold" : "lines",
			key: `${start}-${end}`,
			lines: lines.slice(start, end),
		});
		start = end;
	}
	return blocks;
}
