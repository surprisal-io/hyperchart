import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { arg, chart, compound, final, map, parallel, script } from "../../packages/hyperchart/src/core/dsl.js";
import { hyperchartRunFromInspectResult } from "../../packages/hyperchart/src/host/adapters.js";
import { inspectChartAst, normalizeChartConfig } from "../../packages/hyperchart/src/index.js";
import { closeRunInspectorServer, openRunInspector } from "../../packages/hyperchart/src/inspect/inspector_server.js";
import { buildInspectorWeb } from "../../scripts/build-inspector-web.mjs";

const step = (target: string) => ({
	kind: "state" as const,
	action: script("node", ["--version"]),
	transitions: { DONE: target },
});
const scope = { initial: "inner", states: { inner: step("end"), end: final() } };

function nestedRun() {
	const parsed = normalizeChartConfig(
		chart({
			kind: "chart",
			id: "nested",
			args: { items: { description: "Items", default: [] } },
			initial: "first",
			states: {
				first: step("second"),
				second: step("group"),
				group: compound({ ...scope, onDone: "each" }),
				each: map({ ...scope, over: arg("items"), onDone: "both" }),
				both: parallel({ states: { left: compound(scope), right: compound(scope) }, onDone: "done" }),
				done: final(),
			},
		}),
	);
	if (!parsed.ok) {
		throw new Error(parsed.diagnostics.map(({ message }) => message).join("\n"));
	}
	return hyperchartRunFromInspectResult(inspectChartAst(parsed.ast), { runId: "nested", createdAt: 0, updatedAt: 0 });
}

describe.skipIf(!existsSync(chromium.executablePath()))("the Inspector in a browser", () => {
	const assets = mkdtempSync(path.join(tmpdir(), "hyperchart-inspector-web-"));
	let browser: Browser;

	beforeAll(async () => {
		await buildInspectorWeb(assets);
		browser = await chromium.launch();
	}, 60_000);

	afterAll(async () => {
		await browser?.close();
		await closeRunInspectorServer();
	});

	it("opens a container on double click, fitted to what it holds, instead of zooming the canvas", async () => {
		const run = nestedRun();
		const { url } = await openRunInspector({
			runId: run.runId,
			loadRun: async () => run,
			openBrowser: () => undefined,
		});
		const tab = await browser.newPage({ viewport: { width: 1400, height: 900 } });
		await tab.route("**/assets/*", (route) =>
			route.fulfill({ path: path.join(assets, path.basename(new URL(route.request().url()).pathname)) }),
		);
		await tab.goto(url);
		const node = (id: string) => tab.locator(`.react-flow__node[data-id="${id}"]`);
		const canvas = tab.locator(".react-flow");

		for (const [container, inner] of [
			["group", "group.inner"],
			["each", "each.inner"],
			["both", "both.left"],
		] as const) {
			await node(container).dblclick();
			await node(inner).waitFor();
			expect(await node(container).count()).toBe(0);
			await expect
				.poll(async () => {
					const [frame, box] = await Promise.all([canvas.boundingBox(), node(inner).boundingBox()]);
					return (
						frame !== null &&
						box !== null &&
						box.x >= frame.x &&
						box.y >= frame.y &&
						box.x + box.width <= frame.x + frame.width &&
						box.y + box.height <= frame.y + frame.height
					);
				})
				.toBe(true);
			await tab.getByRole("button", { name: "root", exact: true }).click();
			await node(container).waitFor();
		}

		const viewport = () => tab.locator(".react-flow__viewport").getAttribute("style");
		const fitted = await viewport();
		await node("first").dblclick();
		await tab.waitForTimeout(400);
		expect(await viewport()).toBe(fitted);
	}, 30_000);
});
