/**
 * Comment stripping for script and module source files in Hyperchart projection diffs.
 * Pure TypeScript with no Node dependencies so it runs identically in both the extractor and the browser renderer.
 */

export interface StrippedCode {
	text: string;
	/** 1-based original file line number for each line in `text`. */
	lineNumbers: number[];
}

type CommentSyntax = "js" | "go" | "rust" | "php" | "hash" | "powershell" | "sql" | "lua" | "none";

interface ScannedLine {
	lineNumber: number;
	code: string;
	hadComment: boolean;
	inString: boolean;
}

const REGEX_PRECEDING_KEYWORDS = new Set([
	"return",
	"case",
	"throw",
	"in",
	"of",
	"typeof",
	"void",
	"delete",
	"new",
	"yield",
	"await",
	"else",
	"do",
	"export",
	"default",
]);

const REGEX_PRECEDING_CHARS = new Set([
	"(",
	"[",
	"{",
	",",
	";",
	":",
	"?",
	"=",
	"!",
	"&",
	"|",
	"^",
	"~",
	"+",
	"-",
	"*",
	"%",
	"<",
	">",
]);

function syntaxOf(language: string): CommentSyntax {
	switch (language) {
		case "typescript":
		case "tsx":
		case "javascript":
		case "jsx":
			return "js";
		case "go":
			return "go";
		case "rust":
			return "rust";
		case "php":
			return "php";
		case "bash":
		case "python":
		case "ruby":
		case "perl":
			return "hash";
		case "powershell":
			return "powershell";
		case "sql":
			return "sql";
		case "lua":
			return "lua";
		default:
			return "none";
	}
}

function isWordChar(ch: string): boolean {
	return /[A-Za-z0-9_$]/.test(ch);
}

function canStartRegex(prevToken: string): boolean {
	return prevToken === "" || REGEX_PRECEDING_CHARS.has(prevToken) || REGEX_PRECEDING_KEYWORDS.has(prevToken);
}

function needsSeparatorSpace(codeSoFar: string, nextChar: string | undefined): boolean {
	if (codeSoFar.length === 0 || nextChar === undefined) {
		return false;
	}
	const lastChar = codeSoFar[codeSoFar.length - 1] ?? "";
	if (/\s/.test(lastChar) || /\s/.test(nextChar)) {
		return false;
	}
	return isWordChar(lastChar) && isWordChar(nextChar);
}

function luaBracketEquals(source: string, start: number): number | undefined {
	if (source[start] !== "[") {
		return undefined;
	}
	let idx = start + 1;
	while (source[idx] === "=") {
		idx += 1;
	}
	return source[idx] === "[" ? idx - start - 1 : undefined;
}

