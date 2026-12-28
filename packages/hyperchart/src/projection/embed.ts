/**
 * Writes one self-contained page that shows a saved comparison with the Hyperchart renderer and no host around it:
 * `node embed.js <comparison.json> <page.html>`. A pull request artifact is such a page.
 */
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { EMBEDDED_DOCUMENT_ID, type HyperchartComparison } from "./document.js";

/** The built renderer page, `dist/projection-renderer/index.html`. */
export function readRendererPage(): string {
	return readFileSync(new URL("../projection-renderer/index.html", import.meta.url), "utf8");
}

export function embedComparison(page: string, comparison: HyperchartComparison): string {
	const payload = JSON.stringify({
		before: comparison.before.extraction,
		after: comparison.after.extraction,
	}).replaceAll("<", "\\u003c");
	return page.replace(
		'<div id="root"></div>',
		(root) => `${root}\n<script type="application/json" id="${EMBEDDED_DOCUMENT_ID}">${payload}</script>`,
	);
}

function isMainModule(url: string): boolean {
	if (process.argv[1] === undefined) {
		return false;
	}
	try {
		return realpathSync(process.argv[1]) === realpathSync(fileURLToPath(url));
	} catch {
		return false;
	}
}

if (isMainModule(import.meta.url)) {
	const [comparisonPath, pagePath] = process.argv.slice(2);
	if (comparisonPath === undefined || pagePath === undefined) {
		throw new Error("Usage: node embed.js <comparison.json> <page.html>");
	}
	writeFileSync(pagePath, embedComparison(readRendererPage(), JSON.parse(readFileSync(comparisonPath, "utf8"))));
}
