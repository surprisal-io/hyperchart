export interface LineRange {
	/** Both from 1, and both inside the range. */
	first: number;
	last: number;
}

function escaped(name: string): string {
	return name.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&");
}

function indentOf(line: string): number {
	return line.length - line.trimStart().length;
}

function lineMatching(lines: readonly string[], pattern: RegExp): number {
	return lines.findIndex((line) => pattern.test(line));
}

/** The line that declares `name`, following `export { local as name }` to the local declaration. */
function declarationLine(lines: readonly string[], name: string, language: string): number {
	const id = escaped(name);
	if (language === "python") {
		return lineMatching(lines, new RegExp(`^\\s*(?:async\\s+def|def|class)\\s+${id}\\b|^${id}\\s*[:=]`));
	}
	if (name === "default") {
		return lineMatching(lines, /^\s*export\s+default\b/);
	}
	const declaration = (local: string) =>
		new RegExp(
			`^\\s*(?:export\\s+)?(?:declare\\s+)?(?:(?:async\\s+)?function\\s*\\*?|(?:abstract\\s+)?class|const|let|var|enum)\\s+${local}(?![\\w$])`,
		);
	const direct = lineMatching(lines, declaration(id));
	if (direct !== -1) {
		return direct;
	}
	const renamed = new RegExp(`([\\w$]+)\\s+as\\s+${id}(?![\\w$])`).exec(lines.join("\n"))?.[1];
	return renamed === undefined ? -1 : lineMatching(lines, declaration(escaped(renamed)));
}

/**
 * The lines of a module's export, or undefined when it is not found. The end is read off the indentation: the
 * declaration lasts until the next line at its own level that does not close one of its brackets.
 */
export function exportedLines(text: string, name: string, language: string): LineRange | undefined {
	const lines = text.split("\n");
	const start = declarationLine(lines, name, language);
	if (start === -1) {
		return undefined;
	}
	const indent = indentOf(lines[start] ?? "");
	let last = start;
	for (let index = start + 1; index < lines.length; index += 1) {
		const line = lines[index] ?? "";
		if (line.trim() === "") {
			continue;
		}
		if (indentOf(line) <= indent && !/^\s*[)\]}]/.test(line)) {
			break;
		}
		last = index;
	}
	return { first: start + 1, last: last + 1 };
}
