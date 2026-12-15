import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { actionUidKey } from "../../core/action_uid.js";
import type { ActionUID } from "../../core/types.js";
import type { BranchId } from "../../core/durable_events.js";

export { actionUidKey };

export type HyperchartSessionStatus = "starting" | "running" | "completed" | "failed" | "cancelled";

export type HyperchartSessionProgress = {
	actionKey: string;
	actionUid: ActionUID;
	/** Durable producer coordinate; sibling visits never share this identity. */
	branchId: BranchId;
	invokeSeqId: number;
	/** Durable state visit this session belongs to. */
	visit: number;
	actionName: string;
	status: HyperchartSessionStatus;
	startedAt: number;
	lastActivityAt: number;
	completedAt?: number;
	/** File-backed Pi backend only. */
	sessionFile?: string;
	/** Opaque provider-backed Pi session identity; never interpreted by Hyperchart. */
	sessionId?: string;
	/** Provider restart attempt for this durable invocation. */
	sessionAttempt?: number;
	role?: string;
	model?: string;
	thinking?: string;
	toolset?: string;
	tools?: string[];
	turnCount: number;
	toolCount: number;
	tokenCount?: number;
	currentTool?: string;
	currentToolArgs?: string;
	currentToolStartedAt?: number;
	currentText?: string;
	currentReasoning?: string;
	lastMessage?: string;
	error?: string;
};

export type HyperchartSessionProgressFile = {
	version: 1;
	updatedAt: number;
	sessions: Record<string, HyperchartSessionProgress>;
};

export function sessionProgressPath(sessionsDir: string): string {
	return join(sessionsDir, "progress.json");
}

export function readSessionProgress(sessionsDir: string): HyperchartSessionProgressFile {
	return readSessionProgressFile(sessionProgressPath(sessionsDir));
}

export function readSessionProgressFile(file: string): HyperchartSessionProgressFile {
	if (!existsSync(file)) {
		return emptyProgress();
	}
	try {
		const parsed = JSON.parse(readFileSync(file, "utf8")) as Partial<HyperchartSessionProgressFile>;
		return {
			version: 1,
			updatedAt: typeof parsed.updatedAt === "number" ? parsed.updatedAt : 0,
			sessions: isRecord(parsed.sessions) ? normalizeSessions(parsed.sessions) : {},
		};
	} catch {
		return emptyProgress();
	}
}

export function writeSessionProgressFile(file: string, progress: HyperchartSessionProgressFile): void {
	mkdirSync(dirname(file), { recursive: true });
	const temp = join(dirname(file), `.progress.${process.pid}.${Date.now()}.${Math.random().toString(16).slice(2)}.tmp`);
	writeFileSync(temp, `${JSON.stringify(progress, null, 2)}\n`, "utf8");
	renameSync(temp, file);
}

export type SessionProgressPatch = {
	[K in keyof Omit<HyperchartSessionProgress, "actionKey" | "actionUid">]?:
		| Omit<HyperchartSessionProgress, "actionKey" | "actionUid">[K]
		| undefined;
};

export type SessionProgressSink = Readonly<{
	readSessionProgress(): Promise<HyperchartSessionProgressFile>;
	patchSessionProgress(
		actionUid: ActionUID,
		effectId: string,
		patch: SessionProgressPatch,
		branchId?: BranchId,
	): Promise<HyperchartSessionProgress>;
}>;

export function sessionProgressKey(actionUid: ActionUID, effectId: string, branchId: BranchId = "main"): string {
	const actionKey = actionUidKey(actionUid);
	const invokeSeqId = seqIdFromEffectId(actionKey, effectId);
	if (invokeSeqId === undefined) {
		throw new Error(`Invalid durable agent effect id: ${effectId}`);
	}
	return `${branchId}:${actionKey}:invoke:${invokeSeqId}`;
}

