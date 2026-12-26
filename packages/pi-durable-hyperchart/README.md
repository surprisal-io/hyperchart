# @surprisal/pi-durable-hyperchart

Pi Durable backend for [Hyperchart](https://github.com/surprisal-io/hyperchart).

Runs Hyperchart `agent()` states on top of `@earendil-works/pi-durable` (`Harness` + `Conversation`), keeping Hyperchart's journal as the authoritative workflow log while reusing Pi Durable's durable conversations, tools, hooks, usage tracking, and persistence — either standalone (`MemoryStorage`, `SqliteStorage`, `JsonlStorage`) or embedded inside a Pi Roam host `Harness`.

## Architecture

`@surprisal/pi-durable-hyperchart` uses a **single static extension** (`HyperchartExtension`) installed once per `Harness` registry plus a conversation-scoped document (`HyperchartInvocationDoc`). `PiDurableAgentExecutor` never mutates `Registry` at runtime and does not require a `Registry` handle, so it plugs directly into Pi Roam plugins (which receive only `Harness` and contribute extensions declaratively).

- **`HyperchartExtension`** registers the static `finish` tool (`callers: ["model"]`, `replay: "safe"`), `TerminateRoundTask`, and three `GenerationTask` hooks:
  - `beforeRequest`: injects the active invocation's exact `finishSchema` from `HyperchartInvocationDoc` on Hyperchart conversations, or strips `finish` (and any resulting empty system message) on non-Hyperchart / forked conversations.
  - `beforeProviderRequest`: applies `strictFinish` and `samplingParams` from `HyperchartInvocationDoc`.
  - `afterTools`: schedules `TerminateRoundTask` whenever a Hyperchart conversation calls `finish` (handling single, parallel, rejected, and post-crash rounds in one place).
- **`HyperchartInvocationDoc`** (`scope: "conversation"`, `history: "latest"`, `fork: "initial"`) stores JSON-only per-invocation settings (`finishSchema`, `strictFinish`, `samplingParams`, `invocationId`, `actionUid`). Static stage tools can read it via `api.snapshot(HyperchartInvocationDoc, api.conversationId, context)`.
- **`readFinishOutcome()`** reads and validates the `finish` result directly from persisted `ToolResultEntry` records (re-applying `validateToolArguments` coercion and `SchemaRegistry` validation), giving a single unified code path for both live turns and post-crash recovery.

## Sharing a `Harness` with non-Hyperchart conversations

Hosts sharing a `Harness` with ordinary user conversations (such as Pi Roam) should:

1. Install `HyperchartExtension` once on the shared `Registry` at startup before `Harness.open()` (or contribute it via Pi Roam `HarnessPlugins`). `HyperchartFinishTool` carries `direct: true` so Pi Roam exposes `finish` directly to the model instead of deferring it to code mode. Non-Hyperchart conversations and forked conversations have no `HyperchartInvocationDoc` (`fork: "initial"`), so `beforeRequest` hides Hyperchart's `finish` from them automatically.
   - **Tool-name collision note:** if another extension also defines a tool named `"finish"`, Pi Durable resolves duplicate tool names by registry order (last-wins on a standard `Harness`, first-wins in Pi Roam). On a standard/standalone `Harness`, omitting `HyperchartExtension` from default `settings.extensions` lets `PiDurableAgentExecutor` add it only to Hyperchart conversations (`{ add: ["hyperchart"] }`), allowing both `"finish"` tools to coexist regardless of installation order. In Pi Roam, avoid registering another extension's tool under the name `"finish"`.
2. Register any stage-specific tools as static extensions on the `Harness` (adding `direct: true` to tools that the model should call directly in Pi Roam) and select them per invocation through `resolveSessionOverrides().extensions` / `tools`.
3. Call `abortOrphanedHyperchartConversations(harness)` immediately after `Harness.open()`, before any user conversation calls `submit()`, so unfinished Hyperchart runs left behind by a crash are cleanly aborted instead of waking up before `PiDurableAgentExecutor` re-attaches:

```ts
import {
	HyperchartExtension,
	abortOrphanedHyperchartConversations,
} from "@surprisal/pi-durable-hyperchart";

registry.install(HyperchartExtension);

const harness = await Harness.open(storage, { models, registry, settings }, context);
await abortOrphanedHyperchartConversations(harness, context);
```

Note that `abortOrphanedHyperchartConversations` wakes the `Harness` scheduler if any orphaned Hyperchart conversations are present, so any other interrupted non-Hyperchart conversations in the same `Harness` may also resume.

## Live steering (`steer()`)

`steer()` checks `LiveDoc` (both `tools` and the in-flight `generation.message`) atomically with `conversation.admit(tx, ...)` and rejects once a `finish` call is visible or the conversation is idle. If a steer is admitted before the model begins emitting `finish` in the current turn, Pi Durable may run a follow-up turn after the round ends; `readFinishOutcome()` scans from the original submission's `settled.answer` forward and takes the first valid `finish` (so a valid `finish` from the initial turn wins over any follow-up turn, while a valid `finish` from the follow-up turn is still accepted if the initial turn produced plain text or an invalid `finish`).

## Reentry and `resume.session`

Explicit `effect.resume.session` resumes an existing conversation only when it is a numeric Pi Durable `ConversationId` already registered in `HyperchartSessionsDoc`. A numeric `effect.resume.session` that is not registered in `HyperchartSessionsDoc` fails with an error so a shared `Harness` cannot hijack an unrelated conversation; missing or non-numeric session references fall back to opening a conversation by `durableSessionKey(branchId, effect.sessionId)`.

## Shutdown ordering

Always dispose every `PiDurableAgentExecutor` **before** closing the underlying `Harness` (or pass `ownsHarness: true` on standalone executors so `executor.dispose()` closes the `Harness` after draining active runs):

```ts
await executor.dispose();
await harness.close(context);
```

If a host closes `Harness` while invocations are still running (for example during an abrupt shutdown without calling `executor.dispose()` first), `PiDurableAgentExecutor` treats the clean `Harness` closure as a host interruption and suppresses emitting an irreversible `failed (retryable: false)` outcome into the Hyperchart journal so the run can still recover on restart.
