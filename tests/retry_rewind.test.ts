import { describe, expect, it } from "vitest";
import { chart, compound, final, hyperchartSource, map, normalizeChartConfig, tsAction } from "@surprisal/hyperchart";
import type { DurableLogRecord } from "@surprisal/hyperchart";
import { findRewindMatch, resolveRetryRewindSeq, type RetryRewindReader } from "@surprisal/hyperchart/runner";

function makeReader(
	headSeqId: number | null,
	records: readonly DurableLogRecord[],
): RetryRewindReader & {
	captureSnapshot: (branchId: string) => Promise<{ branchId: string; headSeqId: number | null }>;
} {
	const bySeq = new Map(records.map((record) => [record.seqId, record]));
	return {
		captureSnapshot: async (branchId) => ({ branchId, headSeqId }),
		getBranch: async () => ({ branchId: "main", headSeqId, createdAt: 0 }),
		getRecord: async (seqId) => bySeq.get(seqId),
	};
}

function stateAction(
	seqId: number,
	parentId: number | null,
	state: string,
	kind: "invoke" | "complete" | "validated" | "retry",
	eventType?: string,
): DurableLogRecord {
	return {
		seqId,
		parentId,
		branchId: "main",
		timestamp: seqId * 1000,
		type: "state_action",
		kind,
		actionUid: { chart: "test-chart", state, action: "tsImport" },
		...(eventType === undefined ? {} : { event: { type: eventType } }),
	} as unknown as DurableLogRecord;
}

function failureIntent(
	seqId: number,
	parentId: number | null,
	origin: string,
	options?: { error?: string; code?: string },
): DurableLogRecord {
	return {
		seqId,
		parentId,
		branchId: "main",
		timestamp: seqId * 1000,
		type: "failure_intent",
		origin,
		error: options?.error ?? "failed",
		...(options?.code === undefined ? {} : { code: options.code }),
	} as unknown as DurableLogRecord;
}

function experimentChart(routeRetryFrom?: string | { state: string; whenCodes?: readonly string[] }) {
	return chart({
		id: "retry-from-test",
		initial: "prepare",
		states: {
			prepare: {
				kind: "state",
				action: tsAction("./step.mjs", "prepare"),
				transitions: { READY: "experiment" },
			},
			experiment: compound({
				initial: "run",
				states: {
					run: {
						kind: "state",
						action: tsAction("./step.mjs", "run"),
						transitions: { RAN: "review" },
					},
					review: {
						kind: "state",
						action: tsAction("./step.mjs", "review"),
						transitions: { REVIEWED: "route" },
					},
					route: {
						kind: "state",
						...(routeRetryFrom === undefined ? {} : { retryFrom: routeRetryFrom }),
						action: tsAction("./step.mjs", "route"),
						transitions: {
							RETRY: "run",
							COMPLETE: "finalize",
						},
					},
					finalize: {
						kind: "state",
						action: tsAction("./step.mjs", "finalize"),
						transitions: { FINALIZED: "done" },
					},
					done: final(),
				},
				onDone: "done",
			}),
			done: final(),
		},
	});
}