function scanLines(rawText: string, language: string): ScannedLine[] {
	const normalized = rawText.replace(/\r\n?/g, "\n").replace(/\n$/, "");
	const syntax = syntaxOf(language);
	const rawLines = normalized.split("\n");
	if (syntax === "none") {
		return rawLines.map((code, index) => ({
			lineNumber: index + 1,
			code,
			hadComment: false,
			inString: false,
		}));
	}

	const lines: ScannedLine[] = [{ lineNumber: 1, code: "", hadComment: false, inString: false }];
	let current = lines[0] as ScannedLine;

	const pushNewline = (inString: boolean) => {
		current = { lineNumber: lines.length + 1, code: "", hadComment: false, inString };
		lines.push(current);
	};

	const emitChar = (ch: string, inString = false) => {
		if (ch === "\n") {
			pushNewline(inString);
		} else {
			current.code += ch;
		}
	};

	let i = 0;
	const n = normalized.length;

	// Preserve an executable shebang on line 1.
	if (normalized.startsWith("#!")) {
		while (i < n && normalized[i] !== "\n") {
			current.code += normalized[i];
			i += 1;
		}
	}

	let prevToken = "";
	const templateBraceStack: number[] = [];

	const scanQuotedString = (quote: string, allowEscape: boolean, doubleQuoteEscape = false) => {
		emitChar(normalized[i] as string, true);
		i += 1;
		while (i < n) {
			const ch = normalized[i] as string;
			if (allowEscape && ch === "\\" && i + 1 < n) {
				emitChar(ch, true);
				emitChar(normalized[i + 1] as string, true);
				i += 2;
				continue;
			}
			if (doubleQuoteEscape && ch === quote && normalized[i + 1] === quote) {
				emitChar(ch, true);
				emitChar(ch, true);
				i += 2;
				continue;
			}
			emitChar(ch, ch !== quote);
			i += 1;
			if (ch === quote) {
				break;
			}
		}
		prevToken = quote;
	};

	const scanTripleString = (quote: string) => {
		const delim = quote.repeat(3);
		current.code += delim;
		i += 3;
		while (i < n) {
			const ch = normalized[i] as string;
			if (ch === "\\" && i + 1 < n) {
				emitChar(ch, true);
				emitChar(normalized[i + 1] as string, true);
				i += 2;
				continue;
			}
			if (normalized.startsWith(delim, i)) {
				current.code += delim;
				i += 3;
				break;
			}
			emitChar(ch, true);
			i += 1;
		}
		prevToken = quote;
	};

	const scanTemplateLiteral = () => {
		emitChar("`", true);
		i += 1;
		while (i < n) {
			const ch = normalized[i] as string;
			if (ch === "\\" && i + 1 < n) {
				emitChar(ch, true);
				emitChar(normalized[i + 1] as string, true);
				i += 2;
				continue;
			}
			if (ch === "`") {
				emitChar("`", false);
				i += 1;
				prevToken = "`";
				return;
			}
			if (ch === "$" && normalized[i + 1] === "{") {
				current.code += "${";
				i += 2;
				templateBraceStack.push(1);
				prevToken = "{";
				return;
			}
			emitChar(ch, true);
			i += 1;
		}
		prevToken = "`";
	};

	const scanRegexLiteral = () => {
		current.code += "/";
		i += 1;
		let inCharClass = false;
		while (i < n) {
			const ch = normalized[i] as string;
			if (ch === "\n") {
				break;
			}
			if (ch === "\\" && i + 1 < n && normalized[i + 1] !== "\n") {
				current.code += ch + (normalized[i + 1] as string);
				i += 2;
				continue;
			}
			if (ch === "[") {
				inCharClass = true;
			} else if (ch === "]") {
				inCharClass = false;
			} else if (ch === "/" && !inCharClass) {
				current.code += "/";
				i += 1;
				while (i < n && /[a-z]/i.test(normalized[i] as string)) {
					current.code += normalized[i];
					i += 1;
				}
				break;
			}
			current.code += ch;
			i += 1;
		}
		prevToken = "/";
	};

	const skipLineComment = () => {
		current.hadComment = true;
		while (i < n && normalized[i] !== "\n") {
			i += 1;
		}
	};

	const skipBlockComment = (open: string, close: string, nested: boolean) => {
		const startLine = current.lineNumber;
		current.hadComment = true;
		i += open.length;
		let depth = 1;
		while (i < n && depth > 0) {
			if (nested && normalized.startsWith(open, i)) {
				depth += 1;
				i += open.length;
				continue;
			}
			if (normalized.startsWith(close, i)) {
				depth -= 1;
				i += close.length;
				continue;
			}
			if (normalized[i] === "\n") {
				pushNewline(false);
				current.hadComment = true;
			}
			i += 1;
		}
		if (current.lineNumber === startLine && needsSeparatorSpace(current.code, normalized[i])) {
			current.code += " ";
		}
	};

	const isRustCharLiteral = (): boolean => {
		if (normalized[i + 1] === "\\") {
			const end = normalized.indexOf("'", i + 2);
			const nl = normalized.indexOf("\n", i + 1);
			return end !== -1 && (nl === -1 || end < nl) && end - i <= 12;
		}
		return i + 2 < n && normalized[i + 1] !== "\n" && normalized[i + 2] === "'";
	};

	while (i < n) {
		const ch = normalized[i] as string;
		const next = normalized[i + 1];

		if (ch === "\n") {
			pushNewline(false);
			i += 1;
			continue;
		}

		// Handle comments first per syntax family.
		switch (syntax) {
			case "js":
			case "go":
			case "rust":
			case "php":
				if (ch === "/" && next === "/") {
					skipLineComment();
					continue;
				}
				if (ch === "/" && next === "*") {
					skipBlockComment("/*", "*/", syntax === "rust");
					continue;
				}
				if (syntax === "php" && ch === "#") {
					skipLineComment();
					continue;
				}
				break;
			case "hash":
				if (ch === "#") {
					skipLineComment();
					continue;
				}
				break;
			case "powershell":
				if (ch === "<" && next === "#") {
					skipBlockComment("<#", "#>", false);
					continue;
				}
				if (ch === "#") {
					skipLineComment();
					continue;
				}
				break;
			case "sql":
				if (ch === "-" && next === "-") {
					skipLineComment();
					continue;
				}
				if (ch === "/" && next === "*") {
					skipBlockComment("/*", "*/", false);
					continue;
				}
				break;
			case "lua":
				if (ch === "-" && next === "-") {
					const eq = luaBracketEquals(normalized, i + 2);
					if (eq !== undefined) {
						skipBlockComment(`--[${"=".repeat(eq)}[`, `]${"=".repeat(eq)}]`, false);
					} else {
						skipLineComment();
					}
					continue;
				}
				break;
		}

		// Handle string & regex literals so comment markers inside them are preserved.
		if (language === "python" && (ch === '"' || ch === "'") && normalized.startsWith(ch.repeat(3), i)) {
			scanTripleString(ch);
			continue;
		}
		if (syntax === "js" && ch === "`") {
			scanTemplateLiteral();
			continue;
		}
		if (syntax === "go" && ch === "`") {
			scanQuotedString("`", false);
			continue;
		}
		if (syntax === "lua" && ch === "[") {
			const eq = luaBracketEquals(normalized, i);
			if (eq !== undefined) {
				const open = `[${"=".repeat(eq)}[`;
				const close = `]${"=".repeat(eq)}]`;
				current.code += open;
				i += open.length;
				while (i < n) {
					if (normalized.startsWith(close, i)) {
						current.code += close;
						i += close.length;
						break;
					}
					emitChar(normalized[i] as string, true);
					i += 1;
				}
				prevToken = "]";
				continue;
			}
		}
		if (ch === '"') {
			scanQuotedString('"', syntax !== "sql", syntax === "sql");
			continue;
		}
		if (ch === "'") {
			if (syntax === "rust" && !isRustCharLiteral()) {
				current.code += ch;
				prevToken = ch;
				i += 1;
				continue;
			}
			const noBackslashEscape = language === "bash" || language === "powershell" || syntax === "sql";
			scanQuotedString("'", !noBackslashEscape, syntax === "sql");
			continue;
		}
		if (syntax === "js" && ch === "/" && canStartRegex(prevToken)) {
			scanRegexLiteral();
			continue;
		}

		// Handle JS template literal `${ ... }` brace matching.
		if (syntax === "js" && templateBraceStack.length > 0) {
			if (ch === "{") {
				templateBraceStack[templateBraceStack.length - 1] =
					(templateBraceStack[templateBraceStack.length - 1] as number) + 1;
			} else if (ch === "}") {
				const remaining = (templateBraceStack[templateBraceStack.length - 1] as number) - 1;
				if (remaining === 0) {
					templateBraceStack.pop();
					current.code += "}";
					// Re-enter template literal scanning starting from the character after `}`.
					// Advance `i` past `}` and scan template tail directly.
					i += 1;
					while (i < n) {
						const tch = normalized[i] as string;
						if (tch === "\\" && i + 1 < n) {
							emitChar(tch, true);
							emitChar(normalized[i + 1] as string, true);
							i += 2;
							continue;
						}
						if (tch === "`") {
							emitChar("`", false);
							i += 1;
							prevToken = "`";
							break;
						}
						if (tch === "$" && normalized[i + 1] === "{") {
							current.code += "${";
							i += 2;
							templateBraceStack.push(1);
							prevToken = "{";
							break;
						}
						emitChar(tch, true);
						i += 1;
					}
					continue;
				}
				templateBraceStack[templateBraceStack.length - 1] = remaining;
			}
		}

		// Regular code character; track previous token for JS regex disambiguation.
		if (isWordChar(ch)) {
			const start = i;
			while (i < n && isWordChar(normalized[i] as string)) {
				current.code += normalized[i];
				i += 1;
			}
			prevToken = normalized.slice(start, i);
			continue;
		}

		current.code += ch;
		if (!/\s/.test(ch)) {
			prevToken = ch;
		}
		i += 1;
	}

	return lines;
}

