# Core API

This page covers the non-authoring exports of `@surprisal/hyperchart`. See [DSL reference](dsl.md) for chart constructors and CST fields. `@surprisal/hyperchart/package.json` exports the package metadata object for tooling that needs the installed version, engines, or export map.

```ts
import {
  normalizeChartConfig,
  parseChartModule,
  inspectChartAst,
  createBranchProjection,
  projectBranch,
  createMachineOutput,
  stepMachine,
  explainReplay,
} from "@surprisal/hyperchart";
```

## Parsing and normalization

### `normalizeChartConfig()`

```ts
function normalizeChartConfig(input: unknown, source?: ChartSource): ParsedChart;
```

Validates a chart CST and produces an immutable normalized AST.

```ts
type ParsedChart =
  | {
      ok: true;
      source: ChartSource;
      cst: ChartCst;
      ast: ChartAst;
      schemaRegistry: SchemaRegistry;
      diagnostics: readonly [];
    }
  | {
      ok: false;
      source: ChartSource;
      cst?: ChartCst;
      diagnostics: readonly AuthoringDiagnostic[];
    };

type ChartSource = {
  path?: string;
  exportName?: string;
  line?: number;
  column?: number;
};

type AuthoringDiagnostic = {
  code: string;
  message: string;
  path?: string;
  source?: ChartSource;
};
```

It does not throw for authoring errors. Read `diagnostics` when `ok` is false.

```ts
const parsed = normalizeChartConfig(definition, { path: "example.chart.ts" });
if (!parsed.ok) {
  for (const diagnostic of parsed.diagnostics) {
    console.error(diagnostic.code, diagnostic.path, diagnostic.message);
  }
}
```

### `isReservedSystemEvent()`

```ts
function isReservedSystemEvent(eventType: string): boolean;
```

Returns `true` for `FAILED`.

### `parseChartExport()`

```ts
function parseChartExport(value: unknown, source?: ChartSource): ParsedChart;
```

Normalizes an export value that has already been loaded.

### `parseChartModule()`

```ts
function parseChartModule(
  filePath: string,
  options?: { exportName?: string; cacheBust?: boolean },
): Promise<ParsedChart>;
```

Resolves `filePath`, imports the module, selects `default` or `exportName`, and normalizes it. `cacheBust` defaults to `true`. Load failures become an unsuccessful `ParsedChart` with `TS_MODULE_LOAD_FAILED`.

Chart modules are executable TypeScript. Importing one can execute arbitrary top-level code.

### `parseChartModuleAst()`

```ts
function parseChartModuleAst(
  filePath: string,
  options?: { exportName?: string; cacheBust?: boolean },
): Promise<Extract<ParsedChart, { ok: true }>>;
```

Returns only successful results. It throws `ChartParseError` if loading or normalization fails.

### `ChartParseError`

```ts
class ChartParseError extends Error {
  readonly result: ParsedChart;
}
```

`message` is the newline-joined diagnostic text. `result` retains structured diagnostics.

### `parseChartModuleSync()`

```ts
function parseChartModuleSync(
  filePath: string,
  options?: InspectChartModuleOptions,
): ParsedChart;
```

Synchronously loads TypeScript through Jiti and normalizes it. It returns authoring/load failures as an unsuccessful `ParsedChart`.

## Static inspection

### `inspectChartAst()`

```ts
function inspectChartAst(
  ast: ChartAst,
  options?: {
    chartPath?: string;
    exportName?: string;
    agentDefaults?: (agentName: string) => HyperchartInspectAgentDefaults | undefined;
  },
): HyperchartInspectResult;
```

Produces a serializable, UI-oriented view of normalized chart data. `agentDefaults` can overlay host agent metadata, symbolic role/toolset names, resolved model/tools, thinking, and fallbacks without changing the chart AST.

### `inspectChartModuleSync()`

```ts
function inspectChartModuleSync(
  filePath: string,
  options?: InspectChartModuleOptions,
): HyperchartInspectResult;
```

Loads, normalizes, and inspects a chart. Unlike `parseChartModuleSync()`, it throws `Error` if parsing fails.

### Inspection types