describe("declarative retryFrom and to=retry rewind", () => {
	it("normalizes, validates, and renders retryFrom in chart source", () => {
		const valid = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		expect(valid.ok).toBe(true);
		if (!valid.ok) {
			return;
		}
		const route = valid.ast.states["experiment.route"];
		expect(route?.kind).toBe("state");
		if (route?.kind === "state") {
			expect(route.retryFrom).toEqual({
				state: "experiment",
				whenCodes: ["EXPERIMENT_REJECTED"],
			});
		}
		const source = hyperchartSource(valid.ast);
		expect(source).toContain("retryFrom:");
		expect(source).toContain('"EXPERIMENT_REJECTED"');

		const unknown = normalizeChartConfig(experimentChart("does.not.exist"));
		expect(unknown.ok).toBe(false);
		if (!unknown.ok) {
			expect(unknown.diagnostics.some((d) => d.code === "UNKNOWN_RETRY_FROM_TARGET")).toBe(true);
		}

		const finalTarget = normalizeChartConfig(experimentChart("done"));
		expect(finalTarget.ok).toBe(false);
		if (!finalTarget.ok) {
			expect(finalTarget.diagnostics.some((d) => d.code === "INVALID_RETRY_FROM_TARGET")).toBe(true);
		}

		const badCodes = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: [] }));
		expect(badCodes.ok).toBe(false);
		if (!badCodes.ok) {
			expect(badCodes.diagnostics.some((d) => d.code === "INVALID_RETRY_FROM")).toBe(true);
		}
	});

	it("rewinds to compound entry when failure code matches retryFrom.whenCodes, skipping interleaved records", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const emitBefore = {
			seqId: 100,
			parentId: 99,
			branchId: "main",
			timestamp: 100_000,
			type: "emit",
			origin: "prepare",
		} as unknown as DurableLogRecord;
		const interleavedTimer = {
			seqId: 109,
			parentId: 108,
			branchId: "main",
			timestamp: 109_000,
			type: "state_timer",
			state: "experiment.run",
		} as unknown as DurableLogRecord;

		const reader = makeReader(114, [
			stateAction(99, null, "prepare", "complete"),
			emitBefore,
			// Attempt 1
			stateAction(101, 100, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(103, 102, "experiment.review", "invoke"),
			stateAction(104, 103, "experiment.review", "complete"),
			stateAction(105, 104, "experiment.route", "invoke"),
			stateAction(106, 105, "experiment.route", "complete"),
			// Attempt 2
			stateAction(107, 106, "experiment.run", "invoke"),
			stateAction(108, 107, "experiment.run", "complete"),
			interleavedTimer,
			stateAction(110, 109, "experiment.review", "invoke"),
			stateAction(111, 110, "experiment.review", "complete"),
			stateAction(112, 111, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(101);
		const match = await findRewindMatch(reader as never, { branchId: "main", to: "retry", mode: "before" }, parsed.ast);
		expect(match.recordSeqId).toBe(101);
		expect(match.targetHeadSeqId).toBe(100);
	});

	it("falls back to single-state invoke rewind when failure code does not match whenCodes", async () => {
		const parsed = normalizeChartConfig(experimentChart({ state: "experiment", whenCodes: ["EXPERIMENT_REJECTED"] }));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const reader = makeReader(114, [
			stateAction(101, null, "experiment.run", "invoke"),
			stateAction(102, 101, "experiment.run", "complete"),
			stateAction(110, 102, "experiment.review", "invoke"),
			stateAction(111, 110, "experiment.review", "complete"),
			stateAction(112, 111, "experiment.route", "invoke"),
			failureIntent(114, 112, "experiment.route", { error: "ENOENT" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(112);
	});

	it("does not cross an earlier completed compound visit when rewinding via retryFrom", async () => {
		const parsed = normalizeChartConfig(experimentChart("experiment"));
		if (!parsed.ok) {
			throw new Error("expected valid chart");
		}

		const reader = makeReader(210, [
			stateAction(190, null, "experiment.run", "invoke"),
			stateAction(195, 190, "experiment.finalize", "complete", "FINALIZED"),
			stateAction(201, 195, "experiment.run", "invoke"),
			stateAction(202, 201, "experiment.run", "complete"),
			stateAction(203, 202, "experiment.review", "invoke"),
			stateAction(204, 203, "experiment.review", "complete"),
			stateAction(205, 204, "experiment.route", "invoke"),
			failureIntent(210, 205, "experiment.route", { code: "EXPERIMENT_REJECTED" }),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", parsed.ast)).toBe(201);
	});

	it("supports atomic retryFrom targets and concretizes map instance prefixes", async () => {
		const mapped = normalizeChartConfig(
			chart({
				id: "mapped-retry",
				initial: "seed",
				states: {
					seed: {
						kind: "state",
						action: tsAction("./step.mjs", "seed"),
						transitions: { READY: "batch" },
					},
					batch: map({
						over: { kind: "result", state: "seed" },
						initial: "work",
						states: {
							work: compound({
								initial: "run",
								states: {
									run: {
										kind: "state",
										action: tsAction("./step.mjs", "run"),
										transitions: { RAN: "check" },
									},
									check: {
										kind: "state",
										retryFrom: "batch.work.run",
										action: tsAction("./step.mjs", "check"),
										transitions: { RETRY: "run", OK: "done" },
									},
									done: final(),
								},
								onDone: "done",
							}),
							done: final(),
						},
						onDone: "done",
					}),
					done: final(),
				},
			}),
		);
		if (!mapped.ok) {
			throw new Error("expected valid mapped chart");
		}

		const reader = makeReader(50, [
			stateAction(10, null, "batch#1.work.run", "invoke"),
			stateAction(20, 10, "batch#2.work.run", "invoke"),
			stateAction(21, 20, "batch#2.work.run", "complete"),
			stateAction(22, 21, "batch#2.work.check", "invoke"),
			stateAction(23, 22, "batch#2.work.check", "complete", "RETRY"),
			stateAction(30, 23, "batch#2.work.run", "invoke"),
			stateAction(31, 30, "batch#2.work.run", "complete"),
			stateAction(40, 31, "batch#2.work.check", "invoke"),
			failureIntent(50, 40, "batch#2.work.check"),
		]);

		expect(await resolveRetryRewindSeq(reader, "main", mapped.ast)).toBe(20);
	});
});
