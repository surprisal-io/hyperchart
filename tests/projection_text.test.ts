import { describe, expect, it } from "vitest";
import { schemaText } from "../packages/hyperchart/src/projection/renderer/schema-text.js";
import { itemSections } from "../packages/hyperchart/src/projection/renderer/sections.js";
import { type DiffLine, diffText, foldUnchanged } from "../packages/hyperchart/src/projection/renderer/text-diff.js";

const plainText = (line: DiffLine | undefined) => line?.spans.map(({ text }) => text).join("");
const kinds = (before: string | undefined, after: string | undefined) =>
	diffText(before, after).map((line) => [line.kind, plainText(line)]);

describe("text diff", () => {
	it("marks the words an edited line changed", () => {
		const [removed, added] = diffText("at most 8 calls", "at most 12 calls");
		expect(removed?.spans).toEqual([
			{ text: "at most ", changed: false },
			{ text: "8", changed: true },
			{ text: " calls", changed: false },
		]);
		expect(plainText(added)).toBe("at most 12 calls");
	});

	it("keeps unrelated lines whole", () => {
		const [removed] = diffText("Read the notebook first.", "Stop.");
		expect(removed?.spans).toEqual([{ text: "Read the notebook first.", changed: false }]);
	});

	it("rebuilds both texts from its lines", () => {
		const before = "a\nb\nc\nd\ne";
		const after = "a\nx\nc\ne\nf";
		const without = (other: string) =>
			kinds(before, after)
				.filter(([kind]) => kind !== other)
				.map(([, text]) => text)
				.join("\n");
		expect(without("added")).toBe(before);
		expect(without("removed")).toBe(after);
	});

	it("treats a missing side as nothing, not as an empty line", () => {
		expect(kinds(undefined, "a\nb")).toEqual([
			["added", "a"],
			["added", "b"],
		]);
	});

	it("folds the unchanged lines away from a change", () => {
		const numbered = Array.from({ length: 30 }, (_, index) => `line ${index}`);
		const edited = numbered.map((line, index) => (index === 15 ? "changed" : line));
		const blocks = foldUnchanged(diffText(numbered.join("\n"), edited.join("\n")));
		expect(blocks.map(({ type, lines }) => [type, lines.length])).toEqual([
			["fold", 12],
			["lines", 8],
			["fold", 11],
		]);
	});
});

describe("schema text", () => {
	it("keeps constraints, defaults and descriptions", () => {
		expect(
			schemaText({
				type: "object",
				additionalProperties: false,
				required: ["title"],
				properties: {
					title: { type: "string", maxLength: 72, description: "Short." },
					count: { type: "integer", minimum: Number.MIN_SAFE_INTEGER, maximum: 4, default: 1 },
					kind: { anyOf: [{ const: "a" }, { type: "null" }] },
				},
			}),
		).toBe(`{
  // Short.
  title: string (maxLength: 72)
  count?: integer (maximum: 4, default: 1)
  kind?: "a" | null
}`);
	});
});

describe("sections", () => {
	it("compares inputs one by one", () => {
		const input = (maximum: number) => ({ required: true, schema: { type: "integer", maximum } });
		const sections = itemSections(
			{ inputs: { attempt: input(3), old: input(1) } },
			{ inputs: { attempt: input(4), fresh: input(1) } },
		);
		expect(sections.map(({ title, status }) => [title, status])).toEqual([
			["Input · attempt", "modified"],
			["Input · fresh", "added"],
			["Input · old", "removed"],
		]);
	});

	it("falls back to the raw value when the readable text hides a change", () => {
		const [section] = itemSections(
			{ reply: { type: "string", anyOf: [{ const: 1 }] } },
			{ reply: { type: "number", anyOf: [{ const: 1 }] } },
		);
		expect(section?.before).not.toBe(section?.after);
	});
});
