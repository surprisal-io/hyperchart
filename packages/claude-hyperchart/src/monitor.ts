import {
	confirmTerminalNotificationPresented,
	connectRunEvents,
	currentRunStorage,
	hasTerminalPresented,
	listRunIds,
	loadRunMeta,
	recoverStaleRunStatus,
	withRunStorage,
	type RunEventClient,
	type RunStorage,
	type TerminalNotificationPayload,
} from "@surprisal/hyperchart/runtime";
import { readRunStatus } from "@surprisal/hyperchart/sessions";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import {
	acquireActiveUserInteraction,
	confirmUserInteractionPresented,
	scanOwnedOpenUserInteractions,
	type OwnedUserInteraction,
	type UserInteractionOwner,
} from "@surprisal/hyperchart/runner";
import { serializeModelEnvelope, summarizeUserGate } from "@surprisal/hyperchart/host";

export type ClaudeMonitorOptions = {
	runsRoot: string;
	storage?: RunStorage;
	cwd: string;
	sessionId?: string;
	/** Resolves once the line has been handed to the transport; a receipt is written only after that. */
	writeLine?: (line: string) => void | Promise<void>;
};

/** Default transport: one physical stdout line, awaited until the stream accepts or errors. */
function writeStdoutLine(line: string): Promise<void> {
	return new Promise((resolve, reject) => {
		process.stdout.write(`${line}\n`, (error) => (error === undefined || error === null ? resolve() : reject(error)));
	});
}

/** Backwards-compatible name retained for callers that only scan terminal notifications. */
export type ClaudeTerminalMonitorOptions = ClaudeMonitorOptions;

export type OwnedClaudeTerminalRequest = {
	runId: string;
	payload: TerminalNotificationPayload;
	updatedAt: number;
	attemptId?: string;
};

export function claudeInteractionOwner(options: ClaudeMonitorOptions & { sessionId: string }): UserInteractionOwner {
	return { runsRoot: options.runsRoot, host: "claude", sessionId: options.sessionId, workDir: options.cwd };
}

export async function pendingOwnedClaudeTerminalRequests(
	options: ClaudeMonitorOptions,
): Promise<OwnedClaudeTerminalRequest[]> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			pendingOwnedClaudeTerminalRequests(options),
		);
	}
	if (options.sessionId === undefined) {
		return [];
	}
	const pending: OwnedClaudeTerminalRequest[] = [];
	for (const runId of await listRunIds()) {
		try {
			const meta = await loadRunMeta(runId);
			if (canonicalPath(meta.workDir) !== canonicalPath(options.cwd) || meta.originSessionId !== options.sessionId) {
				continue;
			}
			const status = await recoverStaleRunStatus(runId);
			if (
				status === undefined ||
				(status.state !== "complete" && status.state !== "failed") ||
				status.terminalNotification === undefined ||
				hasTerminalPresented(status, "claude", options.sessionId)
			) {
				continue;
			}
			pending.push({
				runId,
				payload: status.terminalNotification,
				updatedAt: status.updatedAt,
				...(status.attemptId === undefined ? {} : { attemptId: status.attemptId }),
			});
		} catch {
			// A concurrently-created or unrelated malformed run must not break monitor routing.
		}
	}
	return pending.sort((left, right) => left.updatedAt - right.updatedAt || left.runId.localeCompare(right.runId));
}

export async function activeOwnedClaudeUserInteraction(
	options: ClaudeMonitorOptions,
): Promise<OwnedUserInteraction | undefined> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			activeOwnedClaudeUserInteraction(options),
		);
	}
	if (options.sessionId === undefined) {
		return undefined;
	}
	return acquireActiveUserInteraction(claudeInteractionOwner({ ...options, sessionId: options.sessionId }));
}

export async function ownedClaudeUserInteractionSummary(options: ClaudeMonitorOptions): Promise<{
	active?: ReturnType<typeof claudeUserInteractionDetails> & { presentation: OwnedUserInteraction["presentation"] };
	queued: Array<
		ReturnType<typeof claudeUserInteractionDetails> & { presentation: OwnedUserInteraction["presentation"] }
	>;
}> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			ownedClaudeUserInteractionSummary(options),
		);
	}
	if (options.sessionId === undefined) {
		return { queued: [] };
	}
	const owner = claudeInteractionOwner({ ...options, sessionId: options.sessionId });
	const interactions = await scanOwnedOpenUserInteractions(owner);
	const active = await acquireActiveUserInteraction(owner);
	const activeKey = active === undefined ? undefined : interactionKey(active);
	return {
		...(active === undefined
			? {}
			: { active: { ...claudeUserInteractionDetails(active), presentation: active.presentation } }),
		queued: interactions
			.filter((entry) => interactionKey(entry) !== activeKey)
			.map((entry) => ({ ...claudeUserInteractionDetails(entry), presentation: entry.presentation })),
	};
}

