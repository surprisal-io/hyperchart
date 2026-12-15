import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	resolveRunPaths,
	withRunStorage,
	type RunStorage,
} from "../../packages/hyperchart/src/runtime/generic/run_paths.js";
import { initializeRun, saveRunMeta } from "../../packages/hyperchart/src/runtime/generic/run_dir.js";
import { openRunLogStore } from "../../packages/hyperchart/src/runtime/generic/log_store_factory.js";
import {
	confirmTerminalNotificationPresented,
	hasTerminalPresented,
	readRunStatus,
} from "../../packages/hyperchart/src/runtime/generic/run_status.js";
import {
	connectRunEvents,
	type RunEventClient,
	type RunnerToHostMessage,
} from "../../packages/hyperchart/src/runtime/generic/run_events.js";
import {
	createHyperchartRunnerController,
	type HyperchartRunnerController,
} from "../../packages/hyperchart/src/runner/runner_main.js";
import { collectHistoryRecords } from "../helpers/history.js";

const roots: string[] = [];
const controllers: HyperchartRunnerController[] = [];
const clients: RunEventClient[] = [];
afterEach(async () => {
	for (const client of clients.splice(0)) {
		client.close();
	}
	for (const controller of controllers.splice(0)) {
		await controller.stop().catch(() => {});
	}
	for (const root of roots.splice(0)) {
		rmSync(root, { recursive: true, force: true });
	}
});

type Fixture = { root: string; storage: RunStorage; chartPath: string; runId: string };

function fixture(): Fixture {
	const root = mkdtempSync(join(tmpdir(), "hyperchart-user-gate-events-"));
	roots.push(root);
	const storage: RunStorage = { kind: "jsonl", rootDir: join(root, "runs"), layout: "sha256" };
	mkdirSync(storage.rootDir);
	const chartPath = join(root, "chart.ts");
	writeFileSync(
		chartPath,
		`import { chart, user, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "events", initial: "ask", states: {
  ask: { kind: "state", action: user({ prompt: "Approve the release?", options: ["APPROVED"] }), transitions: { APPROVED: "done" } },
  done: final(),
} });`,
	);
	return { root, storage, chartPath, runId: "events-run" };
}

async function seed(f: Fixture) {
	await initializeRun(f.runId);
	await saveRunMeta(f.runId, {
		chartId: "events",
		chartPath: f.chartPath,
		workDir: f.root,
		createdAt: new Date().toISOString(),
		originSessionId: "session-a",
	});
}

async function controllerFor(
	f: Fixture,
	options: { attemptId: string; userGateDelivery?: { initialDelayMs: number; maxDelayMs: number; deadlineMs: number } },
) {
	const controller = await createHyperchartRunnerController(
		{
			runId: f.runId,
			storage: f.storage,
			chartId: "events",
			chartPath: f.chartPath,
			workDir: f.root,
			branchId: "main",
			attemptId: options.attemptId,
			...(options.userGateDelivery === undefined ? {} : { userGateDelivery: options.userGateDelivery }),
		},
		() => ({
			start() {},
			async cancel() {},
			async dispose() {},
			async steer() {
				return false;
			},
		}),
	);
	controllers.push(controller);
	return controller;
}

