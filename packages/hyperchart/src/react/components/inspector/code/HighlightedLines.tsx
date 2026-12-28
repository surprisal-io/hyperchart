import { type ReactNode, useMemo } from "react";
import { createElement, Prism as SyntaxHighlighter } from "react-syntax-highlighter";
import { getSyntaxTheme } from "../../../support/syntax-theme.js";
import { useHyperchartTheme } from "../../../support/theme-context.js";

type HighlighterRenderer = NonNullable<React.ComponentProps<typeof SyntaxHighlighter>["renderer"]>;
type Rows = Parameters<HighlighterRenderer>[0];
type RowNode = Rows["rows"][number];

/** A stretch of one line that reads the same; `changed` marks what a diff points out. */
export interface LineSpan {
	text: string;
	changed: boolean;
}

/** Draws one highlighted line, by its index, cut into the given spans; without them, whole. */
export type DrawLine = (index: number, spans?: readonly LineSpan[]) => ReactNode;

interface Token {
	text: string;
	className: string[];
}

function tokensOf(node: RowNode, inherited: string[] = []): Token[] {
	const className = [...inherited, ...(node.properties?.className ?? [])];
	return node.type === "text"
		? [{ text: String(node.value ?? "").replace(/\n$/, ""), className }]
		: (node.children ?? []).flatMap((child) => tokensOf(child, className));
}

/** Cuts tokens where spans begin and end, so that a mark never spans two colors of the syntax. */
function cut(tokens: readonly Token[], spans: readonly LineSpan[]): (Token & { changed: boolean })[] {
	const pieces: (Token & { changed: boolean })[] = [];
	let span = 0;
	let left = spans[0]?.text.length ?? 0;
	for (const { text, className } of tokens) {
		let rest = text;
		while (rest !== "") {
			while (left === 0 && span < spans.length - 1) {
				span += 1;
				left = spans[span]?.text.length ?? 0;
			}
			const length = left === 0 ? rest.length : Math.min(left, rest.length);
			pieces.push({ text: rest.slice(0, length), className, changed: spans[span]?.changed ?? false });
			rest = rest.slice(length);
			left = Math.max(0, left - length);
		}
	}
	return pieces;
}

function drawTokens({ rows, stylesheet, useInlineStyles }: Rows): DrawLine {
	return (index, spans) => {
		const row = rows[index];
		const tokens = row === undefined ? [] : tokensOf(row);
		let offset = 0;
		return cut(tokens, spans ?? [{ text: tokens.map(({ text }) => text).join(""), changed: false }]).map((piece) => {
			const key = offset;
			offset += piece.text.length;
			const element = createElement({
				node: {
					type: "element",
					tagName: "span",
					properties: { className: piece.className },
					children: [{ type: "text", value: piece.text }],
				},
				stylesheet,
				useInlineStyles,
				key,
			});
			return piece.changed ? <mark key={key}>{element}</mark> : element;
		});
	};
}

/** Highlights a text and leaves its lines to the caller, who lays them out as a file or as a diff. */
export function HighlightedLines({
	text,
	language,
	fontSize = "0.75rem",
	children,
}: {
	text: string;
	language: string;
	fontSize?: string;
	children: (draw: DrawLine) => ReactNode;
}) {
	const { resolved, themeName } = useHyperchartTheme();
	const syntaxStyle = useMemo(() => getSyntaxTheme(resolved, themeName), [resolved, themeName]);
	return (
		<SyntaxHighlighter
			style={syntaxStyle}
			language={language}
			PreTag="div"
			CodeTag="div"
			customStyle={{ margin: 0, padding: 0, background: "transparent", fontSize, lineHeight: 1.55 }}
			codeTagProps={{ style: { background: "transparent", whiteSpace: "pre-wrap" } }}
			renderer={(rows) => children(drawTokens(rows))}
		>
			{text}
		</SyntaxHighlighter>
	);
}