export function claudeUserInteractionDetails(interaction: OwnedUserInteraction) {
	return summarizeUserGate(interaction.request);
}

export function claudeUserInteractionInstruction(interaction: OwnedUserInteraction): string {
	const details = claudeUserInteractionDetails(interaction);
	return [
		`Hyperchart is waiting for real user input at (${details.runId}, ${details.branchId}, ${details.seqId}).`,
		`Question preview: ${details.promptPreview.text}`,
		details.options.length === 0
			? "This is a free-text question: use AskUserQuestion with an appropriate free-text/Other path and preserve the user's actual answer."
			: `Map these authored options to AskUserQuestion choices (label => exact value): ${details.options.map((option) => `${JSON.stringify(option.label.text)} => ${JSON.stringify(option.value)}`).join(", ")}.`,
		`Allowed response events: ${details.allowedEvents.join(", ")}.`,
		details.outputRequired
			? `Structured output is required. Bounded shape hint: ${JSON.stringify(details.outputHint)}.`
			: undefined,
		"Finish the current safe action first and start no unrelated work.",
		"Then call native AskUserQuestion once for this delivery attempt. If the same gate already has an in-flight question, do not open a concurrent duplicate; after interrupted-session recovery, ask it again. Never infer, fabricate, or supply the answer yourself.",
		`Immediately after the human answers, call hyperchart_respond with runId=${JSON.stringify(details.runId)}, branchId=${JSON.stringify(details.branchId)}, seqId=${details.seqId}, one allowed event, and output when required by the bounded shape hint.`,
		"Do not continue the workflow until hyperchart_respond confirms the durable commit. Repeated delivery of this same (runId, branchId, seqId) is recovery, not a second question.",
	]
		.filter((line): line is string => line !== undefined)
		.join("\n");
}

export function claudeUserInteractionNotification(interaction: OwnedUserInteraction) {
	const details = claudeUserInteractionDetails(interaction);
	return {
		customType: "hyperchart-user-request",
		runId: details.runId,
		branchId: details.branchId,
		seqId: details.seqId,
		content: claudeUserInteractionInstruction(interaction),
		details,
	};
}

/** Emit each terminal notification as JSON so embedded newlines remain one physical stdout line, then confirm it. */
export async function emitPendingClaudeTerminalNotifications(options: ClaudeMonitorOptions): Promise<number> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			emitPendingClaudeTerminalNotifications(options),
		);
	}
	if (options.sessionId === undefined) {
		return 0;
	}
	const writeLine = options.writeLine ?? writeStdoutLine;
	let delivered = 0;
	for (const pending of await pendingOwnedClaudeTerminalRequests(options)) {
		const current = await readRunStatus(pending.runId);
		if (
			current === undefined ||
			(current.state !== "complete" && current.state !== "failed") ||
			current.terminalNotification === undefined ||
			hasTerminalPresented(current, "claude", options.sessionId)
		) {
			continue;
		}
		const payload = current.terminalNotification;
		// Confirm only after stdout accepts the line. A crash between write and confirmation
		// intentionally permits at-least-once redelivery.
		await writeLine(
			serializeMonitorEnvelope({
				customType: "hyperchart-terminal",
				runId: payload.runId,
				content: `Hyperchart run ${payload.runId} (${payload.chartId}) reached ${payload.outcome}. Open hyperchart_view for full results.`,
				details: {
					runId: payload.runId,
					chartId: payload.chartId,
					outcome: payload.outcome,
					...(current.attemptId === undefined ? {} : { attemptId: current.attemptId }),
				},
			}),
		);
		await confirmTerminalNotificationPresented(pending.runId, "claude", options.sessionId, {
			...(current.attemptId === undefined ? {} : { attemptId: current.attemptId }),
		});
		delivered++;
	}
	return delivered;
}

/** Emit at most the arbiter's one pinned user gate, never a queued branch request. */
export async function emitPendingClaudeUserInteraction(options: ClaudeMonitorOptions): Promise<number> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			emitPendingClaudeUserInteraction(options),
		);
	}
	if (options.sessionId === undefined) {
		return 0;
	}
	const active = await activeOwnedClaudeUserInteraction(options);
	if (active === undefined || active.presentation === "confirmed") {
		return 0;
	}
	// Defense in depth around the shared owner's canonical/session checks.
	const meta = await loadRunMeta(active.runId);
	if (meta.originSessionId !== options.sessionId || canonicalPath(meta.workDir) !== canonicalPath(options.cwd)) {
		return 0;
	}
	// Re-arbitrate right before writing so a concurrently-created lower coordinate wins.
	const current = await activeOwnedClaudeUserInteraction(options);
	if (current === undefined || interactionKey(current) !== interactionKey(active)) {
		return 0;
	}
	const writeLine = options.writeLine ?? writeStdoutLine;
	let notification: ClaudeMonitorEnvelope;
	try {
		notification = claudeUserInteractionNotification(current);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		notification = {
			customType: "hyperchart-boundary-error",
			content: `Hyperchart cannot safely deliver this user gate through the model boundary. ${reason}`,
			details: { error: "user-gate-summary-unavailable", seqId: current.request.seqId },
		};
	}
	await writeLine(serializeMonitorEnvelope(notification));
	// The runner records the confirmation; without a live runner the next one re-delivers.
	await confirmUserInteractionPresented(
		current.runId,
		current.request.branchId,
		current.request.seqId,
		"claude",
		options.sessionId,
	).catch(() => {});
	return 1;
}

