import { useMemo } from "react";
import { FoldedLines } from "./FoldedLines.js";
import { type DiffBlock, type DiffLine, diffText, foldUnchanged } from "./text-diff.js";

const SIGNS = { context: " ", added: "+", removed: "−" };

function Line({ line }: { line: DiffLine }) {
	let offset = 0;
	return (
		<div className="hcp-line" data-line={line.kind}>
			<span className="text-[var(--text-muted)]">{SIGNS[line.kind]}</span>
			<span>
				{line.spans.map(({ text, changed }) => {
					const key = offset;
					offset += text.length;
					return changed ? <mark key={key}>{text}</mark> : text;
				})}
			</span>
		</div>
	);
}

function Lines({ lines }: { lines: DiffLine[] }) {
	let number = 0;
	return lines.map((line) => {
		number += 1;
		return <Line key={number} line={line} />;
	});
}

function Block({ block }: { block: DiffBlock }) {
	return block.type === "lines" ? (
		<Lines lines={block.lines} />
	) : (
		<FoldedLines count={block.lines.length}>{() => <Lines lines={block.lines} />}</FoldedLines>
	);
}

/** A unified diff of two texts; equal texts read as plain text. */
export function TextDiff({ before, after }: { before?: string | undefined; after?: string | undefined }) {
	const blocks = useMemo(() => {
		const lines = diffText(before, after);
		return before === after ? [{ type: "lines" as const, key: "all", lines }] : foldUnchanged(lines);
	}, [before, after]);
	return (
		<div className="overflow-hidden whitespace-pre-wrap rounded-lg border border-[var(--border-primary)] bg-[var(--bg-code)] font-mono text-[11px] leading-relaxed text-[var(--text-secondary)]">
			{blocks.map((block) => (
				<Block key={block.key} block={block} />
			))}
		</div>
	);
}
