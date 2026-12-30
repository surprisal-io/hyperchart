import { useEffect, useMemo, useRef, useState } from "react";
import { CodeLine } from "../../react/components/inspector/code/CodeLine.js";
import { type DrawLine, HighlightedLines } from "../../react/components/inspector/code/HighlightedLines.js";
import { codeLines, MissingText } from "../../react/components/inspector/code/SourceCodeView.js";
import type { CodeSource } from "../../react/components/inspector/code/state-code.js";
import { FullPreDialog } from "../../react/components/inspector/ui/FullPreDialog.js";
import { stripCodeCommentsForDiff } from "../code-comments.js";
import { FoldedLines } from "./FoldedLines.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { diffText, foldUnchanged, type LineKind, type PlacedLine, placed } from "./text-diff.js";

type Extent = "changes" | "file";

const EXTENTS = [
	["changes", "Changes only"],
	["file", "Full file"],
] as const;

const SIGNS: Record<LineKind, string> = { context: " ", added: "+", removed: "−" };

function mappedLineNumber(index: number | undefined, lineNumbers: readonly number[]): number | undefined {
	return index === undefined ? undefined : (lineNumbers[index] ?? index + 1);
}

/** Without the newline that ends the file, with comments stripped so comment edits never show in diffs. */
function strippedFile(source: CodeSource) {
	return stripCodeCommentsForDiff(codeLines(source.text ?? "").join("\n"), source.language);
}

/** How many non-comment lines a change adds and removes. */
export function changedLineCounts(before: CodeSource, after: CodeSource): { added: number; removed: number } {
	const lines = diffText(strippedFile(before).text, strippedFile(after).text);
	const count = (kind: LineKind) => lines.filter((line) => line.kind === kind).length;
	return { added: count("added"), removed: count("removed") };
}

function DiffLines({
	lines,
	extent,
	beforeNumbers,
	afterNumbers,
	drawBefore,
	drawAfter,
}: {
	lines: PlacedLine[];
	extent: Extent;
	beforeNumbers: readonly number[];
	afterNumbers: readonly number[];
	drawBefore: DrawLine;
	drawAfter: DrawLine;
}) {
	const firstChange = useRef<HTMLDivElement>(null);
	const first = lines.find(({ kind }) => kind !== "context");
	useEffect(() => {
		if (extent === "file") {
			firstChange.current?.scrollIntoView({ block: "center" });
		}
	}, [extent]);
	const row = (line: PlacedLine) => (
		<CodeLine
			key={`${line.before}:${line.after}`}
			numbers={[mappedLineNumber(line.before, beforeNumbers), mappedLineNumber(line.after, afterNumbers)]}
			lineRef={line === first ? firstChange : undefined}
			sign={SIGNS[line.kind]}
			className="hcp-code-line"
			data-line={line.kind}
		>
			{line.after === undefined ? drawBefore(line.before ?? 0, line.spans) : drawAfter(line.after, line.spans)}
		</CodeLine>
	);
	if (extent === "file") {
		return lines.map(row);
	}
	return foldUnchanged(lines).map((block) =>
		block.type === "fold" ? (
			<FoldedLines key={block.key} count={block.lines.length}>
				{() => block.lines.map(row)}
			</FoldedLines>
		) : (
			block.lines.map(row)
		),
	);
}

/** Two versions of a file as one highlighted diff, with comments excluded. */
function CodeDiffView({ before, after, extent }: { before: CodeSource; after: CodeSource; extent: Extent }) {
	const oldStripped = useMemo(() => strippedFile(before), [before]);
	const newStripped = useMemo(() => strippedFile(after), [after]);
	const lines = useMemo(
		() => placed(diffText(oldStripped.text, newStripped.text)),
		[oldStripped.text, newStripped.text],
	);
	const missing = [before, after].find(({ text }) => text === undefined);
	if (missing !== undefined) {
		return <MissingText source={missing} />;
	}
	return (
		<HighlightedLines text={oldStripped.text} language={before.language}>
			{(drawBefore) => (
				<HighlightedLines text={newStripped.text} language={after.language}>
					{(drawAfter) => (
						<DiffLines
							lines={lines}
							extent={extent}
							beforeNumbers={oldStripped.lineNumbers}
							afterNumbers={newStripped.lineNumbers}
							drawBefore={drawBefore}
							drawAfter={drawAfter}
						/>
					)}
				</HighlightedLines>
			)}
		</HighlightedLines>
	);
}

export function CodeDiffDialog({
	title,
	before,
	after,
	onClose,
}: {
	title: string;
	before: CodeSource;
	after: CodeSource;
	onClose: () => void;
}) {
	const [extent, setExtent] = useState<Extent>("changes");
	return (
		<FullPreDialog
			title={before.path === after.path ? title : `${before.path} → ${title}`}
			toolbar={
				<div className="text-xs">
					<SegmentedControl options={EXTENTS} value={extent} onChange={setExtent} />
				</div>
			}
			onClose={onClose}
			renderContent={() => <CodeDiffView before={before} after={after} extent={extent} />}
		>
			{after.text ?? ""}
		</FullPreDialog>
	);
}
