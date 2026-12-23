# @surprisal/pi-durable-hyperchart

Pi Durable backend for [Hyperchart](https://github.com/surprisal-io/hyperchart).

Runs Hyperchart `agent()` states on top of `@earendil-works/pi-durable` (`Harness` + `Conversation`), keeping Hyperchart's journal as the authoritative workflow log while reusing Pi Durable's durable conversations, tools, hooks, usage tracking, and persistence — either standalone (`MemoryStorage`, `SqliteStorage`, `JsonlStorage`) or embedded inside a Pi Roam host `Harness`.

## Sharing a `Harness` with non-Hyperchart conversations

Each active `agent()` invocation installs a transient per-invocation extension (`hyperchart-invocation:<durableKey>`) on the shared `Registry` to provide its typed `finish` tool, custom tools, and provider payload hooks. Round termination after `finish` lives on the permanent `HyperchartDurableTasksExtension` (scoped via `HyperchartSessionsDoc`, so non-Hyperchart conversations are unaffected).

Hosts sharing a `Harness` with ordinary user conversations (such as Pi Roam) should:

1. Install `HyperchartDurableTasksExtension` on the shared `Registry` at startup before `Harness.open()`.
2. Filter transient per-invocation extensions out of default `settings.extensions` using `isHyperchartInvocationExtension`:

```ts
import {
	HyperchartDurableTasksExtension,
	abortOrphanedHyperchartConversations,
	isHyperchartInvocationExtension,
} from "@surprisal/pi-durable-hyperchart";

registry.install(HyperchartDurableTasksExtension);

const settings = () => ({
	extensions: registry.snapshot().installed().filter((ext) => !isHyperchartInvocationExtension(ext)),
});
```

3. Call `abortOrphanedHyperchartConversations(harness)` immediately after `Harness.open()`, before any user conversation calls `submit()`, so unfinished Hyperchart runs left behind by a crash are cleanly aborted instead of waking up without their per-invocation extensions:

```ts
const harness = await Harness.open(storage, { models, registry, settings }, context);
await abortOrphanedHyperchartConversations(harness, context);
```

Note that `abortOrphanedHyperchartConversations` wakes the `Harness` scheduler if any orphaned Hyperchart conversations are present, so any other interrupted non-Hyperchart conversations in the same `Harness` may also resume.

## Reentry and `resume.session`

Explicit `effect.resume.session` resumes an existing conversation only when it is a numeric Pi Durable `ConversationId` already registered in `HyperchartSessionsDoc`. A numeric `effect.resume.session` that is not registered in `HyperchartSessionsDoc` fails with an error so a shared `Harness` cannot hijack an unrelated conversation; missing or non-numeric session references fall back to opening a conversation by `durableSessionKey(branchId, effect.sessionId)`.

## Shutdown ordering

Always dispose every `PiDurableAgentExecutor` **before** closing the underlying `Harness` (or pass `ownsHarness: true` on standalone executors so `executor.dispose()` closes the `Harness` after draining active runs):

```ts
await executor.dispose();
await harness.close(context);
```

If a host closes `Harness` while invocations are still running (for example during an abrupt shutdown without calling `executor.dispose()` first), `PiDurableAgentExecutor` treats the clean `Harness` closure as a host interruption and suppresses emitting an irreversible `failed (retryable: false)` outcome into the Hyperchart journal so the run can still recover on restart.

Note that if a restored invocation is cancelled or fails before `resolveSessionOverrides` completes, or if installing the per-invocation extension itself fails (for example due to duplicate `customTools`), per-invocation `customTools` are not available to invoke `cancel()` on parked tools when aborting the stored conversation.