```ts
type InspectChartModuleOptions = {
  exportName?: string;
  agentDefaults?: (agentName: string) => HyperchartInspectAgentDefaults | undefined;
};

type HyperchartInspectAgentDefaults = {
  description?: string;
  role?: string;
  model?: string;
  resolvedModel?: string;
  thinking?: string;
  toolset?: string;
  tools?: readonly string[];
  resolvedTools?: readonly string[];
  agentDefinitionUnavailable?: boolean;
};

type HyperchartInspectResult = {
  chartId: string;
  args?: Readonly<Record<string, ChartArgumentAst>>;
  chartPath?: string;
  exportName?: string;
  definitionSource?: string;
  mode: "static";
  states: HyperchartInspectState[];
};
```

`args` is the normalized, serializable chart-level launch metadata. It is omitted for charts that do not declare metadata. Each `ChartArgumentAst` may contain a description, a JSON default, and a `SchemaAst` whose `schema` is plain JSON Schema and whose optional `runtimeContract` retains a stable contract id/version. Zod values and validation functions never enter the inspect AST. Hosts receive the same metadata as `HyperchartLaunchArgumentInfo`; Inspector binding tooltips use its JSON Schema for typed `arg("name")` chips.

`HyperchartInspectState` fields:

| Field | Type | Meaning |
|---|---|---|
| `id` | `string` | Absolute state path. |
| `kind` | `"agent" \| "user" \| "script" \| "tsImport" \| "map" \| "parallel" \| "compound" \| "region" \| "final"` | Normalized display kind. `tsImport` is an in-process `tsAction`. |
| `description` | `string?` | Agent description from host agent defaults. |
| `initial` | `boolean?` | State selected by the chart root or an enclosing compound, region, or map `initial` declaration. |
| `definitionSource` | `string?` | Generated DSL for this state. |
| `agent` | `string?` | Agent definition name. |
| `task` | `string?` | Static template preview. |
| `command` | `string?` | Script command preview. |
| `module` / `export` | `string?` | Imported function action identity. |
| `env` | `HyperchartInspectEnv[]?` | Script environment or function parameter declarations. |
| `reads` | `string[]?` | Authored agent read declarations, including raw paths, templates, and artifact refs. |
| `readArtifacts` | `HyperchartInspectArtifact[]?` | Producer artifact contracts referenced by `reads`, retaining paths and JSON schemas for Inspector presentation. |
| `refs` | `HyperchartInspectRef[]?` | Structured refs used by the state. |
| `inputs` | `HyperchartInspectInput[]?` | Declared transition inputs. |
| `onReenter` | `HyperchartInspectOnReenter?` | Re-entry policy. |
| `artifacts` | `HyperchartInspectArtifact[]?` | Declared deliverables. |
| `reply` | `JsonSchema?` | Normalized completion-output schema. |
| `guard` | `HyperchartInspectGuard?` | Validation guard. |
| `onReject` | `"resume" \| "restart"` | Validation rejection policy. |
| `role` / `toolset` | `string?` | Symbolic names declared by the agent definition. |
| `model` / `tools` | optional | Concrete chart override or definition fallback before symbolic resolution. |
| `resolvedModel` / `resolvedTools` | optional | Effective host configuration after role/toolset resolution; explicit tool allowlists include the injected `finish` protocol tool. |
| `thinking` | `string?` | Effective thinking level. |
| `agentDefinitionUnavailable` | `boolean?` | Host could not resolve the named agent. |
| `over` / `overSchema` | optional | Map source preview and schema. |
| `concurrency` | `number?` | Map invocation limit. |
| `regions` / `branches` | optional | Parallel structure. |
| `retries` | `number?` | Validation rejection budget. |
| `transitions` | `HyperchartInspectTransition[]?` | Static outgoing routes. |

Supporting inspection exports:

