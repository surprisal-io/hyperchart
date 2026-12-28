import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { type Browser, chromium, type Page } from "playwright-core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
	EMBEDDED_DOCUMENT_ID,
	type HyperchartComparison,
	type HyperchartExtraction,
} from "../../packages/hyperchart/src/projection/document.js";
import { embedComparison } from "../../packages/hyperchart/src/projection/embed.js";
import { extractHypercharts } from "../../packages/hyperchart/src/projection/extract.js";
import { readFragment, readHostMessage } from "../../packages/hyperchart/src/projection/renderer/host.js";
import { buildProjectionRenderer } from "../../scripts/build-projection-renderer.mjs";
import {
	makeRevision,
	PUBLISH_SCRIPT,
	REVIEW_SCRIPT,
	SAMPLE,
	SAMPLE_CHART,
	sampleWith,
} from "../helpers/projection_revisions.js";

const GITHUB_ARTIFACT_LIMIT_BYTES = 16 * 1024 * 1024;

let page = "";
let manifest: unknown;

beforeAll(async () => {
	const output = mkdtempSync(path.join(tmpdir(), "hyperchart-renderer-"));
	await buildProjectionRenderer(output);
	page = readFileSync(path.join(output, "index.html"), "utf8");
	manifest = JSON.parse(readFileSync(path.join(output, "renderer.json"), "utf8"));
}, 60_000);

/** Every script element ends with this; inside inline code the sequence is escaped. */
const scriptCount = (html: string) => html.match(/<\/script/g)?.length;

describe("the host protocol", () => {
	it("reads the frame's fragment", () => {
		expect(readFragment("#channel=c1&origin=null&color=dark")).toEqual({
			channel: "c1",
			targetOrigin: "*",
			colorMode: "dark",
		});
		expect(readFragment("#channel=c1&origin=https%3A%2F%2Fhost.example")).toMatchObject({
			targetOrigin: "https://host.example",
		});
		expect(readFragment("")).toBeUndefined();
	});

	it("takes only its own channel's messages of known types", () => {
		const envelope = { projections: 0, channel: "c1", type: "select", id: "a" };
		expect(readHostMessage(envelope, "c1")).toBe(envelope);
		expect(readHostMessage(envelope, "c2")).toBeUndefined();
		expect(readHostMessage({ ...envelope, projections: 1 }, "c1")).toBeUndefined();
		expect(readHostMessage({ ...envelope, type: "hover" }, "c1")).toBeUndefined();
		expect(readHostMessage("select", "c1")).toBeUndefined();
	});
});

describe("the built page", () => {
	it("is one self-contained page with its manifest, far under GitHub's limit", () => {
		expect(manifest).toMatchObject({
			format: "projections.renderer",
			version: 0,
			comparisonModes: ["diff", "side-by-side"],
		});
		// Compared as booleans, so that a failure does not print megabytes.
		expect(page.includes("default-src 'none'")).toBe(true);
		expect(/<script[^>]+src=|<link[^>]+stylesheet|<!--/.test(page)).toBe(false);
		expect(scriptCount(page)).toBe(1);
		expect(Buffer.byteLength(page)).toBeLessThan(GITHUB_ARTIFACT_LIMIT_BYTES / 4);
	});

	it("holds an embedded comparison that cannot leave its element", () => {
		const side = (label: string) => ({ extraction: { label } });
		const html = embedComparison(page, {
			before: side("</script><script>alert(1)</script>"),
			after: side("$& $1"),
		} as unknown as HyperchartComparison);
		expect(scriptCount(html)).toBe(2);
		const text = new RegExp(`id="${EMBEDDED_DOCUMENT_ID}">(.*?)</script>`, "s").exec(html)?.[1] ?? "";
		expect(JSON.parse(text)).toEqual({
			before: { label: "</script><script>alert(1)</script>" },
			after: { label: "$& $1" },
		});
	});
});

