# @surprisal/pi-durable-hyperchart

Pi Durable backend for [Hyperchart](https://github.com/surprisal-io/hyperchart).

Runs Hyperchart `agent()` states on top of `@earendil-works/pi-durable` (`Harness` + `Conversation`), keeping Hyperchart's journal as the authoritative workflow log while reusing Pi Durable's durable conversations, tools, hooks, usage tracking, and persistence — either standalone (`MemoryStorage`, `SqliteStorage`, `JsonlStorage`) or embedded inside a Pi Roam host `Harness`.

## Quickstart (standalone)

```ts
import {
	PiDurableAgentExecutor,
	abortOrphanedHyperchartConversations,
	openStandaloneDurableHarness,
} from "@surprisal/pi-durable-hyperchart";

const standalone = await openStandaloneDurableHarness({
	storage: { kind: "sqlite", path: "./durable.sqlite" }, // or "memory" | "jsonl" | "custom"
	models,
	cwd: workDir,
});
await abortOrphanedHyperchartConversations(standalone.harness);

const executor = new PiDurableAgentExecutor({
	harness: standalone.harness,
	ownsHarness: true,
	workDir,
	branchId: "main",
	defaultModel: "openai/gpt-5",
	modelRoles: { fast: "openai/gpt-5-mini" },
	toolsets: { research: ["read", "bash"] },
	baseExtensions: ["coding-tools"],
	resolveSessionOverrides: ({ agentName }) => ({
		strictFinish: true,
		samplingParams: { temperature: 0.2 },
	}),
});
```

### Executor and override options

- **`PiDurableAgentExecutor(options: DurableExecutorOptions)`**:
  - `harness` — Pi Durable `Harness` (shared host `Harness` or standalone).
  - `ownsHarness` — when `true`, `dispose()` closes `harness`. Keep `false` (default) on a shared host `Harness`.
  - `workDir` / `projectDir` / `branchId` — working directory, optional project root for prompt context, and branch namespace for durable session keys.
  - `definitionDirs` / `loadDefinition` — agent definition lookup.
  - `defaultModel` / `modelRoles` / `toolsets` — defaults fed into `buildSessionPlan()`.
  - `baseExtensions` — optional default extension allowlist when `resolveSessionOverrides().extensions` is omitted; when unset, conversations inherit host `settings.extensions` with `{ add: ["hyperchart"] }`.
  - `resolveSessionOverrides` — per-invocation overrides (`model`, `thinkingLevel`, `tools`, `extensions`, `cwd`, `appendSystemPrompt`, `maxTurns`, `strictFinish`, `samplingParams`).
  - `onConversationReady` — awaited before each prompt, once the conversation is created and configured (see [Registering conversations with the host](#registering-conversations-with-the-host)).
  - `sessionProgress` / `schemaRegistry` — optional Hyperchart progress sink and schema registry.
- **Tool and extension names**: `PiDurableAgentExecutor` verifies that `HyperchartExtension` is installed and that Hyperchart's own direct `finish` tool is exposed in `resolved.tools`. Other unknown names in `tools` or `extensions` are passed through to Pi Durable without extra validation (Pi Durable ignores unrecognized names).

## Architecture

`@surprisal/pi-durable-hyperchart` uses a **single static extension** (`HyperchartExtension`) installed once per `Harness` registry plus a conversation-scoped document (`HyperchartInvocationDoc`). `PiDurableAgentExecutor` never mutates `Registry` at runtime and does not require a `Registry` handle, so it fits Pi Roam plugins, which receive only `Harness` and contribute extensions declaratively. Such a host also has to [register each conversation](#registering-conversations-with-the-host) and to keep the runner from [handling its process](#sharing-the-hosts-process).

- **`HyperchartExtension`** registers the static `finish` tool (`callers: ["model"]`, `replay: "safe"`, `direct: true`), `TerminateRoundTask`, and three `GenerationTask` hooks:
  - `beforeRequest`: injects the active invocation's exact `finishSchema` from `HyperchartInvocationDoc` on Hyperchart conversations, or strips any `finish` tool declaration (and any resulting empty system message) when no invocation doc is active.
  - `beforeProviderRequest`: applies `strictFinish` and `samplingParams` from `HyperchartInvocationDoc`.
  - `afterTools`: schedules `TerminateRoundTask` whenever a Hyperchart conversation calls `finish` (handling single, parallel, rejected, and post-crash rounds in one place).
- **`HyperchartInvocationDoc`** (`scope: "conversation"`, `history: "latest"`, `fork: "initial"`) stores JSON-only per-invocation settings (`finishSchema`, `strictFinish`, `samplingParams`, `invocationId`, `actionUid`). Static stage tools can read it via `api.snapshot(HyperchartInvocationDoc, api.conversationId, context)`.
- **`readFinishOutcome()`** reads and validates the `finish` result directly from persisted `ToolResultEntry` records (re-applying `validateToolArguments` coercion and `SchemaRegistry` validation), giving a single unified code path for both live turns and post-crash recovery. Calling `finish` more than once in a single assistant turn is rejected as a validation error (unless a `finish` call failed with an infrastructure diagnostic such as `blocked` / `aborted`, which surfaces as a runtime failure).

## Sharing a `Harness` and crash recovery

Hosts using persistent storage (both shared hosts such as Pi Roam and standalone hosts reopening SQLite/JSONL) should:

1. Install `HyperchartExtension` once on the `Registry` at startup before `Harness.open()` (or contribute it via Pi Roam `HarnessPlugins`). `HyperchartFinishTool` carries `direct: true` so Pi Roam exposes `finish` directly to the model instead of deferring it to code mode. Non-Hyperchart conversations and forked conversations have no `HyperchartInvocationDoc` (`fork: "initial"`), so `beforeRequest` strips `finish` from them automatically.
   - **Tool-name collision note:** do not enable another extension's tool named `"finish"` on a conversation that also has `HyperchartExtension` active (`beforeRequest` strips any `finish` declaration when no `HyperchartInvocationDoc` is present, and Hyperchart conversations fail fast if another extension shadows Hyperchart's `finish`). On a standard/standalone `Harness`, omitting `HyperchartExtension` from default `settings.extensions` lets `PiDurableAgentExecutor` add it only to Hyperchart conversations (`{ add: ["hyperchart"] }`), keeping user chats with a custom `finish` tool completely isolated. In Pi Roam, avoid registering another extension's tool under the name `"finish"`.
2. Register any stage-specific tools as static extensions on the `Harness` (adding `direct: true` to tools that the model should call directly in Pi Roam) and select them per invocation through `resolveSessionOverrides().extensions` / `tools`.
3. Call `abortOrphanedHyperchartConversations(harness)` immediately after `Harness.open()` (or `openStandaloneDurableHarness()`), before submitting new work, so unfinished Hyperchart runs left behind by a crash do not wake up and spend model turns before `PiDurableAgentExecutor` re-attaches:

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

## Registering conversations with the host

The executor writes the action's model, thinking level, tools and folder into the Pi Durable conversation. A host may keep its own record of each conversation and go by that instead: Pi Roam builds a conversation's environment from its registered location, not from the conversation's `cwd`, and loads only the models its session settings name. `onConversationReady` is where such a host registers the conversation, with everything already resolved:

```ts
const executor = new PiDurableAgentExecutor({
	harness,
	workDir,
	branchId: "main",
	onConversationReady: async ({ conversationId, agentName, model, cwd, restored }, context) => {
		await registerWithHost({ conversationId, name: agentName, model, folder: cwd }, context);
	},
});
```

- It is awaited after the conversation is configured and before its prompt is submitted: no model request is made until it resolves.
- It runs for every prompt, so also for nudges and after a restart (`restored: true`). Keep it idempotent.
- A rejection fails the action with that message and `retryable: false`.
- `context` is cancelled when the action is cancelled or superseded; `cancel()` waits for the callback, so let it end then.
- A host that sets its own tools filter while registering must keep `finish` in it; the executor checks this afterwards.

A `finish` recovered from before a crash needs no model request, so the callback is not called for it.

## Sharing the host's process

A chart run embedded next to other work passes `ownsProcess: false` to `createHyperchartRunnerController()`, so that the controller leaves signals and the exit code to the host. See the [runtime API](../../docs/api/runtime.md#sharing-the-hosts-process).

## Live steering (`steer()`)

`steer()` checks `LiveDoc` (both `tools` and the in-flight `generation.message`) atomically with `conversation.admit(tx, ...)` and rejects once a `finish` call is visible or the conversation is idle. If a steer is admitted before the model begins emitting `finish` in the current turn, Pi Durable may run a follow-up turn after the round ends; `readFinishOutcome()` scans from the original submission's `settled.entry` forward and takes the first valid `finish` turn (so a valid single `finish` in the initial turn wins over any follow-up turn, while a valid `finish` from the follow-up turn is still accepted if the initial turn produced plain text or an invalid `finish`).

## Reentry and `resume.session`

Explicit `effect.resume.session` resumes an existing conversation only when it is a numeric Pi Durable `ConversationId` already registered in `HyperchartSessionsDoc`. A numeric `effect.resume.session` that is not registered in `HyperchartSessionsDoc` fails with an error so a shared `Harness` cannot hijack an unrelated conversation; missing or non-numeric session references fall back to opening a conversation by `durableSessionKey(branchId, effect.sessionId)`.

## Shutdown ordering

Always dispose every `PiDurableAgentExecutor` **before** closing the underlying `Harness` (or pass `ownsHarness: true` on standalone executors so `executor.dispose()` closes the `Harness` after draining active runs):

```ts
await executor.dispose();
await harness.close(context);
```

If a host closes `Harness` while invocations are still running (for example during an abrupt shutdown without calling `executor.dispose()` first), `PiDurableAgentExecutor` treats the clean `Harness` closure as a host interruption and suppresses emitting an irreversible `failed (retryable: false)` outcome into the Hyperchart journal so the run can still recover on restart.