```ts
type HyperchartInspectArtifact = { name: string; path?: string; shape?: JsonSchema };
type HyperchartInspectInput = { name: string; schema: JsonSchema; required: boolean; defaultValue?: unknown };
type HyperchartInspectTransition = { event: string; target: string; input?: Record<string, string> };
type HyperchartInspectEnv = { name: string; type: string; value?: string; schema?: JsonSchema };
type HyperchartInspectBranch = { id: string; agent?: string; task?: string };

type HyperchartInspectGuard =
  | { kind: "script"; command: string; args?: string[]; env?: HyperchartInspectEnv[]; artifacts?: HyperchartInspectArtifact[]; reply?: JsonSchema }
  | { kind: "tsImport"; module: string; export: string };

type HyperchartInspectOnReenter =
  | { mode: "restart" }
  | { mode: "resume"; message?: string; refs?: HyperchartInspectRef[] };

type HyperchartInspectRef = {
  kind: InputRef["kind"] | "artifactOf" | "joinArtifactOf";
  preview: string;
  state?: string;
  name?: string;
  path?: string;
  json?: boolean;
};
```

## Source generation

### `hyperchartSource()`

```ts
function hyperchartSource(ast: ChartAst, selectedStateId?: StatePath | null): string;
```

With `null` or no second argument, renders the full normalized chart as DSL source. With a state path, renders that state entry. An unknown state returns `"undefined"`.

Generated source describes the normalized definition; it is not the author's original formatting or comments.

### `hyperchartStateSources()`

```ts
function hyperchartStateSources(ast: ChartAst): Record<StatePath, string>;
```

Renders every state into a map keyed by absolute state path.

## Normalized AST

```ts
type ChartAst = Readonly<{
  kind: "chart";
  id: string;
  args?: Readonly<Record<string, ChartArgumentAst>>;
  initial: string;
  states: Readonly<Record<StatePath, StateAst>>;
}>;
```

The AST is flat. `states` is keyed by absolute template path; nested nodes carry `parent` links.

Public AST exports:

| Type | Important fields |
|---|---|
| `ChartArgumentAst` | optional serializable `description` and JSON `default` used by launch UIs |
| `ActionStateAst` | `id`, `parent?`, `action`, `emit?`, `input?`, `transitions`, `after?`, `validate?`, `onReject?`, `onReenter?`, `retries?` |
| `FinalStateAst` | `id`, `parent?`, `kind: "final"` |
| `CompoundStateAst` | `id`, `parent?`, `initial`, `transitions`, `onDone`, `after?` |
| `RegionStateAst` | `id`, `parent?`, `initial`, `transitions` |
| `ParallelStateAst` | `id`, `parent?`, `regions`, `transitions`, `onDone` |
| `MapStateAst` | `id`, `parent?`, `input?`, `over`, `concurrency?`, `onReenter?`, `initial`, `transitions`, `onDone` |
| `AgentActionAst` | `uid`, `name`, `task?`, `artifacts?`, `reads?`, model options, `reply?` |
| `ScriptActionAst` | `uid`, `command`, `args`, `env?`, `artifacts?`, `reply?` |
| `ImportedActionAst` | `kind: "tsImport"`, `uid`, `module`, `export`, `env?`, `artifacts?`, `reply?` |
| `UserActionAst` | `uid`, `prompt`, `options`, `reply?` |
| `GateActionAst` | `uid`, host-facing `event`, rendered `payload`, `reply?` |
| `EmitAst` | domain `event`, rendered `payload`, and optional normalized declarative `schema` |
| `ArtifactAst` | normalized `path` template and optional schema |
| `ArtifactOfAst` | producer state, optional artifact and selector |
| `JoinArtifactOfAst` | map-contained producer and optional artifact |
| `SchemaAst` | `{ kind: "jsonSchema", schema: JsonSchema, runtimeContract?: { id: string; version: string } }` |
| `TemplateAst` | immutable `strings` and refs |
| `TransitionAst` | target and optional event-output/ref bindings |
| `TransitionInputAst` | `EventBindingAst` or an ordinary `InputRef` |
| `EventBindingAst` | event-output selector |

The root entry point also exports the corresponding public CST types listed in [DSL reference](dsl.md).

### Exact runtime Zod contracts

