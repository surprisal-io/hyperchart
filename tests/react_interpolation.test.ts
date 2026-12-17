import { describe, expect, it } from "vitest";
import type { HyperchartLaunchArgumentInfo, HyperchartStateInfo } from "../packages/hyperchart/src/host/models.js";
import {
	hasInterpolation,
	interpolationAction,
	interpolationTokenClass,
	isPromptInterpolationToken,
} from "../packages/hyperchart/src/react/components/inspector/helpers/interpolation.js";

const sourceState: HyperchartStateInfo = {
	id: "work",
	type: "agent",
	status: "running",
};

describe("Inspector prompt interpolation", () => {
	it("uses the same explicit inline geometry for clickable and informational tokens", () => {
		const clickable = interpolationTokenClass("input", true);
		const informational = interpolationTokenClass("visit", false);
		for (const className of [clickable, informational]) {
			expect(className).toContain("inline-flex");
			expect(className).toContain("py-0.5");
			expect(className).toContain("leading-[1.35]");
		}
	});

	it("renders actor-local input references with their protocol types", () => {
		const actorDeclaration: HyperchartStateInfo = {
			id: "@editor",
			type: "actor-declaration",
			status: "pending",
			actorDeclaration: {
				kind: "actor",
				declarationPath: "@editor",
				inputSchema: {
					schema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] },
				},
				inputValue: { file: "README.md" },
				initialReceive: "idle",
				protocol: [
					{
						event: "APPLY",
						input: {
							schema: {
								type: "object",
								properties: { patch: { type: "string" }, metadata: { type: "object" } },
								required: ["patch"],
							},
						},
						reply: { kind: "void" },
					},
				],
			},
		};
		const actorState: HyperchartStateInfo = {
			id: "@editor.work",
			type: "agent",
			status: "running",
			actorInternal: { declarationPath: "@editor", localState: "work" },
		};
		const actorResultState: HyperchartStateInfo = {
			id: "@editor.prepare",
			type: "script",
			status: "done",
			actorInternal: { declarationPath: "@editor", localState: "prepare" },
			replySchema: { schema: { type: "object", properties: { plan: { type: "string" } }, required: ["plan"] } },
		};
		const allStates = [actorDeclaration, actorState, actorResultState];

		expect(interpolationAction('actorInput("file")', actorState, allStates, {})).toMatchObject({
			title: "string",
			tone: "actorInput",
		});
		expect(interpolationAction('messageInput("APPLY", "patch")', actorState, allStates, {})).toMatchObject({
			title: "string",
			tone: "messageInput",
		});
		expect(interpolationAction('json(messageInput("APPLY", "metadata"))', actorState, allStates, {})).toMatchObject({
			title: "Record<string, unknown>",
			tone: "messageInput",
		});
		expect(interpolationAction('result("prepare", "plan")', actorState, allStates, {})).toMatchObject({
			title: "string",
			tone: "result",
		});
		expect(hasInterpolation('Apply {messageInput("APPLY", "patch")}')).toBe(true);
	});

	it("renders json-wrapped result references as source types instead of raw DSL", () => {
		const screenshotState: HyperchartStateInfo = {
			id: "screenshot-report",
			type: "script",
			status: "done",
			replySchema: {
				schema: {
					type: "object",
					properties: { screenshots: { type: "array", items: { type: "string" } }, html_path: { type: "string" } },
					required: ["screenshots", "html_path"],
				},
			},
		};
		const prepareState: HyperchartStateInfo = {
			id: "prepare-chapter-work",
			type: "script",
			status: "done",
			replySchema: {
				schema: {
					type: "object",
					properties: { items: { type: "object", additionalProperties: { type: "string" } } },
					required: ["items"],
				},
			},
		};
		const allStates = [sourceState, screenshotState, prepareState];
		const whole = interpolationAction('json(result("screenshot-report"))', sourceState, allStates, {});
		const field = interpolationAction('json(result("prepare-chapter-work", "items"))', sourceState, allStates, {});

		expect(whole.tone).toBe("result");
		expect(whole.title).toContain("screenshots: Array<string>");
		expect(whole.title).toContain("html_path: string");
		expect(whole.title).not.toContain("result(");
		expect(field).toMatchObject({ title: "Record<string, string>", tone: "result" });
		expect(isPromptInterpolationToken("reason,instructions,redo_items")).toBe(false);
		expect(hasInterpolation("output {reason,instructions,redo_items}")).toBe(false);
	});

	it("recognizes arg, item, actorKey, and currentVersion interpolation refs with schema tooltips", () => {
		const participantsSchema = {
			kind: "jsonSchema" as const,
			schema: {
				type: "object",
				additionalProperties: {
					type: "object",
					properties: { agent: { type: "string" } },
					required: ["agent"],
				},
			},
		};
		const launchArgs: Record<string, HyperchartLaunchArgumentInfo> = {
			participants: {
				schema: participantsSchema,
			},
		};
		const mapState: HyperchartStateInfo = {
			id: "fanout",
			type: "map",
			status: "running",
			mapConfig: {
				over: 'arg("participants")',
				overSchema: participantsSchema,
			},
		};
		const childState: HyperchartStateInfo = {
			id: "fanout.work",
			scopeParentId: "fanout",
			type: "agent",
			status: "running",
		};
		const allStates = [mapState, childState];

		expect(hasInterpolation('Run for {arg("participants")} and {actorKey()}')).toBe(true);
		expect(hasInterpolation('Item {item("agent")} at {currentVersion("doc.md")}')).toBe(true);
		expect(interpolationAction('arg("participants")', mapState, allStates, { launchArgs })).toMatchObject({
			tone: "input",
			title: expect.stringContaining("Record<string"),
		});
		expect(interpolationAction('item("agent")', childState, allStates, {})).toMatchObject({
			tone: "input",
			title: "string",
		});
		expect(interpolationAction("actorKey()", childState, allStates, {})).toMatchObject({
			tone: "actorInput",
			title: "string",
		});
		expect(interpolationAction('currentVersion("doc.md")', childState, allStates, {})).toMatchObject({
			tone: "plain",
			title: "artifact revision",
		});
		expect(interpolationAction('arg("participants")', mapState, allStates, {})).toMatchObject({
			tone: "input",
			title: "arg",
		});
	});
});
