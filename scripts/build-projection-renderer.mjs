/**
 * Builds the projection renderer into `dist/projection-renderer`: one self-contained `index.html`, as Projections
 * hosts and GitHub's pull request artifacts require, and its manifest.
 */
import { copyFile, mkdir, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import tailwindcss from "@tailwindcss/vite";
import { build } from "vite";

const packageRoot = resolve(import.meta.dirname, "../packages/hyperchart");
const rendererRoot = resolve(packageRoot, "src/projection/renderer");

/** Hides from the HTML parser the sequences that would end the script element or open a comment in it. */
function inlineScript(code) {
	return code.replaceAll(/<(?=\/script|!--)/gi, "\\x3c");
}

function inlineBundle(output) {
	const page = output.find((file) => file.fileName === "index.html");
	const scripts = output.filter((file) => file.type === "chunk");
	const styles = output.filter((file) => file.fileName.endsWith(".css"));
	if (scripts.length !== 1 || output.length !== 2 + styles.length) {
		throw new Error(`The renderer must build into one script, got: ${output.map((file) => file.fileName).join(", ")}`);
	}
	const css = styles.map((file) => file.source).join("\n");
	return page.source
		.replaceAll(/\s*<script\b[^>]*\bsrc=[^>]*><\/script>/g, "")
		.replaceAll(/\s*<link\b[^>]*\brel="stylesheet"[^>]*>/g, "")
		.replace("</head>", () => `<style>${css}</style>\n</head>`)
		.replace("</body>", () => `<script type="module">${inlineScript(scripts[0].code)}</script>\n</body>`);
}

export async function buildProjectionRenderer(outputDir = resolve(packageRoot, "dist/projection-renderer")) {
	const { output } = await build({
		root: rendererRoot,
		configFile: false,
		logLevel: "error",
		plugins: [tailwindcss()],
		// The published page never holds React's development build, whatever environment builds it.
		define: { "process.env.NODE_ENV": JSON.stringify("production") },
		esbuild: { jsxDev: false },
		build: {
			write: false,
			cssCodeSplit: false,
			cssMinify: true,
			assetsInlineLimit: Number.MAX_SAFE_INTEGER,
			chunkSizeWarningLimit: Number.MAX_SAFE_INTEGER,
			modulePreload: false,
			rollupOptions: { output: { inlineDynamicImports: true } },
		},
	});
	await mkdir(outputDir, { recursive: true });
	await writeFile(resolve(outputDir, "index.html"), inlineBundle(output));
	await copyFile(resolve(rendererRoot, "renderer.json"), resolve(outputDir, "renderer.json"));
}

if (process.argv[1] === import.meta.filename) {
	await buildProjectionRenderer();
}