`contract(id, version, schema)` returns the original Zod schema value, preserving normal `z.infer<typeof Schema>` usage. Explicitly contracted schemas carry serializable `{ id, version }` metadata in `SchemaAst.runtimeContract`; their original Zod values live only in the parsed chart's in-memory `schemaRegistry` sidecar. Runtime validation uses `safeParseAsync`, including refine/superRefine and asynchronous refinements. If the sidecar is unavailable, validation fails closed rather than falling back to JSON Schema. Ordinary Zod schemas continue to use the normalized JSON Schema compatibility path.

```ts
const Reply = contract("review-reply", "2025-01", z.object({
  approved: z.boolean(),
}).superRefine(async (value, ctx) => {
  if (!value.approved) ctx.addIssue({ code: "custom", message: "approval required" });
}));

const parsed = normalizeChartConfig(chart({ /* ... reply: Reply ... */ }));
if (parsed.ok) {
  // Pass both values to ChartRuntime; the registry is intentionally chart-instance scoped.
  new ChartRuntime({ ast: parsed.ast, schemaRegistry: parsed.schemaRegistry, /* ... */ });
}
```

Changing a contract version changes normalized AST action provenance, so replay reports stale definitions instead of silently reinterpreting existing runs. Inspectors and source projections expose only serializable JSON Schema and metadata; closures and Zod instances are never serialized.

## Projection

A projection derives current control and data state from ordered durable facts.

### `createBranchProjection()`

```ts
function createBranchProjection(ast: ChartAst): BranchProjection;
```

Enters the chart's initial configuration, applies input defaults, and returns an empty fact projection.

### `projectBranch()`

```ts
function projectBranch(
  projection: BranchProjection,
  ast: ChartAst,
  log: readonly DurableLogRecord[],
  abandoned?: PendingAction[],
  skipped?: ProjectionSkippedRecord[],
): BranchProjection;
```

Mutates and returns `projection` by applying records in order.

- `abandoned` receives pending actions dropped by a scope exit.
- `skipped` receives legal no-op records whose state is no longer active.

```ts
const projection = projectBranch(
  createBranchProjection(ast),
  ast,
  records,
);
```

### `isFinalState()`

```ts
function isFinalState(projection: BranchProjection, ast: ChartAst): boolean;
```

Returns `true` when every active leaf is final.

### `BranchProjection`

```ts
type BranchProjection = {
  activeLeaves: StatePath[];
  seqId: number;
  pendingActions: PendingAction[];
  compoundTimers: Record<StatePath, ActiveCompoundTimer>;
  args?: Readonly<Record<string, unknown>>;
  spawns: Record<StatePath, Readonly<Record<string, unknown>>>;
  queuedMapInstances: Record<StatePath, string[]>;
  inputs: Record<StatePath, Record<string, unknown>>;
  results: Record<StatePath, unknown>;
  stateVisits: Record<string, number>;
  sessions: Record<string, string>;
};
```

`PendingAction` is a discriminated union with `phase: "running" | "validating" | "rejected"`. Every member carries the action UID, visit id, invoke seqId, and current phase seqId. Validation phases also carry the claimed event and attempt count.

```ts
type ProjectionSkippedRecord = {
  record: DurableLogRecord;
  state: StatePath;
  reason: "inactive";
  activeLeaves: readonly StatePath[];
};
```

## Pure machine

### `stepMachine()`

```ts
function stepMachine(state: MachineState, event: MachineEvent): MachineOutput;
```

Advances the pure machine. It does not perform I/O. Returned effects must be interpreted by a runtime.

### `createMachineOutput()`

```ts
function createMachineOutput(
  state: MachineState,
  responses: readonly (Effect | RecordAppend)[],
): MachineOutput;
```

Derives due invokes, map spawns, timers, validations, and retries; deduplicates effects already dispatched in this machine lifetime; stamps record appends; and returns final output when appropriate.

### `MachineState`

```ts
type MachineState = {
  ast: ChartAst;
  projection: BranchProjection;
  dispatched: Set<EffectId>;
};
```

The machine returns `MachineOutputError` when unfinished historical validation prevents execution on the current chart. There is no separate resume check for callers to invoke.

### `MachineOutput`

```ts
type MachineOutput = MachineOutputEffect | MachineOutputFinal | /* error variant */;

type MachineOutputEffect = {
  kind: "effect";
  state: MachineState;
  effects: Effect[];
};

type MachineOutputFinal = {
  kind: "final";
  state: MachineState;
  effects: Effect[];
  result: unknown;
};
```

