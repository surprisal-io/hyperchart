import { type ReactNode, useMemo } from "react";
import { HighlightedLines } from "../../react/components/inspector/code/HighlightedLines.js";
import { FoldedLines } from "./FoldedLines.js";
import { type DiffBlock, diffText, foldUnchanged, type PlacedLine, placed } from "./text-diff.js";

const SIGNS = { context: " ", added: "+", removed: "−" };

type DrawPlacedLine = (line: PlacedLine) => ReactNode;

function plainLine(line: PlacedLine): ReactNode {
	let offset = 0;
	return line.spans.map(({ text, changed }) => {
		const key = offset;
		offset += text.length;
		return changed ? <mark key={key}>{text}</mark> : text;
	});
}

function Line({ line, draw }: { line: PlacedLine; draw: DrawPlacedLine }) {
	return (
		<div className="hcp-line" data-line={line.kind}>
			<span className="text-[var(--text-muted)]">{SIGNS[line.kind]}</span>
			<span>{draw(line)}</span>
		</div>
	);
}

function Lines({ lines, draw }: { lines: PlacedLine[]; draw: DrawPlacedLine }) {
	let number = 0;
	return lines.map((line) => {
		number += 1;
		return <Line key={number} line={line} draw={draw} />;
	});
}

function Block({ block, draw }: { block: DiffBlock<PlacedLine>; draw: DrawPlacedLine }) {
	return block.type === "lines" ? (
		<Lines lines={block.lines} draw={draw} />
	) : (
		<FoldedLines count={block.lines.length}>{() => <Lines lines={block.lines} draw={draw} />}</FoldedLines>
	);
}

/** A unified diff of two texts; equal texts read as plain text. */
export function TextDiff({
	before,
	after,
	language,
}: {
	before?: string | undefined;
	after?: string | undefined;
	language?: string | undefined;
}) {
	const blocks = useMemo(() => {
		const lines = placed(diffText(before, after));
		return before === after ? [{ type: "lines" as const, key: "all", lines }] : foldUnchanged(lines);
	}, [before, after]);
	const renderBlocks = (draw: DrawPlacedLine) =>
		blocks.map((block) => <Block key={block.key} block={block} draw={draw} />);
	return (
		<div className="overflow-hidden whitespace-pre-wrap rounded-lg border border-[var(--border-primary)] bg-[var(--bg-code)] font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
			{language === undefined ? (
				renderBlocks(plainLine)
			) : (
				<HighlightedLines text={before ?? ""} language={language} fontSize="inherit">
					{(drawBefore) => (
						<HighlightedLines text={after ?? ""} language={language} fontSize="inherit">
							{(drawAfter) =>
								renderBlocks((line) =>
									line.after === undefined
										? drawBefore(line.before ?? 0, line.spans)
										: drawAfter(line.after, line.spans),
								)
							}
						</HighlightedLines>
					)}
				</HighlightedLines>
			)}
		</div>
	);
}
