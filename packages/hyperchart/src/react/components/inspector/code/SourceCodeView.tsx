import { useEffect, useMemo, useRef } from "react";
import { CodeLine } from "./CodeLine.js";
import { exportedLines } from "./exported-lines.js";
import { HighlightedLines } from "./HighlightedLines.js";
import type { CodeSource } from "./state-code.js";

const KIBIBYTE = 1024;

/** Lines of a text; the newline that ends a file starts no line of its own. */
export function codeLines(text: string): string[] {
	return text.replace(/\n$/, "").split("\n");
}

export function MissingText({ source }: { source: CodeSource }) {
	return (
		<p className="p-3 text-xs text-[var(--text-muted)]">
			{source.path} is {Math.ceil(source.bytes / KIBIBYTE)} KB, too large to show here.
		</p>
	);
}

/** A whole file, opened at the function the state calls, which is set off from the rest. */
export function SourceCodeView({ source }: { source: CodeSource }) {
	const { text, language, export: exportName } = source;
	const firstLine = useRef<HTMLDivElement>(null);
	const range = useMemo(
		() => (text === undefined || exportName === undefined ? undefined : exportedLines(text, exportName, language)),
		[text, exportName, language],
	);
	useEffect(() => {
		if (range !== undefined) {
			firstLine.current?.scrollIntoView({ block: "start" });
		}
	}, [range]);
	if (text === undefined) {
		return <MissingText source={source} />;
	}
	return (
		<HighlightedLines text={text} language={language}>
			{(draw) =>
				codeLines(text).map((_, index) => {
					const number = index + 1;
					const called = range !== undefined && number >= range.first && number <= range.last;
					return (
						<CodeLine
							key={number}
							numbers={[number]}
							lineRef={number === range?.first ? firstLine : undefined}
							className={`border-l-2 ${called ? "border-blue-500/60 bg-blue-500/10" : "border-transparent"}`}
							data-called={called ? "" : undefined}
						>
							{draw(index)}
						</CodeLine>
					);
				})
			}
		</HighlightedLines>
	);
}
