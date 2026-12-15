import { StaleUserInteractionError } from "../execution/user_interaction.js";
import { assertRunId, currentRunStorage, resolveRunPaths } from "../runtime/generic/run_paths.js";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { readFileSync, realpathSync } from "node:fs";
import { resolve } from "node:path";
import { parseChartModuleSync } from "../core/inspect.js";
import type { BranchId, ResolvedGateLog, UserInteractionOpenedLog } from "../core/durable_events.js";
import type { ActionUID, ChartEvent, SchemaAst } from "../core/types.js";
import { listRunIds, loadRunMeta, type RunMeta } from "../runtime/generic/run_dir.js";
import { openRunLogStore } from "../runtime/generic/log_store_factory.js";
import { BranchHeadMovedError, collectBranches } from "../runtime/generic/log_store.js";
import { BranchExecution } from "../execution/branch_execution.js";
import { requestLiveRunnerUserResponse, RunnerControlUnavailableError } from "../runtime/generic/runner_control.js";
import { isRunLive, readRunStatus } from "../runtime/generic/run_status.js";
import { connectRunEvents } from "../runtime/generic/run_events.js";

const MAX_SCAN_CHART_CACHE_ENTRIES = 64;
type ParsedChartModule = Extract<ReturnType<typeof parseChartModuleSync>, { ok: true }>;
const scanChartCache = new Map<string, { sourceHash: string; parsed: ParsedChartModule }>();
// Run metadata becomes immutable after its initial durable write. Interaction
// coordinators scan the shared runs root frequently, so retain successful reads
// and coalesce concurrent scans instead of reconnecting to Postgres per run.
const scanRunMetaCache = new Map<string, Promise<RunMeta>>();

function loadRunMetaForOwnedScan(runId: string): Promise<RunMeta> {
	const key = JSON.stringify([currentRunStorage(), runId]);
	const cached = scanRunMetaCache.get(key);
	if (cached !== undefined) {
		return cached;
	}
	const pending = loadRunMeta(runId);
	scanRunMetaCache.set(key, pending);
	void pending.catch(() => {
		if (scanRunMetaCache.get(key) === pending) {
			scanRunMetaCache.delete(key);
		}
	});
	return pending;
}

export type UserInteractionCoordinate = Readonly<{ runId: string; branchId: BranchId; seqId: number }>;
export type UserInteractionRequest = Readonly<{
	version: 2;
	runId: string;
	branchId: BranchId;
	seqId: number;
	actionUid: ActionUID;
	prompt: string;
	options: readonly string[];
	events: readonly string[];
	reply?: SchemaAst;
	createdAt: string;
}>;
export type UserInteractionResponse = Readonly<{
	version: 2;
	runId: string;
	branchId: BranchId;
	seqId: number;
	event: ChartEvent;
	createdAt: string;
}>;
export type UserInteractionOwner = Readonly<{ runsRoot: string; host: string; sessionId: string; workDir: string }>;
/**
 * One open user gate owned by a host session. `presentation` is read from the
 * journal: "confirmed" when this host session's user_interaction/presented fact
 * is in the branch's history, otherwise "pending".
 */
export type OwnedUserInteraction = Readonly<{
	runId: string;
	request: UserInteractionRequest;
	presentation: "pending" | "confirmed";
}>;
export type PersistUserInteractionResponseOptions = Readonly<{
	runId: string;
	branchId: BranchId;
	seqId: number;
	event: ChartEvent;
	owner?: UserInteractionOwner;
}>;

/**
 * Tell the live runner that this host session showed the gate. The runner records
 * user_interaction/presented and stops re-sending. Returns false when no runner is
 * reachable (a stopped JSONL run); the next runner re-delivers the gate anyway.
 */