export function applySessionProgressPatch(
	actionUid: ActionUID,
	effectId: string,
	branchId: BranchId,
	previous: HyperchartSessionProgress | undefined,
	patch: SessionProgressPatch,
	now = Date.now(),
): { key: string; next: HyperchartSessionProgress } {
	const actionKey = actionUidKey(actionUid);
	const visit = visitFromEffectId(actionKey, effectId);
	const invokeSeqId = seqIdFromEffectId(actionKey, effectId);
	if (visit === undefined || invokeSeqId === undefined) {
		throw new Error(`Invalid durable agent effect id: ${effectId}`);
	}
	const key = sessionProgressKey(actionUid, effectId, branchId);
	const completedAt = valueFor("completedAt", patch, previous);
	const sessionFile = valueFor("sessionFile", patch, previous);
	const sessionId = valueFor("sessionId", patch, previous);
	const sessionAttempt = valueFor("sessionAttempt", patch, previous);
	const role = valueFor("role", patch, previous);
	const model = valueFor("model", patch, previous);
	const thinking = valueFor("thinking", patch, previous);
	const toolset = valueFor("toolset", patch, previous);
	const tools = valueFor("tools", patch, previous);
	const tokenCount = valueFor("tokenCount", patch, previous);
	const currentTool = valueFor("currentTool", patch, previous);
	const currentToolArgs = valueFor("currentToolArgs", patch, previous);
	const currentToolStartedAt = valueFor("currentToolStartedAt", patch, previous);
	const currentText = valueFor("currentText", patch, previous);
	const currentReasoning = valueFor("currentReasoning", patch, previous);
	const lastMessage = valueFor("lastMessage", patch, previous);
	const error = valueFor("error", patch, previous);
	const next: HyperchartSessionProgress = {
		actionKey,
		actionUid,
		branchId,
		invokeSeqId,
		visit,
		actionName: valueFor("actionName", patch, previous) ?? actionUid.action,
		status: valueFor("status", patch, previous) ?? "starting",
		startedAt: valueFor("startedAt", patch, previous) ?? now,
		turnCount: valueFor("turnCount", patch, previous) ?? 0,
		toolCount: valueFor("toolCount", patch, previous) ?? 0,
		lastActivityAt: patch.lastActivityAt ?? now,
		...(tokenCount === undefined ? {} : { tokenCount }),
		...(completedAt === undefined ? {} : { completedAt }),
		...(sessionFile === undefined ? {} : { sessionFile }),
		...(sessionId === undefined ? {} : { sessionId }),
		...(sessionAttempt === undefined ? {} : { sessionAttempt }),
		...(role === undefined ? {} : { role }),
		...(model === undefined ? {} : { model }),
		...(thinking === undefined ? {} : { thinking }),
		...(toolset === undefined ? {} : { toolset }),
		...(tools === undefined ? {} : { tools }),
		...(currentTool === undefined ? {} : { currentTool }),
		...(currentToolArgs === undefined ? {} : { currentToolArgs }),
		...(currentToolStartedAt === undefined ? {} : { currentToolStartedAt }),
		...(currentText === undefined ? {} : { currentText }),
		...(currentReasoning === undefined ? {} : { currentReasoning }),
		...(lastMessage === undefined ? {} : { lastMessage }),
		...(error === undefined ? {} : { error }),
	};
	return { key, next };
}

export function updateSessionProgress(
	sessionsDir: string,
	actionUid: ActionUID,
	patch: SessionProgressPatch,
	effectId: string,
	branchId: BranchId = "main",
): void {
	const path = sessionProgressPath(sessionsDir);
	const file = readSessionProgressFile(path);
	const key = sessionProgressKey(actionUid, effectId, branchId);
	const { next } = applySessionProgressPatch(actionUid, effectId, branchId, file.sessions[key], patch);
	file.sessions[key] = next;
	file.updatedAt = next.lastActivityAt;
	writeSessionProgressFile(path, file);
}

export function emptySessionProgress(): HyperchartSessionProgressFile {
	return { version: 1, updatedAt: 0, sessions: {} };
}

function emptyProgress(): HyperchartSessionProgressFile {
	return emptySessionProgress();
}

export function normalizeSessionProgressEntry(entry: unknown): HyperchartSessionProgress | undefined {
	if (!isRecord(entry) || !isActionUid(entry.actionUid)) {
		return undefined;
	}
	const status = parseStatus(entry.status);
	const invokeSeqId = positiveInteger(entry.invokeSeqId);
	const visit = positiveInteger(entry.visit);
	if (status === undefined || invokeSeqId === undefined || visit === undefined) {
		return undefined;
	}
	return {
		actionKey: typeof entry.actionKey === "string" ? entry.actionKey : actionUidKey(entry.actionUid),
		actionUid: entry.actionUid,
		branchId: typeof entry.branchId === "string" ? entry.branchId : "main",
		invokeSeqId,
		visit,
		actionName: typeof entry.actionName === "string" ? entry.actionName : entry.actionUid.action,
		status,
		startedAt: typeof entry.startedAt === "number" ? entry.startedAt : 0,
		lastActivityAt: typeof entry.lastActivityAt === "number" ? entry.lastActivityAt : 0,
		...(typeof entry.completedAt === "number" ? { completedAt: entry.completedAt } : {}),
		...(typeof entry.sessionFile === "string" ? { sessionFile: entry.sessionFile } : {}),
		...(typeof entry.sessionId === "string" ? { sessionId: entry.sessionId } : {}),
		...(typeof entry.sessionAttempt === "number" ? { sessionAttempt: entry.sessionAttempt } : {}),
		...(typeof entry.role === "string" ? { role: entry.role } : {}),
		...(typeof entry.model === "string" ? { model: entry.model } : {}),
		...(typeof entry.thinking === "string" ? { thinking: entry.thinking } : {}),
		...(typeof entry.toolset === "string" ? { toolset: entry.toolset } : {}),
		...(isStringArray(entry.tools) ? { tools: entry.tools } : {}),
		turnCount: typeof entry.turnCount === "number" ? entry.turnCount : 0,
		toolCount: typeof entry.toolCount === "number" ? entry.toolCount : 0,
		...(typeof entry.tokenCount === "number" ? { tokenCount: entry.tokenCount } : {}),
		...(typeof entry.currentTool === "string" ? { currentTool: entry.currentTool } : {}),
		...(typeof entry.currentToolArgs === "string" ? { currentToolArgs: entry.currentToolArgs } : {}),
		...(typeof entry.currentToolStartedAt === "number" ? { currentToolStartedAt: entry.currentToolStartedAt } : {}),
		...(typeof entry.currentText === "string" ? { currentText: entry.currentText } : {}),
		...(typeof entry.currentReasoning === "string" ? { currentReasoning: entry.currentReasoning } : {}),
		...(typeof entry.lastMessage === "string" ? { lastMessage: entry.lastMessage } : {}),
		...(typeof entry.error === "string" ? { error: entry.error } : {}),
	};
}

