import { existsSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { BranchId } from "../../core/durable_events.js";

/**
 * Operational runner status. It is not durable history: the journal never
 * depends on it and replay never reads it. Hosts and runners share it to learn
 * which attempt owns a run, whether that attempt is alive, and how it ended.
 * Each storage backend persists it beside its own run identity (status.json for
 * JSONL, hyperchart_run_status for PostgreSQL); the model and merge rules here
 * are backend-independent.
 */
export type HyperchartRunState = "starting" | "running" | "complete" | "failed" | "stopping" | "stopped";

export type TerminalNotificationPayload = Readonly<{
	runId: string;
	branchId: BranchId;
	chartId: string;
	outcome: "complete" | "failed";
	prompt: string;
	artifacts: readonly string[];
	/** Present for failed outcomes so hosts and recovery preserve the real runner error. */
	error?: string;
}>;

export type TerminalPresentedReceipt = Readonly<{
	host: string;
	sessionId: string;
	at: number;
}>;

export type RunAgentDefaults = Readonly<{
	defaultModel?: string;
	modelRoles?: Record<string, string>;
	toolsets?: Record<string, string[]>;
}>;

export type HyperchartRunStatus = {
	version: 2;
	runId: string;
	chartId: string;
	state: HyperchartRunState;
	/** Current live runner reservations; operational ownership, never durable selection. Terminal states use []. */
	branchIds: BranchId[];
	/** Opaque identity of the runner launch that owns this process status. */
	attemptId?: string;
	pid?: number;
	startedAt: number;
	updatedAt: number;
	heartbeatAt?: number;
	exitCode?: number;
	error?: string;
	replayWarnings?: string[];
	/** Effective model/role/toolset mappings captured when this run attempt started. */
	agentDefaults?: RunAgentDefaults;
	/** Rendered terminal notification payload, written atomically with a terminal state. */
	terminalNotification?: TerminalNotificationPayload;
	/** Host sessions that confirmed presenting the current terminal notification (idempotent by host+sessionId). */
	terminalPresented?: readonly TerminalPresentedReceipt[];
};

export type RunStatusPatch = {
	[K in keyof Omit<HyperchartRunStatus, "version" | "runId" | "startedAt" | "terminalPresented">]?:
		| Omit<HyperchartRunStatus, "version" | "runId" | "startedAt" | "terminalPresented">[K]
		| undefined;
} & {
	/**
	 * Append a host+sessionId presentation receipt if not already present on a
	 * terminal status. When attemptId is supplied and differs from the current
	 * status's attemptId, the stale confirmation is ignored.
	 */
	confirmTerminalPresented?: TerminalPresentedReceipt & { attemptId?: string };
};

export function defaultFailedTerminalNotificationPayload(input: {
	runId: string;
	branchId: BranchId;
	chartId: string;
	error: string;
}): TerminalNotificationPayload {
	return {
		runId: input.runId,
		branchId: input.branchId,
		chartId: input.chartId,
		outcome: "failed",
		prompt: `Hyperchart run ${input.runId} (${input.chartId}) failed: ${input.error}. Inspect run ${input.runId}.`,
		artifacts: [],
		error: input.error,
	};
}

export function hasTerminalPresented(
	status: Pick<HyperchartRunStatus, "terminalPresented"> | undefined,
	host: string,
	sessionId: string,
): boolean {
	return status?.terminalPresented?.some((entry) => entry.host === host && entry.sessionId === sessionId) ?? false;
}

/** Merge one patch over the previous status. A key present in the patch wins even when undefined. */
export function applyRunStatusPatch(
	runId: string,
	previous: HyperchartRunStatus | undefined,
	patch: RunStatusPatch,
	now = Date.now(),
): HyperchartRunStatus {
	const pid = valueFor("pid", patch, previous);
	const heartbeatAt = valueFor("heartbeatAt", patch, previous);
	const exitCode = valueFor("exitCode", patch, previous);
	const error = valueFor("error", patch, previous);
	const replayWarnings = valueFor("replayWarnings", patch, previous);
	const agentDefaults = valueFor("agentDefaults", patch, previous);
	const attemptId = valueFor("attemptId", patch, previous);
	const nextState = valueFor("state", patch, previous) ?? "starting";
	const isTerminalOutcome = nextState === "complete" || nextState === "failed";
	const terminalNotification = isTerminalOutcome ? valueFor("terminalNotification", patch, previous) : undefined;
	let terminalPresented: readonly TerminalPresentedReceipt[] | undefined =
		isTerminalOutcome && !Object.hasOwn(patch, "terminalNotification") ? previous?.terminalPresented : undefined;
	if (isTerminalOutcome && patch.confirmTerminalPresented !== undefined) {
		const receipt = patch.confirmTerminalPresented;
		const attemptMatches =
			receipt.attemptId === undefined || attemptId === undefined || receipt.attemptId === attemptId;
		if (
			attemptMatches &&
			!hasTerminalPresented(
				terminalPresented === undefined ? undefined : { terminalPresented },
				receipt.host,
				receipt.sessionId,
			)
		) {
			terminalPresented = [
				...(terminalPresented ?? []),
				{ host: receipt.host, sessionId: receipt.sessionId, at: receipt.at },
			];
		}
	}
	const branchIds = valueFor("branchIds", patch, previous) ?? ["main"];
	assertBranchIds(branchIds);
	return {
		version: 2,
		runId,
		chartId: valueFor("chartId", patch, previous) ?? "unknown",
		state: nextState,
		branchIds: [...branchIds],
		...(attemptId === undefined ? {} : { attemptId }),
		startedAt: previous?.startedAt ?? now,
		updatedAt: now,
		...(pid === undefined ? {} : { pid }),
		...(heartbeatAt === undefined ? {} : { heartbeatAt }),
		...(exitCode === undefined ? {} : { exitCode }),
		...(error === undefined ? {} : { error }),
		...(replayWarnings === undefined ? {} : { replayWarnings }),
		...(agentDefaults === undefined ? {} : { agentDefaults }),
		...(terminalNotification === undefined ? {} : { terminalNotification }),
		...(terminalPresented === undefined ? {} : { terminalPresented: [...terminalPresented] }),
	};
}

export function isTerminalRunState(state: HyperchartRunState): boolean {
	return state === "complete" || state === "failed" || state === "stopped";
}

export function isRunLive(status: HyperchartRunStatus | undefined, now = Date.now()): boolean {
	if (status === undefined || isTerminalRunState(status.state) || status.state === "stopping") {
		return false;
	}
	if (status.pid !== undefined && isPidAlive(status.pid)) {
		return true;
	}
	return status.heartbeatAt !== undefined && now - status.heartbeatAt < 15_000;
}

export function isPidAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

/** Validate an untrusted persisted value. Legacy v1 singleton status is upgraded on read. */
export function normalizeRunStatus(value: unknown, expectedRunId: string): HyperchartRunStatus | undefined {
	if (!isRecord(value) || value.runId !== expectedRunId || typeof value.chartId !== "string") {
		return undefined;
	}
	const state = normalizeState(value.state);
	if (state === undefined) {
		return undefined;
	}
	// v1 is read-only compatibility for terminal delivery and existing run discovery;
	// every subsequent write upgrades it to v2.
	const branchIds =
		value.version === 1 && typeof value.branchId === "string"
			? [value.branchId]
			: value.version === 2 &&
					Array.isArray(value.branchIds) &&
					value.branchIds.every((entry) => typeof entry === "string")
				? value.branchIds
				: undefined;
	if (branchIds === undefined) {
		return undefined;
	}
	try {
		assertBranchIds(branchIds);
	} catch {
		return undefined;
	}
	const terminalNotification = normalizeTerminalNotificationPayload(value.terminalNotification);
	const agentDefaults = normalizeAgentDefaults(value.agentDefaults);
	return {
		version: 2,
		runId: value.runId,
		chartId: value.chartId,
		state,
		branchIds: [...branchIds],
		...(typeof value.attemptId === "string" ? { attemptId: value.attemptId } : {}),
		startedAt: typeof value.startedAt === "number" ? value.startedAt : 0,
		updatedAt: typeof value.updatedAt === "number" ? value.updatedAt : 0,
		...(typeof value.pid === "number" ? { pid: value.pid } : {}),
		...(typeof value.heartbeatAt === "number" ? { heartbeatAt: value.heartbeatAt } : {}),
		...(typeof value.exitCode === "number" ? { exitCode: value.exitCode } : {}),
		...(typeof value.error === "string" ? { error: value.error } : {}),
		...(Array.isArray(value.replayWarnings) && value.replayWarnings.every((entry) => typeof entry === "string")
			? { replayWarnings: value.replayWarnings }
			: {}),
		...(agentDefaults === undefined ? {} : { agentDefaults }),
		...(terminalNotification === undefined ? {} : { terminalNotification }),
		...(Array.isArray(value.terminalPresented) && value.terminalPresented.every(isTerminalPresentedReceipt)
			? { terminalPresented: value.terminalPresented }
			: {}),
	};
}

export function normalizeTerminalNotificationPayload(value: unknown): TerminalNotificationPayload | undefined {
	if (
		!isRecord(value) ||
		typeof value.runId !== "string" ||
		typeof value.branchId !== "string" ||
		typeof value.chartId !== "string" ||
		(value.outcome !== "complete" && value.outcome !== "failed") ||
		typeof value.prompt !== "string" ||
		!Array.isArray(value.artifacts) ||
		!value.artifacts.every((entry) => typeof entry === "string") ||
		(value.error !== undefined && typeof value.error !== "string")
	) {
		return undefined;
	}
	return {
		runId: value.runId,
		branchId: value.branchId,
		chartId: value.chartId,
		outcome: value.outcome,
		prompt: value.prompt,
		artifacts: [...value.artifacts],
		...(value.error === undefined ? {} : { error: value.error }),
	};
}

function isTerminalPresentedReceipt(value: unknown): value is TerminalPresentedReceipt {
	return (
		isRecord(value) &&
		typeof value.host === "string" &&
		typeof value.sessionId === "string" &&
		typeof value.at === "number"
	);
}

function normalizeAgentDefaults(value: unknown): RunAgentDefaults | undefined {
	if (!isRecord(value)) {
		return undefined;
	}
	const defaultModel = typeof value.defaultModel === "string" ? value.defaultModel : undefined;
	let modelRoles: Record<string, string> | undefined;
	if (isRecord(value.modelRoles)) {
		const entries: Record<string, string> = {};
		for (const [key, entry] of Object.entries(value.modelRoles)) {
			if (typeof entry === "string") {
				entries[key] = entry;
			}
		}
		if (Object.keys(entries).length > 0) {
			modelRoles = entries;
		}
	}
	let toolsets: Record<string, string[]> | undefined;
	if (isRecord(value.toolsets)) {
		const entries: Record<string, string[]> = {};
		for (const [key, entry] of Object.entries(value.toolsets)) {
			if (Array.isArray(entry) && entry.every((item) => typeof item === "string")) {
				entries[key] = [...entry];
			}
		}
		if (Object.keys(entries).length > 0) {
			toolsets = entries;
		}
	}
	if (defaultModel === undefined && modelRoles === undefined && toolsets === undefined) {
		return undefined;
	}
	return {
		...(defaultModel === undefined ? {} : { defaultModel }),
		...(modelRoles === undefined ? {} : { modelRoles }),
		...(toolsets === undefined ? {} : { toolsets }),
	};
}

/** JSONL backend file name beside log.jsonl. */
export const RUN_STATUS_FILE = "status.json";

export function runStatusFilePath(runDir: string): string {
	return join(runDir, RUN_STATUS_FILE);
}

export function readRunStatusFile(path: string, runId: string): HyperchartRunStatus | undefined {
	if (!existsSync(path)) {
		return undefined;
	}
	try {
		return normalizeRunStatus(JSON.parse(readFileSync(path, "utf8")) as unknown, runId);
	} catch {
		return undefined;
	}
}

export function writeRunStatusFile(path: string, status: HyperchartRunStatus): void {
	const temp = join(dirname(path), `.status.${process.pid}.${Date.now()}.tmp`);
	writeFileSync(temp, `${JSON.stringify(status, null, 2)}\n`, "utf8");
	renameSync(temp, path);
}

function valueFor<K extends keyof Omit<HyperchartRunStatus, "version" | "runId" | "startedAt" | "terminalPresented">>(
	key: K,
	patch: RunStatusPatch,
	previous: HyperchartRunStatus | undefined,
): HyperchartRunStatus[K] | undefined {
	return Object.hasOwn(patch, key) ? (patch[key] as HyperchartRunStatus[K] | undefined) : previous?.[key];
}

function assertBranchIds(value: readonly string[]): void {
	const seen = new Set<string>();
	for (const branchId of value) {
		if (branchId.trim().length === 0 || branchId.length > 128 || /[\0/\\]/.test(branchId)) {
			throw new Error("Invalid Hyperchart runner branchId");
		}
		if (seen.has(branchId)) {
			throw new Error(`Duplicate Hyperchart runner branchId '${branchId}'`);
		}
		seen.add(branchId);
	}
}

function normalizeState(value: unknown): HyperchartRunState | undefined {
	return value === "starting" ||
		value === "running" ||
		value === "complete" ||
		value === "failed" ||
		value === "stopping" ||
		value === "stopped"
		? value
		: undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}
