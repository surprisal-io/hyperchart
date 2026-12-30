import { createHash } from "node:crypto";
import { closeSync, openSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { GuardRefAst, StateActionAst } from "../core/types.js";
import { canonicalCodeForComparison } from "./code-comments.js";
import type { CodeFile, CodeReference, StateCodeReferences } from "./document.js";

/** A file over this is named with its size and hash, without its text. */
export const MAX_CODE_FILE_BYTES = 256 * 1024;
/** The texts of one revision stop here, so that a comparison page stays well under GitHub's 16 MB. */
export const MAX_CODE_TOTAL_BYTES = 3 * 1024 * 1024;

const LANGUAGES: Record<string, string> = {
	".ts": "typescript",
	".mts": "typescript",
	".cts": "typescript",
	".tsx": "tsx",
	".js": "javascript",
	".mjs": "javascript",
	".cjs": "javascript",
	".jsx": "jsx",
	".sh": "bash",
	".bash": "bash",
	".zsh": "bash",
	".py": "python",
	".rb": "ruby",
	".pl": "perl",
	".php": "php",
	".lua": "lua",
	".ps1": "powershell",
	".sql": "sql",
	".go": "go",
	".rs": "rust",
};

const INTERPRETERS: readonly (readonly [RegExp, string])[] = [
	[/\b(?:node|bun)\b/, "javascript"],
	[/\b(?:deno|tsx|ts-node)\b/, "typescript"],
	[/\bpython[\d.]*\b/, "python"],
	[/\bruby\b/, "ruby"],
	[/\bperl\b/, "perl"],
	[/\b(?:ba|z|da|k)?sh\b/, "bash"],
];

/** Where a TypeScript module may be behind the JavaScript name it is imported by. */
const SOURCE_EXTENSIONS: Record<string, readonly string[]> = {
	".js": [".ts", ".tsx"],
	".mjs": [".mts"],
	".cjs": [".cts"],
};

const PROJECT_DIRECTORY = /^\$(?:HYPERCHART_PROJECT_DIR|\{HYPERCHART_PROJECT_DIR\})\//;
const SHELL_SEPARATORS = /[\s"'`;|&()<>=]+/;

const SHEBANG_PROBE_BYTES = 256;
const HASH_CHUNK_BYTES = 64 * 1024;
/** Files up to this size are comment-stripped before hashing even when their text is omitted. */
const MAX_COMMENT_STRIP_BYTES = 4 * MAX_CODE_FILE_BYTES;

function hashCanonicalText(text: string, language: string): string {
	return createHash("sha256").update(canonicalCodeForComparison(text, language)).digest("hex");
}

function readPrefix(file: string, maxBytes: number): string {
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(maxBytes);
		const read = readSync(fd, buffer, 0, maxBytes, 0);
		return buffer.subarray(0, read).toString("utf8");
	} finally {
		closeSync(fd);
	}
}

function hashFile(file: string): string {
	const hash = createHash("sha256");
	const fd = openSync(file, "r");
	try {
		const buffer = Buffer.allocUnsafe(HASH_CHUNK_BYTES);
		for (;;) {
			const read = readSync(fd, buffer, 0, buffer.length, null);
			if (read === 0) {
				break;
			}
			hash.update(buffer.subarray(0, read));
		}
	} finally {
		closeSync(fd);
	}
	return hash.digest("hex");
}

function languageOf(file: string, head: () => string): string | undefined {
	const byExtension = LANGUAGES[path.extname(file).toLowerCase()];
	if (byExtension !== undefined) {
		return byExtension;
	}
	const shebang = /^#!.*/.exec(head())?.[0];
	return shebang && INTERPRETERS.find(([name]) => name.test(shebang))?.[1];
}

/**
 * Resolves `candidate` to a POSIX path inside `root`. Returns `undefined` if it is not a regular file,
 * escapes `root` (including via symlink), lives inside `node_modules`/`.git`, or is absent from `listed`.
 */
export function resolveRepositoryFile(
	root: string,
	candidate: string,
	listed?: ReadonlySet<string>,
): string | undefined {
	let realRoot: string;
	let file: string;
	try {
		realRoot = realpathSync(root);
		file = realpathSync(candidate);
		if (!statSync(file).isFile()) {
			return undefined;
		}
	} catch {
		return undefined;
	}
	const relative = path.relative(realRoot, file);
	const segments = relative.split(path.sep);
	const inside = !path.isAbsolute(relative) && segments[0] !== "..";
	if (!inside || segments.includes("node_modules") || segments.includes(".git")) {
		return undefined;
	}
	const posix = segments.join("/");
	return listed === undefined || listed.has(posix) ? posix : undefined;
}

/** The words of a command that may name a file: its arguments, and the words of an inline shell script. */
function commandWords(command: string, args: readonly string[]): string[] {
	const words = [command, ...args].flatMap((word) => [word, ...word.split(SHELL_SEPARATORS)]);
	return [...new Set(words)].filter((word) => word !== "");
}

function moduleCandidates(file: string): string[] {
	const extension = path.extname(file);
	const stem = file.slice(0, file.length - extension.length);
	return [file, ...(SOURCE_EXTENSIONS[extension] ?? []).map((source) => stem + source)];
}

export interface CodeCollector {
	files: Record<string, CodeFile>;
	/** The files of the repository that a state's action and its guard run. */
	collect(action: StateActionAst | undefined, chartDirectory: string): StateCodeReferences | undefined;
}

/**
 * Reads the scripts and modules charts name, each file once. Only regular files inside `root` are read, wherever a
 * link leads, and only those in `listed` when the revision's own files are known, so an ignored file stays private.
 */
export function createCodeCollector(root: string, listed?: ReadonlySet<string>): CodeCollector {
	const files: Record<string, CodeFile> = {};
	let total = 0;

	const read = (candidate: string): string | undefined => {
		const file = resolveRepositoryFile(root, candidate, listed);
		if (file === undefined || file in files) {
			return file;
		}
		const fullPath = path.join(root, file);
		const language = languageOf(file, () => readPrefix(fullPath, SHEBANG_PROBE_BYTES));
		if (language === undefined) {
			return undefined;
		}
		const bytes = statSync(fullPath).size;
		const fits = bytes <= MAX_CODE_FILE_BYTES && total + bytes <= MAX_CODE_TOTAL_BYTES;
		if (fits) {
			const content = readFileSync(fullPath);
			total += content.length;
			const text = content.toString("utf8");
			files[file] = {
				language,
				bytes: content.length,
				sha256: hashCanonicalText(text, language),
				text,
			};
		} else {
			files[file] = {
				language,
				bytes,
				sha256:
					bytes <= MAX_COMMENT_STRIP_BYTES
						? hashCanonicalText(readFileSync(fullPath, "utf8"), language)
						: hashFile(fullPath),
			};
		}
		return file;
	};

	const firstOf = (candidates: string[]): string | undefined => {
		for (const candidate of candidates) {
			const file = read(candidate);
			if (file !== undefined) {
				return file;
			}
		}
		return undefined;
	};

	const moduleReference = (module: string, exportName: string, chartDirectory: string): CodeReference[] => {
		const local = module.startsWith("file:") ? fileURLToPath(module) : module;
		if (!path.isAbsolute(local) && !/^\.\.?\//.test(local)) {
			return [];
		}
		const file = firstOf(moduleCandidates(path.resolve(chartDirectory, local)));
		return file === undefined ? [] : [{ path: file, export: exportName }];
	};

	const commandReferences = (command: string, args: readonly string[], chartDirectory: string): CodeReference[] => {
		const found = commandWords(command, args).map((word) => {
			const projectPath = word.replace(PROJECT_DIRECTORY, "");
			return firstOf(
				projectPath === word
					? [path.resolve(chartDirectory, word), path.resolve(root, word)]
					: [path.resolve(root, projectPath)],
			);
		});
		return [...new Set(found)].filter((file) => file !== undefined).map((file) => ({ path: file }));
	};

	const references = (
		runs: StateActionAst | GuardRefAst | undefined,
		chartDirectory: string,
	): CodeReference[] | undefined => {
		const found =
			runs?.kind === "tsImport"
				? moduleReference(runs.module, runs.export, chartDirectory)
				: runs?.kind === "script"
					? commandReferences(runs.command, runs.args ?? [], chartDirectory)
					: [];
		return found.length === 0 ? undefined : found;
	};

	return {
		files,
		collect(action, chartDirectory) {
			const directory = path.join(root, chartDirectory);
			const own = references(action, directory);
			const guard = references(action?.kind === "agent" ? action.validation?.guard : undefined, directory);
			return own === undefined && guard === undefined
				? undefined
				: { ...(own && { action: own }), ...(guard && { guard }) };
		},
	};
}