/** Combined persistent-monitor scan for terminal notifications and the one active user gate. */
export async function emitPendingClaudeNotifications(options: ClaudeMonitorOptions): Promise<number> {
	if (!hasMonitorStorageScope(options)) {
		return withRunStorage(options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" }, () =>
			emitPendingClaudeNotifications(options),
		);
	}
	return (await emitPendingClaudeTerminalNotifications(options)) + (await emitPendingClaudeUserInteraction(options));
}

type ClaudeMonitorEnvelope = {
	customType: string;
	content: string;
	requestId?: string;
	runId?: string;
	seqId?: number;
	details: Record<string, unknown>;
};

function serializeMonitorEnvelope(value: ClaudeMonitorEnvelope): string {
	return serializeModelEnvelope(
		value,
		({ digest, originalBytes, maxBytes }) =>
			({
				customType: "hyperchart-boundary-error",
				requestId: digest,
				content: `Hyperchart notification exceeded the model boundary (${digest}). Open hyperchart_view.`,
				details: {
					requestId: digest,
					runId: "unavailable",
					chartId: "unavailable",
					outcome: "failed",
					error: "model-envelope-too-large",
					digest,
					originalBytes,
					maxBytes,
				},
			}) as ClaudeMonitorEnvelope,
	);
}

function interactionKey(interaction: OwnedUserInteraction): string {
	return `${interaction.request.runId}\0${interaction.request.branchId}\0${interaction.request.seqId}`;
}

function canonicalPath(path: string): string {
	const absolute = resolve(path);
	try {
		return realpathSync.native(absolute);
	} catch {
		return absolute;
	}
}

function hasMonitorStorageScope(options: ClaudeMonitorOptions): boolean {
	const active = currentRunStorage();
	if (active === undefined) {
		return false;
	}
	const configured: RunStorage = options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" };
	return (
		active.kind === configured.kind &&
		active.layout === configured.layout &&
		resolve(active.rootDir) === resolve(configured.rootDir) &&
		(active.kind !== "postgres" || (configured.kind === "postgres" && active.dsn === configured.dsn))
	);
}

/**
 * Keep an event channel open to every live runner this Claude session owns, so a
 * user gate is presented the moment the runner publishes it. Call `refresh()` from
 * the monitor loop to pick up runs started later by the MCP server process.
 */
export function watchOwnedClaudeRunEvents(
	options: ClaudeMonitorOptions,
	onGate: () => void,
): { refresh(): Promise<void>; close(): void } {
	const storage: RunStorage = options.storage ?? { kind: "jsonl", rootDir: options.runsRoot, layout: "run-id" };
	const channels = new Map<string, RunEventClient>();
	const connecting = new Set<string>();
	let closed = false;
	const connect = async (runId: string) => {
		if (closed || channels.has(runId) || connecting.has(runId) || options.sessionId === undefined) {
			return;
		}
		connecting.add(runId);
		try {
			const client = await connectRunEvents(runId, storage, {
				onMessage: () => onGate(),
				onClose: () => channels.delete(runId),
				persistent: true,
			});
			if (client === undefined) {
				return;
			}
			if (closed) {
				client.close();
				return;
			}
			channels.set(runId, client);
			client.send({ kind: "hello", runId, host: "claude", sessionId: options.sessionId });
		} finally {
			connecting.delete(runId);
		}
	};
	return {
		async refresh() {
			if (closed || options.sessionId === undefined) {
				return;
			}
			await withRunStorage(storage, async () => {
				for (const runId of await listRunIds()) {
					if (channels.has(runId)) {
						continue;
					}
					try {
						const meta = await loadRunMeta(runId);
						if (
							meta.originSessionId !== options.sessionId ||
							canonicalPath(meta.workDir) !== canonicalPath(options.cwd)
						) {
							continue;
						}
					} catch {
						continue;
					}
					await connect(runId);
				}
			});
		},
		close() {
			closed = true;
			for (const client of channels.values()) {
				client.close();
			}
			channels.clear();
		},
	};
}