export async function confirmUserInteractionPresented(
	runId: string,
	branchId: BranchId,
	seqId: number,
	host: string,
	sessionId: string,
): Promise<boolean> {
	assertRunCoordinate(runId, branchId, seqId);
	const storage = currentRunStorage();
	if (storage === undefined) {
		throw new Error("Hyperchart run storage scope is required");
	}
	const client = await connectRunEvents(runId, storage, { onMessage: () => {} });
	if (client === undefined) {
		return false;
	}
	try {
		client.send({ kind: "presented", runId, branchId, gateSeqId: seqId, host, sessionId });
		// Give the socket a turn to flush before closing; PostgreSQL notify is already awaited internally.
		await new Promise((resolveFlush) => setImmediate(resolveFlush));
		return true;
	} finally {
		client.close();
	}
}

function parseChartForInteractionScan(chartPath: string, exportName?: string): ParsedChartModule {
	const absolutePath = resolve(chartPath);
	const cacheKey = `${absolutePath}\0${exportName ?? "default"}`;
	const sourceHash = createHash("sha256").update(readFileSync(absolutePath)).digest("hex");
	const cached = scanChartCache.get(cacheKey);
	if (cached?.sourceHash === sourceHash) {
		// Refresh insertion order so the bounded map behaves as an LRU cache.
		scanChartCache.delete(cacheKey);
		scanChartCache.set(cacheKey, cached);
		return cached.parsed;
	}
	const parsed = parseChartModuleSync(absolutePath, exportName === undefined ? {} : { exportName });
	if (!parsed.ok) {
		throw new Error(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
	}
	if (!scanChartCache.has(cacheKey) && scanChartCache.size >= MAX_SCAN_CHART_CACHE_ENTRIES) {
		const oldest = scanChartCache.keys().next().value;
		if (oldest !== undefined) {
			scanChartCache.delete(oldest);
		}
	}
	scanChartCache.set(cacheKey, { sourceHash, parsed });
	return parsed;
}

export async function scanOpenUserInteractions(runId: string, branchId?: BranchId): Promise<UserInteractionRequest[]> {
	return (await scanOpenUserInteractionsWithMeta(runId, await loadRunMeta(runId), branchId)).map(
		(entry) => entry.request,
	);
}

type ScannedUserInteraction = Readonly<{
	request: UserInteractionRequest;
	presented: readonly Readonly<{ host: string; sessionId: string }>[];
}>;

async function scanOpenUserInteractionsWithMeta(
	runId: string,
	meta: RunMeta,
	branchId?: BranchId,
): Promise<ScannedUserInteraction[]> {
	const parsed = parseChartForInteractionScan(meta.chartPath, meta.exportName);
	const store = await openRunLogStore(runId, { access: "read", ...(branchId === undefined ? {} : { branchId }) });
	try {
		const branches = await collectBranches(store);
		const branchIds = branchId === undefined ? branches.map((branch) => branch.branchId) : [branchId];
		const result: ScannedUserInteraction[] = [];
		for (const selected of branchIds) {
			if (!branches.some((branch) => branch.branchId === selected)) {
				continue;
			}
			const semantic = await BranchExecution.restore({
				ast: parsed.ast,
				branchId: selected,
				store: store.forBranch(selected),
				saveCheckpoint: "never",
			});
			for (const gate of semantic.openUserInteractionEntries()) {
				// Host presentation is exclusively for human user() requests.
				if (gate.opened.type === "user_interaction") {
					result.push({
						request: requestFromOpened(runId, selected, gate.opened),
						presented: gate.presented ?? [],
					});
				}
			}
		}
		return result.sort((left, right) => compareCoordinates(left.request, right.request));
	} finally {
		await store.close();
	}
}

export async function scanOwnedOpenUserInteractions(ownerInput: UserInteractionOwner): Promise<OwnedUserInteraction[]> {
	const owner = normalizeOwner(ownerInput);
	const result: OwnedUserInteraction[] = [];
	for (const runId of await listRunIds()) {
		try {
			const meta = await loadRunMetaForOwnedScan(runId);
			await assertUserInteractionOwner(owner, runId, meta);
			for (const { request, presented } of await scanOpenUserInteractionsWithMeta(runId, meta)) {
				const confirmed = presented.some((entry) => entry.host === owner.host && entry.sessionId === owner.sessionId);
				result.push({ runId, request, presentation: confirmed ? "confirmed" : "pending" });
			}
		} catch {
			/* isolate malformed/foreign runs */
		}
	}
	return result.sort((left, right) => compareCoordinates(left.request, right.request));
}
export async function acquireActiveUserInteraction(
	owner: UserInteractionOwner,
): Promise<OwnedUserInteraction | undefined> {
	return selectActiveUserInteraction(await scanOwnedOpenUserInteractions(owner));
}
export const readActiveUserInteraction = acquireActiveUserInteraction;

export async function validateAndPersistUserInteractionResponse(
	options: PersistUserInteractionResponseOptions,
): Promise<{ response: UserInteractionResponse; idempotent: boolean }> {
	assertRunCoordinate(options.runId, options.branchId, options.seqId);
	if (options.owner !== undefined) {
		await assertUserInteractionOwner(options.owner, options.runId);
	}
	const status = await readRunStatus(options.runId);
	if (isRunLive(status)) {
		if (status?.attemptId === undefined) {
			throw new Error(`Live run '${options.runId}' has no runner attempt identity`);
		}
		try {
			const committed = await requestLiveRunnerUserResponse(options.runId, {
				attemptId: status.attemptId,
				branchId: options.branchId,
				gateSeqId: options.seqId,
				event: options.event,
			});
			return {
				response: responseFromResolved(options.runId, options.branchId, committed.record),
				idempotent: committed.idempotent,
			};
		} catch (error) {
			// A runner may die after the liveness check. Only then may this API become the
			// temporary sole writer and retry the same idempotent journal operation offline.
			if (!(error instanceof RunnerControlUnavailableError) || isRunLive(await readRunStatus(options.runId))) {
				throw error;
			}
		}
	}
	return commitOfflineUserInteractionResponse(options);
}

async function commitOfflineUserInteractionResponse(
	options: PersistUserInteractionResponseOptions,
): Promise<{ response: UserInteractionResponse; idempotent: boolean }> {
	const meta = await loadRunMeta(options.runId);
	const parsed = parseChartModuleSync(
		meta.chartPath,
		meta.exportName === undefined ? {} : { exportName: meta.exportName },
	);
	if (!parsed.ok) {
		throw new Error(parsed.diagnostics.map((diagnostic) => diagnostic.message).join("\n"));
	}
	let store = await openRunLogStore(options.runId, { access: "writer", branchId: options.branchId });
	try {
		for (let attempt = 0; attempt < 3; attempt++) {
			const snapshot = await store.captureSnapshot(options.branchId);
			const existing = await store.findUserInteractionResponse({
				headSeqId: snapshot.headSeqId,
				gateSeqId: options.seqId,
			});
			if (existing !== undefined) {
				if (!isDeepStrictEqual(existing.event, options.event)) {
					throw new Error(`Conflicting response for user interaction ${options.seqId}`);
				}
				return { response: responseFromResolved(options.runId, options.branchId, existing), idempotent: true };
			}
			const gate = await store.getRecord(options.seqId);
			if (
				(gate?.type !== "user_interaction" && gate?.type !== "gate") ||
				gate.kind !== "opened" ||
				!(await store.containsInHistory({ headSeqId: snapshot.headSeqId, seqId: options.seqId }))
			) {
				throw new StaleUserInteractionError(options.branchId, options.seqId);
			}
			const semantic = await BranchExecution.restore({
				ast: parsed.ast,
				branchId: options.branchId,
				store,
				saveCheckpoint: "never",
				snapshot,
			});
			const drafts = await semantic.prepareUserInteraction(gate, options.event, parsed.schemaRegistry);
			try {
				const records = await store.appendDraftsAtHead(
					{ expectedHeadSeqId: snapshot.headSeqId, drafts },
					semantic.prepareStampedCommit,
				);
				const record = records[0] as ResolvedGateLog;
				return { response: responseFromResolved(options.runId, options.branchId, record), idempotent: false };
			} catch (error) {
				const retryable =
					error instanceof BranchHeadMovedError ||
					(error instanceof Error && error.message.includes("Stale Hyperchart journal writer"));
				if (!retryable || attempt === 2) {
					throw error;
				}
				if (error.message.includes("Stale Hyperchart journal writer")) {
					await store.close();
					store = await openRunLogStore(options.runId, { access: "writer", branchId: options.branchId });
				}
			}
		}
		throw new Error("Unreachable offline user response retry state");
	} finally {
		await store.close();
	}
}

export async function readUserInteractionResponse(
	runId: string,
	branchId: BranchId,
	seqId: number,
): Promise<UserInteractionResponse | undefined> {
	const store = await openRunLogStore(runId, { access: "read", branchId });
	try {
		const snapshot = await store.captureSnapshot(branchId);
		const record = await store.findUserInteractionResponse({ headSeqId: snapshot.headSeqId, gateSeqId: seqId });
		return record === undefined ? undefined : responseFromResolved(runId, branchId, record);
	} finally {
		await store.close();
	}
}

function requestFromOpened(
	runId: string,
	branchId: BranchId,
	opened: UserInteractionOpenedLog,
): UserInteractionRequest {
	return {
		version: 2,
		runId,
		branchId,
		seqId: opened.seqId,
		actionUid: opened.actionUid,
		prompt: opened.prompt,
		options: opened.options,
		events: opened.events,
		...(opened.reply === undefined ? {} : { reply: opened.reply }),
		createdAt: new Date(opened.timestamp).toISOString(),
	};
}
function responseFromResolved(runId: string, branchId: BranchId, resolved: ResolvedGateLog): UserInteractionResponse {
	return {
		version: 2,
		runId,
		branchId,
		seqId: resolved.gateSeqId,
		event: resolved.event,
		createdAt: new Date(resolved.timestamp).toISOString(),
	};
}
/** The one gate a session presents: a gate it already showed stays pinned; otherwise the lowest coordinate. */
function selectActiveUserInteraction(candidates: OwnedUserInteraction[]): OwnedUserInteraction | undefined {
	return candidates.find((candidate) => candidate.presentation === "confirmed") ?? candidates[0];
}
function compareCoordinates(left: UserInteractionCoordinate, right: UserInteractionCoordinate): number {
	return (
		left.runId.localeCompare(right.runId) || left.branchId.localeCompare(right.branchId) || left.seqId - right.seqId
	);
}
async function assertUserInteractionOwner(
	ownerInput: UserInteractionOwner,
	runId: string,
	knownMeta?: RunMeta,
): Promise<void> {
	const owner = normalizeOwner(ownerInput);
	if (canonicalPath(resolveRunPaths(runId).storage.rootDir) !== canonicalPath(owner.runsRoot)) {
		throw new Error(`Run '${runId}' is outside the configured runs root`);
	}
	const meta = knownMeta ?? (await loadRunMeta(runId));
	if (meta.originSessionId !== owner.sessionId) {
		throw new Error(`Run '${runId}' is not owned by this session`);
	}
	if (canonicalPath(meta.workDir) !== owner.workDir) {
		throw new Error(`Run '${runId}' belongs to another working directory`);
	}
}
function normalizeOwner(owner: UserInteractionOwner) {
	return {
		runsRoot: canonicalPath(owner.runsRoot),
		host: owner.host,
		sessionId: owner.sessionId,
		workDir: canonicalPath(owner.workDir),
	};
}
function canonicalPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}
function assertRunCoordinate(runId: string, branchId: BranchId, seqId: number): void {
	assertBranchId(branchId);
	assertSeqId(seqId);
	assertRunId(runId);
}
function assertBranchId(value: string): void {
	if (value.length === 0 || value.length > 128 || /[\0/\\]/.test(value)) {
		throw new Error("branchId is invalid");
	}
}
function assertSeqId(value: number): void {
	if (!Number.isSafeInteger(value) || value <= 0) {
		throw new Error("seqId must be a positive safe integer");
	}
}