/** The runner's socket appears shortly after construction; a host connects when it is there. */
async function connectHost(f: Fixture, onMessage: (message: RunnerToHostMessage) => void) {
	for (let attempt = 0; attempt < 50; attempt++) {
		const client = await connectRunEvents(f.runId, f.storage, { onMessage });
		if (client !== undefined) {
			clients.push(client);
			return client;
		}
		await new Promise((resolve) => setTimeout(resolve, 20));
	}
	throw new Error("runner events socket never appeared");
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 5_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const value = read();
		if (value !== undefined) {
			return value;
		}
		if (Date.now() > deadline) {
			throw new Error("condition not met in time");
		}
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

async function presentedRecords(f: Fixture) {
	return withRunStorage(f.storage, async () => {
		const store = await openRunLogStore(f.runId, { access: "read" });
		try {
			return (await collectHistoryRecords(store, "main")).filter(
				(record) => record.type === "user_interaction" && record.kind === "presented",
			);
		} finally {
			await store.close();
		}
	});
}

describe("user gate events over the JSONL runner socket", () => {
	it("publishes the open gate with content, records the host's confirmation, and stops re-sending", async () => {
		const f = fixture();
		await withRunStorage(f.storage, async () => {
			await seed(f);
			const received: RunnerToHostMessage[] = [];
			const controller = await controllerFor(f, {
				attemptId: "a",
				userGateDelivery: { initialDelayMs: 100, maxDelayMs: 100, deadlineMs: 60_000 },
			});
			const running = controller.start();
			const host = await connectHost(f, (message) => received.push(message));
			const gate = await waitFor(() => received.find((message) => message.kind === "user_gate"));
			expect(gate).toMatchObject({
				kind: "user_gate",
				runId: f.runId,
				branchId: "main",
				prompt: "Approve the release?",
				options: ["APPROVED"],
				events: ["APPROVED"],
				attempt: 1,
			});
			// Unconfirmed, the runner keeps re-sending.
			await waitFor(() => (received.filter((message) => message.kind === "user_gate").length >= 2 ? true : undefined));

			host.send({
				kind: "presented",
				runId: f.runId,
				branchId: "main",
				gateSeqId: gate.gateSeqId,
				host: "pi",
				sessionId: "s1",
			});
			await expect.poll(async () => (await presentedRecords(f)).length, { timeout: 5_000 }).toBe(1);
			expect((await presentedRecords(f))[0]).toMatchObject({ gateSeqId: gate.gateSeqId, host: "pi", sessionId: "s1" });

			// A second confirmation from the same session is idempotent; another session is recorded too.
			host.send({
				kind: "presented",
				runId: f.runId,
				branchId: "main",
				gateSeqId: gate.gateSeqId,
				host: "pi",
				sessionId: "s1",
			});
			host.send({
				kind: "presented",
				runId: f.runId,
				branchId: "main",
				gateSeqId: gate.gateSeqId,
				host: "claude",
				sessionId: "s2",
			});
			await expect
				.poll(async () => (await presentedRecords(f)).map((record) => `${(record as { host: string }).host}`).sort(), {
					timeout: 5_000,
				})
				.toEqual(["claude", "pi"]);

			// Confirmed: no further sends even across retry intervals, and hello does not re-serve it.
			const count = received.length;
			await new Promise((resolve) => setTimeout(resolve, 350));
			host.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			await new Promise((resolve) => setTimeout(resolve, 150));
			expect(received.length).toBe(count);

			await controller.respondToUserInteraction("main", gate.gateSeqId, { type: "APPROVED" });
			await expect(running).resolves.toMatchObject({ state: "complete" });
		});
	});

	it("re-serves an unconfirmed gate to a connecting host and after a runner restart, but not a confirmed one", async () => {
		const f = fixture();
		await withRunStorage(f.storage, async () => {
			await seed(f);
			const first = await controllerFor(f, {
				attemptId: "a",
				userGateDelivery: { initialDelayMs: 60_000, maxDelayMs: 60_000, deadlineMs: 600_000 },
			});
			void first.start();
			const early: RunnerToHostMessage[] = [];
			const host = await connectHost(f, (message) => early.push(message));
			// The first send may have happened before this host connected; hello serves it now.
			host.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			const gate = await waitFor(() => early.find((message) => message.kind === "user_gate"));
			expect(gate.attempt).toBe(1);
			await first.stop();
			host.close();

			// A restarted runner redelivers the still-unconfirmed gate.
			const second = await controllerFor(f, {
				attemptId: "b",
				userGateDelivery: { initialDelayMs: 60_000, maxDelayMs: 60_000, deadlineMs: 600_000 },
			});
			void second.start();
			const late: RunnerToHostMessage[] = [];
			const host2 = await connectHost(f, (message) => late.push(message));
			host2.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			const again = await waitFor(() => late.find((message) => message.kind === "user_gate"));
			expect(again.gateSeqId).toBe(gate.gateSeqId);
			host2.send({
				kind: "presented",
				runId: f.runId,
				branchId: "main",
				gateSeqId: gate.gateSeqId,
				host: "pi",
				sessionId: "s1",
			});
			await expect.poll(async () => (await presentedRecords(f)).length, { timeout: 5_000 }).toBe(1);
			await second.stop();
			host2.close();

			// Confirmed in the journal: a third runner does not deliver it again.
			const third = await controllerFor(f, {
				attemptId: "c",
				userGateDelivery: { initialDelayMs: 60_000, maxDelayMs: 60_000, deadlineMs: 600_000 },
			});
			void third.start();
			const silent: RunnerToHostMessage[] = [];
			const host3 = await connectHost(f, (message) => silent.push(message));
			host3.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			await new Promise((resolve) => setTimeout(resolve, 300));
			expect(silent).toEqual([]);
		});
	});

	it("fails the branch at the gate's state when no host confirms it before the delivery deadline", async () => {
		const f = fixture();
		await withRunStorage(f.storage, async () => {
			await seed(f);
			const controller = await controllerFor(f, {
				attemptId: "a",
				userGateDelivery: { initialDelayMs: 30, maxDelayMs: 30, deadlineMs: 200 },
			});
			const outcome = await controller.start();
			expect(outcome.state).toBe("failed");
			expect(outcome.error).toMatch(/No host confirmed presentation of user gate/);
			const store = await openRunLogStore(f.runId, { access: "read" });
			try {
				// The failure is a durable branch fact at the gate's state, not a runner abort.
				const records = await collectHistoryRecords(store, "main");
				expect(records.find((record) => record.type === "failure_intent")).toMatchObject({
					origin: "ask",
					failureKind: "runtime",
					code: "USER_GATE_UNDELIVERED",
				});
				expect((await store.readRunStatus())?.state).toBe("failed");
			} finally {
				await store.close();
			}
		});
	});

	it("pushes terminal notification over the socket on completion, redelivers after unconfirmed resume, and clears terminalPresented on resume", async () => {
		const f = fixture();
		writeFileSync(
			f.chartPath,
			`import { chart, final } from "@surprisal/hyperchart";
export default chart({ kind: "chart", id: "events", initial: "done", states: { done: final() } });`,
		);
		await withRunStorage(f.storage, async () => {
			await seed(f);
			const received1: RunnerToHostMessage[] = [];
			const controller1 = await controllerFor(f, { attemptId: "attempt-1" });
			const host1 = await connectHost(f, (message) => received1.push(message));
			host1.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			await expect(controller1.start()).resolves.toMatchObject({ state: "complete" });
			const terminal1 = await waitFor(() => received1.find((message) => message.kind === "terminal"));
			expect(terminal1.payload).toMatchObject({ runId: f.runId, chartId: "events", outcome: "complete" });

			const runDir = resolveRunPaths(f.runId, f.storage).runDir;
			expect(existsSync(join(runDir, "terminal-notification"))).toBe(false);
			expect(existsSync(join(runDir, "terminal-notification-history"))).toBe(false);

			const status1 = await readRunStatus(f.runId);
			expect(status1?.terminalNotification).toEqual(terminal1.payload);
			expect(hasTerminalPresented(status1, "pi", "s1")).toBe(false);

			// Resume without confirmation: a connected host receives the terminal notification again.
			const received2: RunnerToHostMessage[] = [];
			const controller2 = await controllerFor(f, { attemptId: "attempt-2" });
			const host2 = await connectHost(f, (message) => received2.push(message));
			host2.send({ kind: "hello", runId: f.runId, host: "pi", sessionId: "s1" });
			await expect(controller2.start()).resolves.toMatchObject({ state: "complete" });
			const terminal2 = await waitFor(() => received2.find((message) => message.kind === "terminal"));
			expect(terminal2.payload.outcome).toBe("complete");

			// Confirm idempotently by host+sessionId even after the runner exited.
			await confirmTerminalNotificationPresented(f.runId, "pi", "s1");
			await confirmTerminalNotificationPresented(f.runId, "pi", "s1");
			await confirmTerminalNotificationPresented(f.runId, "claude", "s1");
			const confirmed = await readRunStatus(f.runId);
			expect(confirmed?.terminalPresented).toHaveLength(2);
			expect(hasTerminalPresented(confirmed, "pi", "s1")).toBe(true);
			expect(hasTerminalPresented(confirmed, "claude", "s1")).toBe(true);

			// Starting a new resumed attempt clears terminalPresented in status.
			const controller3 = await controllerFor(f, { attemptId: "attempt-3" });
			const starting = await readRunStatus(f.runId);
			expect(starting?.state).toBe("starting");
			expect(starting?.terminalNotification).toBeUndefined();
			expect(starting?.terminalPresented).toBeUndefined();
			await expect(controller3.start()).resolves.toMatchObject({ state: "complete" });
		});
	});
});

const dsn = process.env.HYPERCHART_PG_DSN;
const describePg = dsn === undefined ? describe.skip : describe;

describePg("user gate events over PostgreSQL NOTIFY", () => {
	it("carries hello and confirmations to the runner and gates to the host, by reference when too large", async () => {
		const { serveRunEvents } = await import("../../packages/hyperchart/src/runtime/generic/run_events.js");
		const storage: RunStorage = { kind: "postgres", dsn: dsn as string, rootDir: tmpdir(), layout: "sha256" };
		const runId = `events-${Date.now()}`;
		const fromHost: unknown[] = [];
		const server = serveRunEvents(runId, storage, { onMessage: (message) => fromHost.push(message) });
		await server.ready;
		const toHost: RunnerToHostMessage[] = [];
		const client = await connectRunEvents(runId, storage, { onMessage: (message) => toHost.push(message) });
		if (client === undefined) {
			throw new Error("postgres client is always available");
		}
		clients.push(client);
		try {
			client.send({ kind: "hello", runId, host: "pi", sessionId: "s1" });
			client.send({ kind: "presented", runId, branchId: "main", gateSeqId: 7, host: "pi", sessionId: "s1" });
			// A message for another run is filtered on the receiving side.
			client.send({ kind: "hello", runId: "other", host: "pi", sessionId: "s1" });
			await waitFor(() => (fromHost.length >= 2 ? true : undefined));
			expect(fromHost).toHaveLength(2);
			expect(fromHost).toEqual(
				expect.arrayContaining([
					{ kind: "hello", runId, host: "pi", sessionId: "s1" },
					{ kind: "presented", runId, branchId: "main", gateSeqId: 7, host: "pi", sessionId: "s1" },
				]),
			);

			const small: RunnerToHostMessage = {
				kind: "user_gate",
				runId,
				branchId: "main",
				gateSeqId: 7,
				actionUid: { chart: "events", state: "ask", action: "user" },
				prompt: "Approve?",
				options: ["APPROVED"],
				events: ["APPROVED"],
				attempt: 1,
			};
			server.broadcast(small);
			server.broadcast({ ...small, gateSeqId: 8, prompt: "x".repeat(9_000) });
			const smallTerminal: RunnerToHostMessage = {
				kind: "terminal",
				runId,
				payload: { runId, branchId: "main", chartId: "events", outcome: "complete", prompt: "Done.", artifacts: [] },
				attempt: 1,
			};
			server.broadcast(smallTerminal);
			server.broadcast({
				...smallTerminal,
				payload: { ...smallTerminal.payload, prompt: "y".repeat(9_000) },
			});
			client.send({ kind: "terminal_presented", runId, host: "pi", sessionId: "s1" });
			await waitFor(() => (toHost.length >= 4 && fromHost.length >= 3 ? true : undefined));
			expect(toHost).toHaveLength(4);
			expect(toHost).toEqual(
				expect.arrayContaining([
					small,
					{ kind: "user_gate_ref", runId, branchId: "main", gateSeqId: 8, attempt: 1 },
					smallTerminal,
					{ kind: "terminal_ref", runId, attempt: 1 },
				]),
			);
			expect(fromHost).toEqual(
				expect.arrayContaining([{ kind: "terminal_presented", runId, host: "pi", sessionId: "s1" }]),
			);
		} finally {
			await server.close();
		}
	});

	it("runs the full confirmation flow through a PostgreSQL-backed runner", async () => {
		const f = fixture();
		const storage: RunStorage = { kind: "postgres", dsn: dsn as string, rootDir: f.storage.rootDir, layout: "sha256" };
		const pg = { ...f, storage, runId: `events-run-${Date.now()}` };
		await withRunStorage(storage, async () => {
			await seed(pg);
			const received: RunnerToHostMessage[] = [];
			const controller = await controllerFor(pg, {
				attemptId: "a",
				userGateDelivery: { initialDelayMs: 100, maxDelayMs: 100, deadlineMs: 60_000 },
			});
			const running = controller.start();
			const host = await connectHost(pg, (message) => received.push(message));
			host.send({ kind: "hello", runId: pg.runId, host: "pi", sessionId: "s1" });
			const gate = await waitFor(() => received.find((message) => message.kind === "user_gate"));
			host.send({
				kind: "presented",
				runId: pg.runId,
				branchId: "main",
				gateSeqId: gate.gateSeqId,
				host: "pi",
				sessionId: "s1",
			});
			await expect.poll(async () => (await presentedRecords(pg)).length, { timeout: 5_000 }).toBe(1);
			await controller.respondToUserInteraction("main", gate.gateSeqId, { type: "APPROVED" });
			await expect(running).resolves.toMatchObject({ state: "complete" });
			const terminal = await waitFor(() => received.find((message) => message.kind === "terminal"));
			expect(terminal.payload).toMatchObject({ runId: pg.runId, chartId: "events", outcome: "complete" });

			// PostgreSQL run must not create any terminal-notification* files on disk.
			const runDir = resolveRunPaths(pg.runId, storage).runDir;
			expect(existsSync(join(runDir, "terminal-notification"))).toBe(false);
			expect(existsSync(join(runDir, "terminal-notification-history"))).toBe(false);

			const status = await readRunStatus(pg.runId);
			expect(status?.terminalNotification).toEqual(terminal.payload);
			expect(hasTerminalPresented(status, "pi", "s1")).toBe(false);
			await confirmTerminalNotificationPresented(pg.runId, "pi", "s1");
			await confirmTerminalNotificationPresented(pg.runId, "pi", "s1");
			const confirmed = await readRunStatus(pg.runId);
			expect(confirmed?.terminalPresented).toHaveLength(1);
			expect(hasTerminalPresented(confirmed, "pi", "s1")).toBe(true);

			const store = await openRunLogStore(pg.runId, { access: "writer" });
			try {
				await store.deleteRunData();
			} finally {
				await store.close();
			}
		});
	});
});