Handle the third variant with `output.kind === "error"`; it contains `state` and `error: string`.

### Effects

`Effect` is the union of:

| Export | `kind` | Runtime responsibility |
|---|---|---|
| `AgentEffect` | `agent` | Start or resume an agent invocation and emit a chart event. |
| `ScriptEffect` | `script` | Run a process and emit a chart event. |
| `ImportedActionEffect` | `tsImport` | Run a trusted imported function in-process and emit a chart event. |
| `UserEffect` | `user` | Ask a host user and emit a chart event. |
| `DurableRecordsEffect` | `durable_records` | Append records atomically, then acknowledge them. |
| `ValidateEffect` | `validate` | Run the guard and return `ValidatedMachineEvent`. |
| `RejectedEffect` | `rejected` | Deliver rejection feedback or restart the invocation. |
| `TimerEffect` | `timer` | Emit a timer event at `firesAt`. |
| `CancelEffect` | `cancel` | Stop abandoned work. |
| `UserGateEffect` | `user_gate` | `deliver` an open `user()` gate to host sessions while it has no `presented` fact; `settle` it once confirmed or closed. Never produced for machine `gate()` actions. |

The `user_gate` machine event is the runtime's answer when delivery gives up: the machine appends a `failure_intent` at the gate's state (`code: "USER_GATE_UNDELIVERED"`), or ignores the event when the gate was already confirmed or closed.

Each `DurableRecordsEffect` is exactly one atomic append boundary. The runtime must commit all records in that effect together or commit none before sending `durable_records_added`; it must never split one effect across storage commits. Separate `durable_records` effects are separate atomic units. The effect itself is transient: durable storage contains only the resulting flat records, not an effect or batch wrapper.

`ValidateEffect` carries guard env rendered by the same helper as `ScriptEffect.env`:

```ts
type ValidateEffect = {
  kind: "validate";
  id: EffectId;
  actionUid: ActionUID;
  guard: GuardRefAst;
  event: ChartEvent;
  // joinArtifactOf renders to one descriptor per map instance; runtime prepares paths before dispatch
  env?: Readonly<Record<string, string | RenderedArtifact | readonly RenderedArtifact[]>>;
  artifacts?: readonly RenderedArtifact[];
  reply?: SchemaAst;
};
```

`GuardRefAst` is the normalized guard union: `GuardRef` plus a script variant whose `env`, `artifacts`, and `reply` are normalized AST values. Env, guard artifacts, and guard reply are resolved/validated only for the pending guard. Reply output is validation-only; guard artifacts remain part of the containing state's declared Files surface. Artifact values are never durable facts or stdin/context fields. `ActionEffect` is `AgentEffect | ScriptEffect | ImportedActionEffect | UserEffect`. `ImportedActionEffect` carries rendered `env`, declared artifacts/events/reply, and a copied resolved state `input`; it never carries projection state. `ResumeRequest` contains a rendered message and optional session file. `RecordAppend` is an unstamped append request used before durable seqIds and timestamps are assigned.

### Machine events

`MachineEvent` includes:

- `AgentMachineEvent`;
- `ScriptMachineEvent`;
- `ImportedActionMachineEvent`;
- `UserMachineEvent`;
- `DurableRecordsAddedMachineEvent`;
- `ValidatedMachineEvent`;
- `TimerMachineEvent`;
- the internal start event accepted by `stepMachine()`.

Completion events use:

```ts
type ActionEvent = { type: string; output?: unknown };
type SystemEvent = { type: "FAILED"; error: unknown };
type ChartEvent = ActionEvent | SystemEvent;
```

## Execution loop

The runner composes the public effect-only `Runtime` port with an internal execution-owned branch session. That session restores and owns `BranchProjection`, seeds durable arguments for a fresh branch, consumes runtime events, and dispatches effects until final. The execution loop and checkpoint codec are intentionally not public package APIs: callers launch through the runner/controller rather than passing projection state into runtime.

## Durable records