function normalizeSessions(value: Record<string, unknown>): Record<string, HyperchartSessionProgress> {
	const out: Record<string, HyperchartSessionProgress> = {};
	for (const [key, entry] of Object.entries(value)) {
		const normalized = normalizeSessionProgressEntry(entry);
		if (normalized !== undefined) {
			out[key] = normalized;
		}
	}
	return out;
}

function visitFromEffectId(actionKey: string, effectId: string): number | undefined {
	if (!effectId.startsWith(`${actionKey}:`)) {
		return undefined;
	}
	const visit = Number(effectId.slice(actionKey.length + 1).split(":", 1)[0]);
	return Number.isInteger(visit) && visit > 0 ? visit : undefined;
}

function seqIdFromEffectId(actionKey: string, effectId: string): number | undefined {
	if (!effectId.startsWith(`${actionKey}:`)) {
		return undefined;
	}
	const seqId = Number(effectId.split(":").at(-1));
	return Number.isSafeInteger(seqId) && seqId > 0 ? seqId : undefined;
}

function positiveInteger(value: unknown): number | undefined {
	return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function isStringArray(value: unknown): value is string[] {
	return Array.isArray(value) && value.every((entry) => typeof entry === "string");
}

function parseStatus(value: unknown): HyperchartSessionStatus | undefined {
	return value === "starting" ||
		value === "running" ||
		value === "completed" ||
		value === "failed" ||
		value === "cancelled"
		? value
		: undefined;
}

function isActionUid(value: unknown): value is ActionUID {
	return (
		isRecord(value) &&
		typeof value.chart === "string" &&
		typeof value.state === "string" &&
		typeof value.action === "string"
	);
}

function valueFor<K extends keyof Omit<HyperchartSessionProgress, "actionKey" | "actionUid">>(
	key: K,
	patch: SessionProgressPatch,
	previous: HyperchartSessionProgress | undefined,
): HyperchartSessionProgress[K] | undefined {
	return Object.hasOwn(patch, key) ? (patch[key] as HyperchartSessionProgress[K] | undefined) : previous?.[key];
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export type StreamingProgressWriter = {
	appendText(delta: string): void;
	appendReasoning(delta: string): void;
	/** Clears buffers and any pending write without publishing. */
	reset(): void;
	dispose(): void;
};

/**
 * Buffers streaming text/thinking deltas and writes them to session progress at
 * most every 250ms, so live views stay fresh without a write per token.
 */
export function createThrottledProgressWriter(
	target: string | SessionProgressSink,
	actionUid: ActionUID,
	actionName: string,
	effectId: string,
	branchId: BranchId = "main",
): StreamingProgressWriter {
	let currentText = "";
	let currentReasoning = "";
	let lastWrite = 0;
	let timer: NodeJS.Timeout | undefined;
	const clearTimer = () => {
		if (timer !== undefined) {
			clearTimeout(timer);
		}
		timer = undefined;
	};
	const publish = () => {
		clearTimer();
		lastWrite = Date.now();
		const patch: SessionProgressPatch = {
			actionName,
			status: "running",
			currentText: currentText.length === 0 ? undefined : currentText.slice(-32_000),
			currentReasoning: currentReasoning.length === 0 ? undefined : currentReasoning.slice(-32_000),
		};
		if (typeof target === "string") {
			updateSessionProgress(target, actionUid, patch, effectId, branchId);
		} else {
			void target.patchSessionProgress(actionUid, effectId, patch, branchId).catch(() => {});
		}
	};
	const schedule = () => {
		const wait = 250 - (Date.now() - lastWrite);
		if (wait <= 0) {
			publish();
			return;
		}
		if (timer === undefined) {
			timer = setTimeout(publish, wait);
			timer.unref();
		}
	};
	return {
		appendText(delta) {
			currentText += delta;
			schedule();
		},
		appendReasoning(delta) {
			currentReasoning += delta;
			schedule();
		},
		reset() {
			currentText = "";
			currentReasoning = "";
			clearTimer();
		},
		dispose: clearTimer,
	};
}
