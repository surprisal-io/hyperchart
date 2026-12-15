import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chart, final } from "../packages/hyperchart/src/index.js";
import { gate, user } from "../packages/hyperchart/src/core/dsl.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/core/normalize.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import type { ChartAst } from "../packages/hyperchart/src/core/types.js";
import { JsonlLogStore } from "../packages/hyperchart/src/runtime/generic/log_store.js";
import { collectHistoryRecords } from "./helpers/history.js";

const roots: string[] = [];
afterEach(() => {
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

function normalized(config: Parameters<typeof normalizeChartConfig>[0]): ChartAst {
	const result = normalizeChartConfig(config);
	if (!result.ok) {
		throw new Error(result.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
	}
	return result.ast;
}

async function openedGate(kind: "user" | "gate") {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-presented-"));
	roots.push(root);
	const ast = normalized(
		chart({
			kind: "chart",
			id: "presented",
			initial: "ask",
			states: {
				ask: {
					kind: "state",
					action:
						kind === "user"
							? user({ prompt: "Approve?", options: ["APPROVED"] })
							: gate({ event: "approval.requested", payload: { id: "r-1" } }),
					transitions: { APPROVED: "done" },
				},
				done: final(),
			},
		}),
	);
	const state = ast.states.ask;
	if (state?.kind !== "state") {
		throw new Error("bad fixture");
	}
	const store = new JsonlLogStore(join(root, "log.jsonl"));
	await store.initializeRootBranch();
	await store.appendDrafts([{ type: "args", args: {} }]);
	const [invoke] = await store.appendDrafts([
		{ type: "state_action", kind: "invoke", sessionId: "s", actionUid: state.action.uid, definition: state.action },
	]);
	const [opened] = await store.appendDrafts([
		kind === "user"
			? {
					type: "user_interaction",
					kind: "opened",
					actionUid: state.action.uid,
					phaseSeqId: invoke!.seqId,
					prompt: "Approve?",
					options: ["APPROVED"],
					events: ["APPROVED"],
				}
			: {
					type: "gate",
					kind: "opened",
					actionUid: state.action.uid,
					phaseSeqId: invoke!.seqId,
					event: "approval.requested",
					payload: { id: "r-1" },
				},
	]);
	const project = async () =>
		projectBranch(createBranchProjection(ast), ast, await collectHistoryRecords(store, "main"));
	return { ast, store, actionUid: state.action.uid, gateSeqId: opened!.seqId, project };
}

describe("user_interaction/presented", () => {
	it("records which host sessions showed an open user gate without changing openness", async () => {
		const f = await openedGate("user");
		await f.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		let projection = await f.project();
		let open = projection.openUserInteractions[f.gateSeqId];
		expect(open?.status).toBe("open");
		expect(open?.presented).toEqual([{ host: "pi", sessionId: "a", seqId: expect.any(Number) }]);

		// A repeat from the same session replaces its entry; another session is added.
		const [second] = await f.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		await f.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				host: "claude",
				sessionId: "b",
			},
		]);
		projection = await f.project();
		open = projection.openUserInteractions[f.gateSeqId];
		expect(open?.presented?.map((entry) => [entry.host, entry.sessionId])).toEqual([
			["pi", "a"],
			["claude", "b"],
		]);
		expect(open?.presented?.[0]?.seqId).toBe(second!.seqId);

		await f.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "resolved",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				event: { type: "APPROVED" },
			},
		]);
		projection = await f.project();
		expect(projection.openUserInteractions[f.gateSeqId]).toBeUndefined();
		expect(projection.failure).toBeUndefined();
	});

	it("rejects presented for a closed user gate and for a machine gate", async () => {
		const user = await openedGate("user");
		await user.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "resolved",
				gateSeqId: user.gateSeqId,
				actionUid: user.actionUid,
				event: { type: "APPROVED" },
			},
		]);
		await user.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: user.gateSeqId,
				actionUid: user.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		await expect(user.project()).rejects.toThrow(/No open user interaction/);

		const machine = await openedGate("gate");
		await machine.store.appendDrafts([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: machine.gateSeqId,
				actionUid: machine.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		await expect(machine.project()).rejects.toThrow(/No open user interaction/);
	});
});