```ts
type DurableLogRecord =
  | ArgsLog
  | SessionRefLog
  | SpawnedLog
  | StateActionInvokeLog
  | StateActionCompleteLog
  | StateActionValidatedLog
  | StateActionTimerFiredLog
  | StateTimerFiredLog
  | UserInteractionOpenedLog
  | UserInteractionResolvedLog
  | GateOpenedLog
  | GateResolvedLog
  | EmitLog
  | ActorCreatedLog
  | ActorMessagesEnqueuedLog
  | ActorMessageAcceptedLog
  | ActorMessageRepliedLog
  | ActorMessageSettledLog
  | ActorCallResolvedLog
  | ActorBatchCallResolvedLog
  | ActorScopeLog
  | FailureIntentLog;
```

Every record carries:

```ts
{
  seqId: number;
  parentId: number | null;
  timestamp: number;
}
```

| Record | Durable fact |
|---|---|
| `args` | Run arguments. |
| `session_ref` | Persisted host session reference. |
| `spawned` | Pinned map keys and items. |
| `state_action/invoke` | Invocation, action definition, validation policy (guard or explicit `null`), and optional resolved state input. |
| `state_action/complete` | Claimed completion event and optional resolved state input. |
| `state_action/validated` | Guard, event, accepted/rejected verdict, and optional resolved state input. |
| `state_action/timer_fired` | Action deadline won the race. |
| `state_timer/fired` | Compound-state deadline expired before the compound exited; `anchorSeqId` names the fact the deadline counted from. |
| `user_interaction/opened` | Fully rendered durable human interaction, including the resolved state input object when the state declares input. The optional input is informational and excluded from replay identity. |
| `user_interaction/resolved` | Validated external event that answers one exact opened user interaction. |
| `gate/opened` | Fully rendered host interaction contract: request event, payload, optional reply schema, action identity, phase, and informational state input. |
| `gate/resolved` | Validated external event that answers one exact opened host gate. |
| `emit` | Ordered domain event and resolved JSON payload published by an accepted action outcome; inert in control projection. |
| `actor_created` | Ordinary actor or pool generation and immutable definition/input provenance. |
| `actor_messages_enqueued` | Atomic singleton/batch FIFO transaction with exact four-way source provenance. |
| `actor_message` | Accepted/replied/settled fact; pool facts preserve `workerIndex`. |
| `actor_call_resolved` | Correlated singleton result became visible. |
| `actor_batch_call_resolved` | All group items settled; ordered membership became visible. |
| `actor_scope` | Closing or quiescent stop. |
| `failure_intent` | Reserved global failure became durable. |

`StateActionInvokeLog` is exported separately because replay and integrations commonly need its `definition` provenance. New records also carry `validation: GuardRefAst | null`; the optional type permits reading legacy records, not treating absence as unguarded. A guarded or unknown completion requires a matching recorded positive verdict before publishing its result/pins when the current guard is absent. Resolved `input` copies are plain finite acyclic JSON, informational only, and excluded from replay identity; records written before the field existed remain compatible.

Transitions are not records. Projection recomputes routing from the current chart. Transition inputs can bind `event()` selectors or ordinary refs such as `result()`; refs resolve from the selected ancestry when the edge fires and fail closed if unavailable. Artifact content is not a transition-input ref because projection holds only artifact pins, not bytes; carry it to a host through an `artifactOf()` leaf in a `gate()` payload, or read it in the consuming action's `env`/`reads`.

Each state's emit payloads are resolved as finite JSON at acceptance. An optional emit schema is normalized like a reply schema and serves consumer typing and inspection UI only: the machine does not validate the emitted payload against it, and the schema is not copied into the journal. The durable record remains only the action identity, event, resolved JSON payload, and journal coordinates. The machine appends emit records in declaration order in the same durable batch as an unguarded accepted completion/interaction resolution or a positive validation verdict. `FAILED` and rejected verdicts append no emit records. Projection consumes `emit` only for journal sequence bookkeeping; it does not route, complete, or invoke anything.

## Replay compatibility

### `explainReplay()`

```ts
function explainReplay(
  ast: ChartAst,
  log: readonly DurableLogRecord[],
): ReplayExplanation;
```

