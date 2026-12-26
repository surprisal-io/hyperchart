import { useEffect, useMemo, useRef, useState } from "react";
import { CodeLine } from "../../react/components/inspector/code/CodeLine.js";
import { type DrawLine, HighlightedLines } from "../../react/components/inspector/code/HighlightedLines.js";
import { codeLines, MissingText } from "../../react/components/inspector/code/SourceCodeView.js";
import type { CodeSource } from "../../react/components/inspector/code/state-code.js";
import { FullPreDialog } from "../../react/components/inspector/ui/FullPreDialog.js";
import { FoldedLines } from "./FoldedLines.js";
import { SegmentedControl } from "./SegmentedControl.js";
import { type DiffLine, diffText, foldUnchanged, type LineKind } from "./text-diff.js";

type Extent = "changes" | "file";

const EXTENTS = [
	["changes", "Changes only"],
	["file", "Full file"],
] as const;

/** A line of a diff with the index it has in each file. */
interface PlacedLine extends DiffLine {
	before?: number;
	after?: number;
}

function placed(lines: readonly DiffLine[]): PlacedLine[] {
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

const SIGNS: Record<LineKind, string> = { context: " ", added: "+", removed: "−" };

function lineNumber(index: number | undefined): number | undefined {
	return index === undefined ? undefined : index + 1;
}

/** How many lines a change adds and removes. */
export function changedLineCounts(before: CodeSource, after: CodeSource): { added: number; removed: number } {
	const lines = diffText(fileText(before), fileText(after));
	const count = (kind: LineKind) => lines.filter((line) => line.kind === kind).length;
	return { added: count("added"), removed: count("removed") };
}

/** Without the newline that ends the file, so it reads as the plain view does. */
function fileText({ text = "" }: CodeSource): string {
	return codeLines(text).join("\n");
}

function DiffLines({
	lines,
	extent,
	drawBefore,
	drawAfter,
}: {
	lines: PlacedLine[];
	extent: Extent;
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
			numbers={[lineNumber(line.before), lineNumber(line.after)]}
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

/** Two versions of a file as one highlighted diff. */
function CodeDiffView({ before, after, extent }: { before: CodeSource; after: CodeSource; extent: Extent }) {
	const oldText = fileText(before);
	const newText = fileText(after);
	const lines = useMemo(() => placed(diffText(oldText, newText)), [oldText, newText]);
	const missing = [before, after].find(({ text }) => text === undefined);
	if (missing !== undefined) {
		return <MissingText source={missing} />;
	}
	return (
		<HighlightedLines text={oldText} language={before.language}>
			{(drawBefore) => (
				<HighlightedLines text={newText} language={after.language}>
					{(drawAfter) => <DiffLines lines={lines} extent={extent} drawBefore={drawBefore} drawAfter={drawAfter} />}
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
