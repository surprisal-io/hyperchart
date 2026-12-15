import { openRunLogStore } from "./log_store_factory.js";
import { connectRunEvents } from "./run_events.js";
import { resolveRunPaths, type RunStorage } from "./run_paths.js";
import {
	defaultFailedTerminalNotificationPayload,
	isRunLive,
	runStatusFilePath,
	type HyperchartRunStatus,
	type RunStatusPatch,
} from "./run_status_model.js";

export {
	applyRunStatusPatch,
	defaultFailedTerminalNotificationPayload,
	hasTerminalPresented,
	isPidAlive,
	isRunLive,
	isTerminalRunState,
	normalizeRunStatus,
	normalizeTerminalNotificationPayload,
	RUN_STATUS_FILE,
} from "./run_status_model.js";
export type {
	HyperchartRunState,
	HyperchartRunStatus,
	RunStatusPatch,
	TerminalNotificationPayload,
	TerminalPresentedReceipt,
} from "./run_status_model.js";

/** JSONL-backend file location. PostgreSQL-backed runs keep status in hyperchart_run_status instead. */
export function runStatusPath(runId: string): string {
	return runStatusFilePath(resolveRunPaths(runId).runDir);
}

/** Read the operational status through the configured storage backend. */
export async function readRunStatus(runId: string, storage?: RunStorage): Promise<HyperchartRunStatus | undefined> {
	const store = await openRunLogStore(runId, { access: "read", ...(storage === undefined ? {} : { storage }) });
	try {
		return await store.readRunStatus();
	} finally {
		await store.close();
	}
}

/** Merge a patch into the operational status through the configured storage backend. */
export async function patchRunStatus(
	runId: string,
	patch: RunStatusPatch,
	storage?: RunStorage,
): Promise<HyperchartRunStatus> {
	const store = await openRunLogStore(runId, { access: "read", ...(storage === undefined ? {} : { storage }) });
	try {
		return await store.patchRunStatus(patch);
	} finally {
		await store.close();
	}
}

export function markRunHeartbeat(runId: string): Promise<HyperchartRunStatus> {
	return patchRunStatus(runId, { pid: process.pid, heartbeatAt: Date.now() });
}

/**
 * Repair a runner that exited before recording a terminal status. Returns the
 * current status unchanged when the run is still live or already terminal.
 */
export async function recoverStaleRunStatus(
	runId: string,
	now = Date.now(),
	storage?: RunStorage,
): Promise<HyperchartRunStatus | undefined> {
	const status = await readRunStatus(runId, storage);
	if (status === undefined || (status.state !== "starting" && status.state !== "running") || isRunLive(status, now)) {
		return status;
	}
	const error = status.error ?? "runner exited before recording a terminal status";
	return patchRunStatus(
		runId,
		{
			state: "failed",
			branchIds: [],
			pid: undefined,
			heartbeatAt: undefined,
			exitCode: 1,
			error,
			terminalNotification: defaultFailedTerminalNotificationPayload({
				runId: status.runId,
				branchId: status.branchIds[0] ?? "main",
				chartId: status.chartId,
				error,
			}),
			terminalPresented: undefined,
		},
		storage,
	);
}

/**
 * Confirm that this host session presented the run's terminal notification.
 * Notifies a live runner over the event channel if reachable (to stop backoff
 * retries) and records the confirmation directly in run status (idempotent by
 * host+sessionId) so confirmation works even after the runner has exited.
 */
export async function confirmTerminalNotificationPresented(
	runId: string,
	host: string,
	sessionId: string,
	storage?: RunStorage,
): Promise<HyperchartRunStatus> {
	const resolvedStorage = resolveRunPaths(runId, storage).storage;
	const client = await connectRunEvents(runId, resolvedStorage, { onMessage: () => {} }).catch(() => undefined);
	if (client !== undefined) {
		try {
			client.send({ kind: "terminal_presented", runId, host, sessionId });
		} finally {
			client.close();
		}
	}
	return patchRunStatus(runId, { confirmTerminalPresented: { host, sessionId, at: Date.now() } }, storage);
}