```ts
type ReplayExplanation = {
  prefixEnd: number;
  seqId?: number;
  broken?: ReplayBrokenRecord;
  skipped: readonly ReplaySkippedRecord[];
  stale: readonly ReplayStaleRecord[];
};
```

- `broken` means projection cannot structurally apply a record. Do not continue past it.
- `stale` means logged action or guard provenance differs from the current chart. `reason: "guard_removed"` is the supported informational exception: recorded verdicts retain their meaning and this warning alone does not require a resume override. Other reasons retain the existing warning gate.
- An unresolved guarded/unknown legacy completion is inspectable but cannot resume without its validator. A warning override cannot manufacture acceptance. See [Recovery and safety](../safety.md#a-validator-was-removed).
- `skipped` means a record applied as an inactive-state no-op. It can be a legitimate race loser or evidence that a chart edit changed traversal.
- `prefixEnd` is an array index boundary, not a durable seqId.

```ts
const replay = explainReplay(ast, records);
if (replay.broken) {
  console.error(replay.broken.seqId, replay.broken.error);
}
```

Supporting exports:

```ts
type ReplayBrokenRecord = {
  index: number;
  seqId: number;
  record: DurableLogRecord;
  error: string;
  state?: StatePath;
  invokeSeqId?: number;
};

type ReplayStaleRecord = {
  index: number;
  seqId: number;
  record: DurableLogRecord;
  state: StatePath;
  reason: "action_definition_changed" | "guard_changed" | "guard_removed"
    | "actor_definition_changed" | "actor_placement_changed"
    | "actor_message_source_changed" | "actor_reply_contract_changed"
    | "user_interaction_contract_changed" | "gate_contract_changed";
  message: string;
  invokeSeqId?: number;
};
```

`ReplaySkippedRecord` extends `ProjectionSkippedRecord` with the record index and seqId.

## Async utilities

### `toAsyncIterable()`

```ts
function toAsyncIterable<T>(iterable: Iterable<T> | AsyncIterable<T>): AsyncIterable<T>;
```

### `concatAsyncIterables()`

```ts
function concatAsyncIterables<T>(
  ...iterables: Array<Iterable<T> | AsyncIterable<T>>
): AsyncIterable<T>;
```

Consumes each input sequentially.

### `createAsyncQueue()`

```ts
function createAsyncQueue<T>(): AsyncQueue<T>;

type AsyncQueue<T> = AsyncIterable<T> & {
  send(value: T): void;
  close(): void;
  readonly size: number;
};
```

The queue supports one consumer. Sending after close or issuing concurrent pending reads throws.

`MaybeAsyncIterable<T>` is `Iterable<T> | AsyncIterable<T>`.

## Complete non-DSL value export inventory

```text
start, loop
normalizeChartConfig, isReservedSystemEvent
ChartParseError, parseChartExport, parseChartModule, parseChartModuleAst
inspectChartAst, inspectChartModuleSync, parseChartModuleSync
hyperchartSource, hyperchartStateSources
createBranchProjection, projectBranch, isFinalState
createMachineOutput, stepMachine
explainReplay
concatAsyncIterables, createAsyncQueue, toAsyncIterable
```

The DSL values, `refs`, and `z` are listed in [DSL reference](dsl.md). The root also re-exports the `SchemaRegistry` class and the `checkSchema`/`checkSchemaAsync` functions for host integrations.

## Complete root type export inventory

The root entry point exports these type names:

```text
ActionEvent, ActionUID, ActionStateAst, ActionStateCst, AfterCst,
AgentActionAst, AgentActionCst, ArtifactAst, ArtifactCst,
EmitAst, EmitCst, GateActionAst, GateActionCst,
ArtifactOfAst, ArtifactOfCst, AuthoringDiagnostic, ChartArgumentAst,
ChartArgumentCst, ChartAst, ChartCst, ChartEvent, ChartSource,
CompoundStateAst, CompoundStateCst, EmitsOf, EventBindingAst, EventBindingCst,
EventType, FinalStateAst, FinalStateCst, InputRef, JoinArtifactOfAst,
JoinArtifactOfCst, JsonPrimitive, JsonSchema, JsonValue, MapStateAst, MapStateCst,
RuntimeContract, RuntimeContractMetadata, SchemaAst, SchemaCst,
SchemaRegistryLike, ParallelStateAst, ParallelStateCst,
ParsedChart, RegionStateAst, ReservedSystemEventType, ScriptActionAst,
ScriptActionCst, ImportedActionAst, ImportedActionCst, StateActionAst, StateActionCst, StateAst, StateCst,
StateId, StatePath, SystemEvent, TemplateAst, TemplateCst, Templatable,
GuardOutcome, GuardRef, GuardRefAst, OnReject, OnReenterAst, OnReenterCst,
TransitionAst, TransitionCst, TransitionInputAst, TransitionInputCst,
TransitionMapCst, UserActionAst,
UserActionCst, InputsOf, Paths, ValueAt,
HyperchartInspectAgentDefaults, HyperchartInspectArtifact,
HyperchartInspectBranch, HyperchartInspectEnv, HyperchartInspectGuard,
HyperchartInspectInput, HyperchartInspectOnReenter, HyperchartInspectRef,
HyperchartInspectResult, HyperchartInspectState,
HyperchartInspectTransition, InspectChartModuleOptions,
ParseChartModuleOptions, ActionEffect, AgentEffect, AgentMachineEvent,
CancelEffect, UserGateEffect, UserGateMachineEvent,
DurableRecordsAddedMachineEvent, DurableRecordsEffect, Effect,
RecordAppend, RejectedEffect, ResumeRequest, ScriptEffect,
ScriptMachineEvent, ImportedActionEffect, ImportedActionMachineEvent, TimerEffect, TimerMachineEvent, ValidateEffect,
ValidatedMachineEvent, EffectId, MachineEvent, MachineStartEvent, MachineOutput,
MachineOutputEffect, MachineOutputError, MachineOutputFinal,
MachineState, RenderedArtifact, UserEffect, GateEffect,
UserMachineEvent, DurableLogRecord, StateActionInvokeLog, StateTimerFiredLog,
EmitLog, GateLog, GateOpenedLog, GateResolvedLog, OpenedGateLog, ResolvedGateLog,
ReplayBrokenRecord, ReplayExplanation, ReplaySkippedRecord,
ReplayStaleRecord, ActiveCompoundTimer, BranchProjection, PendingAction,
ProjectionSkippedRecord, AsyncQueue, MaybeAsyncIterable
```

## Actor endpoint projection and admission

The root core API exports `ProjectedActorEndpointOccurrence`, `ProjectedActorPoolOccurrence`, and `ProjectedActorPoolWorker`. Pool occurrences expose the endpoint declaration/logical/concrete generation identity, aggregate mailbox/messages/status, and fixed `workers`; each worker exposes index, concrete occurrence, current state/message, and lifecycle status.

`actorEndpointAdmission(ast, projection): ActorAdmissionView` is the pure machine/host contract. `assignments: ActorAdmissionAssignment[]` is a FIFO wave (`occurrence`, `messageId`, `receiveState`, optional `workerIndex`); a pool assignment may use any idle, receive-compatible worker, while `failure` describes an unsupported head only when no busy worker can later become eligible. Machine execution additionally supplies its pool-local in-flight reservations so unacknowledged accepted facts are treated as virtual dequeues and occupied workers. Durable actor records include four-way `ActorMessageSource`, optional pool `workerIndex`, and `ActorBatchCallResolvedLog`.

## Branch-aware durable records (v2)

Every new `DurableLogRecord` has mandatory `seqId`, `parentId`, `branchId`, and `timestamp`. The machine emits `DurableRecordDraft` payloads; only the serialized run writer stamps coordinates. One positive per-run `seqId` namespace covers both records and branch `create`/`move` entries, so record ids remain unique and monotonic but may contain gaps where branch storage operations occurred. Passing multiple drafts to `appendDrafts()` instructs the backend to commit their stamped records together; no batch or wrapper is durable. Both JSONL and PostgreSQL store one flat entry per universal sequence id. Branch entries never enter `projectBranch()` or `explainReplay()`.