describe.skipIf(!existsSync(chromium.executablePath()))("the renderer in a browser", () => {
	let browser: Browser;
	let before: HyperchartExtraction;
	let after: HyperchartExtraction;

	beforeAll(async () => {
		browser = await chromium.launch();
		const edited = {
			...sampleWith(SAMPLE_CHART, "Write attempt", "Draft attempt"),
			[REVIEW_SCRIPT]: SAMPLE[REVIEW_SCRIPT]?.replace("LIMIT = 3", "LIMIT = 40") ?? "",
			[PUBLISH_SCRIPT]: SAMPLE[PUBLISH_SCRIPT]?.replace("published", "sent") ?? "",
		};
		before = await extractHypercharts({ root: makeRevision(SAMPLE) });
		after = await extractHypercharts({ root: makeRevision(edited) });
	}, 60_000);

	afterAll(() => browser?.close());

	async function openTab(html: string, colorScheme: "light" | "dark" = "light") {
		const file = path.join(makeRevision({}), "page.html");
		writeFileSync(file, html);
		const tab = await browser.newPage({ viewport: { width: 1400, height: 900 }, colorScheme });
		const errors: string[] = [];
		tab.on("pageerror", (error) => errors.push(error.message));
		await tab.goto(`file://${file}`);
		return { tab, errors };
	}

	const openComparison = (colorScheme?: "light" | "dark") =>
		openTab(embedComparison(page, { before: { extraction: before }, after: { extraction: after } }), colorScheme);

	const stateCard = (tab: Page, state: string) => tab.locator(`[data-entity-id="state:sample/${state}"]`);

	it("shows an embedded comparison with its prompt diff, both ways, and opens a map by double click", async () => {
		const { tab, errors } = await openComparison();
		const write = stateCard(tab, "write");
		await write.click();
		expect(await write.getAttribute("data-status")).toBe("modified");
		expect(await tab.locator(".hcp-line mark").allTextContents()).toEqual(["Write", "Draft"]);
		await tab.getByRole("button", { name: "Head", exact: true }).click();
		await tab.getByText("Contracts", { exact: true }).waitFor();
		await tab.getByRole("button", { name: "Side by side" }).click();
		await expect.poll(() => write.count()).toBe(2);
		await tab.getByRole("button", { name: "Diff" }).click();
		await stateCard(tab, "each").dblclick();
		await stateCard(tab, "each.check").waitFor();
		expect(errors).toEqual([]);
	}, 30_000);

	it("points to states whose script changed, and shows the change as a highlighted diff", async () => {
		const { tab, errors } = await openComparison("dark");
		const review = stateCard(tab, "review");
		await review.waitFor();
		expect(await review.getAttribute("data-status")).toBe("unchanged");
		expect(await review.innerText()).toMatch(/script changed/i);
		expect(await stateCard(tab, "each").innerText()).toMatch(/1 changed inside/i);
		await tab.getByRole("button", { name: `Script ${REVIEW_SCRIPT}` }).click();

		await tab.getByRole("button", { name: `${REVIEW_SCRIPT} · review` }).click();
		const dialog = tab.getByRole("dialog");
		const lines = (kind: string) => dialog.locator(`.hcp-code-line[data-line="${kind}"]`);
		expect(await lines("removed").allTextContents()).toEqual(["3−const LIMIT = 3;"]);
		expect(await lines("added").allTextContents()).toEqual(["3+const LIMIT = 40;"]);
		expect(await dialog.locator("mark").allTextContents()).toEqual(["3", "40"]);
		const colors = await lines("added")
			.locator("span span")
			.evaluateAll((tokens) => tokens.map((token) => getComputedStyle(token).color));
		expect(new Set(colors).size).toBeGreaterThan(2);

		const contextLines = await lines("context").count();
		await dialog.getByRole("button", { name: "Full file" }).click();
		expect(await lines("context").count()).toBeGreaterThan(contextLines);
		await tab.keyboard.press("Escape");
		await dialog.waitFor({ state: "detached" });
		expect(errors).toEqual([]);
	}, 30_000);

	it("opens a side's module at the function the state calls", async () => {
		const { tab, errors } = await openComparison();
		await stateCard(tab, "review").click();
		await tab.getByRole("button", { name: "Base", exact: true }).click();
		await tab.getByRole("button", { name: `${REVIEW_SCRIPT} · review` }).click();
		const called = tab.getByRole("dialog").locator("[data-called]");
		expect(await called.first().textContent()).toBe("6export async function review(input, context) {");
		expect(await called.last().textContent()).toBe("12}");
		expect(await called.first().isVisible()).toBe(true);
		expect(await tab.getByRole("dialog").textContent()).toContain("LIMIT = 3;");
		expect(errors).toEqual([]);
	}, 30_000);

	it("follows a Projections host in a sandboxed frame", async () => {
		const { tab, errors } = await openTab("<body></body>");
		const messages = await tab.evaluate(
			async ({ html, init }) => {
				type Message = { type: string; [field: string]: unknown };
				const channel = "test-channel";
				const received: Message[] = [];
				const frame = document.createElement("iframe");
				frame.setAttribute("sandbox", "allow-scripts");
				frame.setAttribute("style", "width:1200px;height:800px");
				const url = URL.createObjectURL(new Blob([html], { type: "text/html" }));
				const send = (message: object) =>
					frame.contentWindow?.postMessage({ projections: 0, channel, ...message }, "*");
				const until = (type: string, count = 1) =>
					new Promise<void>((resolve) => {
						const timer = setInterval(() => {
							if (received.filter((item) => item.type === type).length >= count) {
								clearInterval(timer);
								resolve();
							}
						}, 20);
					});
				window.addEventListener("message", (event) => {
					if (event.source === frame.contentWindow) {
						received.push(event.data);
					}
				});
				frame.src = `${url}#channel=${channel}&origin=null&color=dark`;
				document.body.append(frame);
				await until("ready");
				send(JSON.parse(init));
				await until("rendered");
				send({ type: "progress", progress: 1, highlighting: 0 });
				await until("drawn", 2);
				return received;
			},
			{
				html: page,
				init: JSON.stringify({
					type: "init",
					mode: "comparison",
					comparisonMode: "diff",
					generation: 7,
					paintSize: true,
					before,
					after,
				}),
			},
		);
		const types = messages.map(({ type }) => type);
		expect(types[0]).toBe("ready");
		expect(types.indexOf("drawn")).toBeLessThan(types.indexOf("rendered"));
		expect(messages.filter(({ type }) => type === "drawn")).toMatchObject([
			{ items: 7, changes: 3 },
			{ items: 7, changes: 0 },
		]);
		expect(messages.find(({ type }) => type === "rendered")).toMatchObject({
			channel: "test-channel",
			generation: 7,
			progress: 1,
			size: { width: 1200, height: 800 },
		});
		expect(errors).toEqual([]);
	}, 30_000);
});
