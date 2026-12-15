import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chart, final } from "../packages/hyperchart/src/index.js";
import { gate, user } from "../packages/hyperchart/src/core/dsl.js";
import { createMachine, stepMachine, type Effect } from "../packages/hyperchart/src/core/machine.js";
import { normalizeChartConfig } from "../packages/hyperchart/src/core/normalize.js";
import { createBranchProjection, projectBranch } from "../packages/hyperchart/src/core/projection.js";
import type { ChartAst } from "../packages/hyperchart/src/core/types.js";
import type { DurableRecordDraft } from "../packages/hyperchart/src/core/durable_events.js";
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

function userGateEffects(effects: readonly Effect[]) {
	return effects.flatMap((effect) =>
		effect.kind === "user_gate"
			? [effect.op === "deliver" ? `deliver:${effect.opened.seqId}` : `settle:${effect.gateSeqId}`]
			: [],
	);
}

async function openedGate(kind: "user" | "gate") {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-user-gate-effect-"));
	roots.push(root);
	const ast = normalized(
		chart({
			kind: "chart",
			id: "effect",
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
	const records = await collectHistoryRecords(store, "main");
	const machine = createMachine(ast, projectBranch(createBranchProjection(ast), ast, records));
	const append = async (drafts: readonly DurableRecordDraft[]) => {
		const stamped = await store.appendDrafts(drafts);
		return stepMachine(machine, {
			kind: "durable_records_added",
			effectId: `test:${stamped[0]!.seqId}`,
			records: stamped,
		});
	};
	return { machine, actionUid: state.action.uid, gateSeqId: opened!.seqId, append };
}

describe("user_gate effect", () => {
	it("delivers an open unconfirmed user gate once per machine lifetime and settles it when presented", async () => {
		const f = await openedGate("user");
		const started = stepMachine(f.machine, { kind: "start" });
		expect(started.kind).toBe("effect");
		expect(userGateEffects(started.kind === "effect" ? started.effects : [])).toEqual([`deliver:${f.gateSeqId}`]);
		// Nothing changed: the delivery is already dispatched in this lifetime.
		const again = stepMachine(f.machine, { kind: "start" });
		expect(userGateEffects(again.kind === "effect" ? again.effects : [])).toEqual([]);

		const presented = await f.append([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		expect(userGateEffects(presented.kind === "effect" ? presented.effects : [])).toEqual([`settle:${f.gateSeqId}`]);
		const idle = stepMachine(f.machine, { kind: "start" });
		expect(userGateEffects(idle.kind === "effect" ? idle.effects : [])).toEqual([]);
	});

	it("settles when the gate resolves, and a fresh machine redelivers a gate nobody confirmed", async () => {
		const f = await openedGate("user");
		stepMachine(f.machine, { kind: "start" });
		const resolved = await f.append([
			{
				type: "user_interaction",
				kind: "resolved",
				gateSeqId: f.gateSeqId,
				actionUid: f.actionUid,
				event: { type: "APPROVED" },
			},
		]);
		const effects = resolved.kind === "effect" || resolved.kind === "final" ? resolved.effects : [];
		expect(userGateEffects(effects)).toEqual([`settle:${f.gateSeqId}`]);

		const restarted = await openedGate("user");
		const fresh = stepMachine(restarted.machine, { kind: "start" });
		expect(userGateEffects(fresh.kind === "effect" ? fresh.effects : [])).toEqual([`deliver:${restarted.gateSeqId}`]);
	});

	it("fails the branch at the gate's state when the controller gives up delivering, and ignores a stale give-up", async () => {
		const f = await openedGate("user");
		const started = stepMachine(f.machine, { kind: "start" });
		const deliver =
			started.kind === "effect" ? started.effects.find((effect) => effect.kind === "user_gate") : undefined;
		if (deliver?.kind !== "user_gate" || deliver.op !== "deliver") {
			throw new Error("expected a deliver effect");
		}
		const failed = stepMachine(f.machine, { kind: "user_gate", effectId: deliver.id, error: "nobody listening" });
		const appended =
			failed.kind === "effect" ? failed.effects.find((effect) => effect.kind === "durable_records") : undefined;
		expect(appended?.kind === "durable_records" ? appended.records : []).toEqual([
			{
				type: "failure_intent",
				origin: "ask",
				error: "nobody listening",
				failureKind: "runtime",
				code: "USER_GATE_UNDELIVERED",
			},
		]);

		const confirmed = await openedGate("user");
		const run = stepMachine(confirmed.machine, { kind: "start" });
		const id = run.kind === "effect" ? run.effects.find((effect) => effect.kind === "user_gate")?.id : undefined;
		await confirmed.append([
			{
				type: "user_interaction",
				kind: "presented",
				gateSeqId: confirmed.gateSeqId,
				actionUid: confirmed.actionUid,
				host: "pi",
				sessionId: "a",
			},
		]);
		const stale = stepMachine(confirmed.machine, { kind: "user_gate", effectId: id!, error: "late" });
		expect(stale.kind === "effect" ? stale.effects.filter((effect) => effect.kind === "durable_records") : []).toEqual(
			[],
		);
	});

	it("never delivers a machine gate()", async () => {
		const f = await openedGate("gate");
		const started = stepMachine(f.machine, { kind: "start" });
		expect(userGateEffects(started.kind === "effect" ? started.effects : [])).toEqual([]);
	});
});
