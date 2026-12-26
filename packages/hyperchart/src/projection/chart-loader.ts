import { cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createJiti } from "jiti";

const PACKAGE_NAME = "@surprisal/hyperchart";
const packageRoot = fileURLToPath(new URL("../../", import.meta.url));

/** Where a published `dist` path is while this module runs from the package's sources, as in tests. */
function ownModule(published: string): string {
	return import.meta.url.endsWith(".ts") ? published.replace(/^\.\/dist\//, "src/").replace(/\.js$/, ".ts") : published;
}

/**
 * Every public import of this package, resolved to the package that is running. Both sides of a comparison are thus
 * read by one Hyperchart, and an upgrade of the framework by itself shows no change of a chart.
 */
function ownAliases(): Record<string, string> {
	const manifest = JSON.parse(readFileSync(path.join(packageRoot, "package.json"), "utf8")) as {
		exports: Record<string, string | { import: string }>;
	};
	return Object.fromEntries(
		Object.entries(manifest.exports)
			.filter((entry): entry is [string, { import: string }] => typeof entry[1] === "object")
			.map(([subpath, { import: published }]) => [
				path.posix.join(PACKAGE_NAME, subpath.replace(/\/\*$/, "")),
				path.join(packageRoot, ownModule(published.replace(/\/\*\.js$/, ""))),
			]),
	);
}

/** Loads a chart module the way the runners do, in place, so `import.meta.url` and relative imports hold. */
export async function importChartModule(file: string): Promise<Record<string, unknown>> {
	const jiti = createJiti(pathToFileURL(file).href, { fsCache: false, moduleCache: false, alias: ownAliases() });
	return jiti.import(file);
}

/** The checkout this package is installed in, or undefined when it is linked from elsewhere. */
export function installedCheckout(): string | undefined {
	const marker = `${path.sep}node_modules${path.sep}`;
	const index = packageRoot.indexOf(marker);
	return index === -1 ? undefined : packageRoot.slice(0, index);
}

/** A directory to read the revision from, and what removes it again. */
export interface ReadableRevision {
	root: string;
	dispose(): void;
}

/**
 * Makes the packages a revision's charts import resolvable. A revision that has them is read in place; one without
 * them, a bare copy of a commit, is copied next to a link to the packages of `toolchainRoot`.
 */
export function withPackages(revisionRoot: string, toolchainRoot: string | undefined): ReadableRevision {
	const root = realpathSync(revisionRoot);
	const packages = toolchainRoot && path.join(toolchainRoot, "node_modules");
	if (!packages || existsSync(path.join(root, "node_modules")) || !existsSync(packages)) {
		return { root, dispose: () => undefined };
	}
	const copy = realpathSync(mkdtempSync(path.join(tmpdir(), "hyperchart-projection-")));
	const dispose = () => rmSync(copy, { recursive: true, force: true });
	try {
		cpSync(root, copy, {
			recursive: true,
			verbatimSymlinks: true,
			filter: (source) => path.basename(source) !== ".git",
		});
		symlinkSync(realpathSync(packages), path.join(copy, "node_modules"), "dir");
	} catch (error) {
		dispose();
		throw error;
	}
	return { root: copy, dispose };
}