/**
 * Strips comments from a source file for diff display, dropping comment-only lines
 * and orphaned blank lines around them while preserving original 1-based line numbers.
 */
export function stripCodeCommentsForDiff(text: string, language: string): StrippedCode {
	const scanned = scanLines(text, language);
	const kept: { code: string; lineNumber: number; inString: boolean; afterDroppedComment: boolean }[] = [];
	let droppedSinceLastKept = false;

	for (const line of scanned) {
		if (line.hadComment && !line.inString && line.code.trim() === "") {
			droppedSinceLastKept = true;
			continue;
		}
		const code = line.hadComment && !line.inString ? line.code.replace(/[ \t]+$/, "") : line.code;
		kept.push({
			code,
			lineNumber: line.lineNumber,
			inString: line.inString,
			afterDroppedComment: droppedSinceLastKept,
		});
		droppedSinceLastKept = false;
	}

	// Remove leading blank lines orphaned by a removed header comment.
	let start = 0;
	let sawLeadingDropped = kept[0]?.afterDroppedComment ?? false;
	while (start < kept.length && sawLeadingDropped) {
		const entry = kept[start];
		if (entry !== undefined && !entry.inString && entry.code.trim() === "") {
			start += 1;
			sawLeadingDropped = true;
		} else {
			break;
		}
	}

	// Remove trailing blank lines orphaned by a removed footer comment.
	let end = kept.length;
	while (end > start && droppedSinceLastKept) {
		const entry = kept[end - 1];
		if (entry !== undefined && !entry.inString && entry.code.trim() === "") {
			end -= 1;
		} else {
			break;
		}
	}

	// Collapse consecutive blank lines created when a comment between two blank lines was removed.
	const finalLines: { code: string; lineNumber: number }[] = [];
	let prevBlank = false;
	for (let idx = start; idx < end; idx += 1) {
		const entry = kept[idx] as (typeof kept)[number];
		const isBlank = !entry.inString && entry.code.trim() === "";
		if (isBlank && prevBlank && entry.afterDroppedComment) {
			continue;
		}
		finalLines.push({ code: entry.code, lineNumber: entry.lineNumber });
		prevBlank = isBlank;
	}

	return {
		text: finalLines.map((line) => line.code).join("\n"),
		lineNumbers: finalLines.map((line) => line.lineNumber),
	};
}

/**
 * Canonical comment-free representation for hashing and equality checks:
 * strips all comments and ignores blank-line/trailing-whitespace shifts outside string literals.
 */
export function canonicalCodeForComparison(text: string, language: string): string {
	return scanLines(text, language)
		.filter((line) => line.inString || line.code.trim() !== "")
		.map((line) => (line.inString ? line.code : line.code.replace(/[ \t]+$/, "")))
		.join("\n");
}
