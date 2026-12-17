/** @vitest-environment jsdom */
import assert from "node:assert/strict";
import { createElement } from "react";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
	actor,
	actorPool,
	agent,
	arg,
	artifact,
	artifactOf,
	call,
	chart,
	currentVersion,
	event,
	final,
	item,
	json,
	map,
	message,
	protocol,
	receive,
	reply,
	script,
	send,
} from "../packages/hyperchart/src/core/dsl.js";
import { StateDetails } from "../packages/hyperchart/src/react/components/inspector/details/StateDetails.js";
import { transitionBindingTitle } from "../packages/hyperchart/src/react/components/inspector/helpers/transitions.js";
import { storyScenario } from "../packages/hyperchart/src/react/fixtures/story-scenario.js";

afterEach(cleanup);

function tooltip(trigger: HTMLElement) {
	fireEvent.pointerEnter(trigger);
	const text = screen.getByRole("tooltip").textContent;
	fireEvent.pointerLeave(trigger);
	return text;
}

describe("Inspector actor and transition details", () => {
	it.each([
		"actor",
		"actorPool",
	])("keeps %s reads and artifact schemas local even with a chart-level namesake", (kind) => {
		const Writer = actor({
			input: z.object({}),
			protocol: protocol({ WRITE: message({ input: z.object({}) }) }),
			initial: "idle",
			states: {
				idle: receive({ on: { WRITE: "draft" } }),
				draft: {
					kind: "state",
					action: agent("writer", { artifacts: { note: artifact("local.json", z.object({ body: z.string() })) } }),
					transitions: { DONE: "verify" },
				},
				verify: {
					kind: "state",
					action: agent("reader", { reads: [artifactOf("draft", { artifact: "note" })] }),
					transitions: { DONE: "settle" },
				},
				settle: reply({ target: "idle" }),
			},
		});
		const writer = kind === "actor" ? Writer({}) : actorPool({ worker: Writer, concurrency: 2 })({});
		const scenario = storyScenario(
			chart({
				kind: "chart",
				id: "local-read",
				actors: { writer },
				initial: "draft",
				states: {
					draft: {
						kind: "state",
						action: agent("other", { artifacts: { note: artifact("chart.json", z.object({ body: z.number() })) } }),
						transitions: { DONE: "send" },
					},
					send: send({ to: writer, event: "WRITE", input: {}, target: "done" }),
					done: final(),
				},
			}),
		);
		const base = kind === "actor" ? "@writer" : "@writer.$worker";
		const { states } = scenario.staticRun();
		const reader = states.find((state) => state.id === `${base}.verify`);
		const ref = scenario.inspect.states
			.find((state) => state.id === reader?.id)
			?.refs?.find((ref) => ref.kind === "artifactOf");
		assert(reader && ref);
		expect(reader.readArtifacts).toMatchObject([{ sourceState: `${base}.draft`, path: "local.json" }]);
		expect(transitionBindingTitle(reader, ref, states)).toContain("body: string");
		const onHighlightArtifact = vi.fn();
		render(createElement(StateDetails, { state: reader, allStates: states, onHighlightArtifact }));
		fireEvent.click(screen.getByText(`${base}.draft → note`));
		expect(onHighlightArtifact).toHaveBeenCalledWith(`${base}.draft`, "note");
	});

	it("renders the agent recovery policy separately from a guard override", () => {
		const { states } = storyScenario(
			chart({
				kind: "chart",
				id: "recovery",
				initial: "review",
				states: {
					review: {
						kind: "state",
						action: agent("reviewer", {
							onFail: { nudge: 3, restart: 2 },
							validation: { guard: script("node", ["check.js"]), onFail: "fail" },
						}),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		).staticRun();
		const state = states.find((state) => state.id === "review");
		assert(state);
		render(createElement(StateDetails, { state, allStates: states }));
		expect(screen.getByText("Agent onFail:").parentElement?.textContent).toContain("nudges/session: 3 · restarts: 2");
		expect(screen.getByText("validation recovery ≤0")).toBeTruthy();
	});

	it("types map item, JSON-wrapped and artifact version bindings in transition tooltips", () => {
		const row = z.object({ count: z.number() });
		const { states } = storyScenario(
			chart({
				kind: "chart",
				id: "typed-bindings",
				args: { rows: { schema: z.array(row) } },
				initial: "rows",
				states: {
					rows: map({
						over: arg("rows"),
						initial: "start",
						onDone: "end",
						states: {
							start: {
								kind: "state",
								action: agent("worker"),
								transitions: {
									DONE: {
										target: "finish",
										input: {
											row: item(),
											count: item("count"),
											encoded: json(item()),
											revision: currentVersion("note.md"),
										},
									},
								},
							},
							finish: {
								kind: "state",
								input: { row, count: z.number(), encoded: row, revision: z.object({}) },
								action: agent("finish"),
								transitions: { DONE: "done" },
							},
							done: final(),
						},
					}),
					end: final(),
				},
			}),
		).staticRun();
		const state = states.find((state) => state.id === "rows.start");
		assert(state);
		render(createElement(StateDetails, { state, allStates: states }));
		expect(tooltip(screen.getByText("item()"))).toContain("count: number");
		expect(tooltip(screen.getByText('item("count")'))).toBe("number");
		expect(tooltip(screen.getByText("json(item())"))).toContain("count: number");
		expect(tooltip(screen.getByText('currentVersion("note.md")'))).toBe("artifact revision");
	});

	it("uses the matching named call reply for each event binding", () => {
		const Service = actor({
			input: z.object({}),
			protocol: protocol({
				CHECK: message({
					input: z.object({}),
					replies: { YES: z.object({ value: z.string() }), NO: z.object({ value: z.number() }) },
				}),
			}),
			initial: "idle",
			states: {
				idle: receive({ on: { CHECK: "accept" } }),
				accept: reply({ target: "idle", event: "YES", output: { value: "ok" } }),
			},
		});
		const service = Service({});
		const { states } = storyScenario(
			chart({
				kind: "chart",
				id: "call-bindings",
				actors: { service },
				initial: "check",
				states: {
					check: call({
						to: service,
						event: "CHECK",
						input: {},
						transitions: {
							YES: { target: "consume", input: { data: event() } },
							NO: { target: "consume", input: { data: event("value") } },
						},
					}),
					consume: {
						kind: "state",
						input: { data: z.union([z.object({ value: z.string() }), z.number()]) },
						action: agent("consume"),
						transitions: { DONE: "done" },
					},
					done: final(),
				},
			}),
		).staticRun();
		const state = states.find((state) => state.id === "check");
		assert(state);
		render(createElement(StateDetails, { state, allStates: states }));
		expect(tooltip(screen.getByText("event()"))).toContain("value: string");
		expect(tooltip(screen.getByText("event().value"))).toBe("number");
	});
});
