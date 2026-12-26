# DSL reference

Import authoring values from `@surprisal/hyperchart`:

```ts
import {
  agent,
  artifact,
  chart,
  compound,
  emit,
  event,
  failed,
  final,
  gate,
  input,
  json,
  map,
  parallel,
  refs,
  resume,
  script,
  t,
  tsAction,
  tsImport,
  user,
  visit,
  z,
} from "@surprisal/hyperchart";
```

Use `refs()` for arguments, results, artifacts, map items, and transition inputs. Its selectors are type-checked; the untyped root entry point intentionally does not export `arg()`, `result()`, `artifactOf()`, `joinArtifactOf()`, `key()`, or `item()`.

## Minimal chart

```ts
import { artifact, chart, final, script } from "@surprisal/hyperchart";

export default chart({
  kind: "chart",
  id: "hello",
  initial: "write",
  states: {
    write: {
      kind: "state",
      action: script("node", ["-e", "require('node:fs').writeFileSync('hello.txt', 'hello\\n')"], {
        artifacts: { greeting: artifact("hello.txt") },
      }),
      transitions: { DONE: "done" },
    },
    done: final(),
  },
});
```

`chart()` is an identity helper. Validation happens when the module is normalized, inspected, or run.

## Chart

### `chart()`

```ts
function chart(input: ChartCst): ChartCst;
```

Returns the same chart object. It adds no runtime behavior; use it when you do not need typed registries. `createChart` exists internally but is not exported from the package root.

The `chart()` returned by `refs()` has the same runtime behavior and additionally checks registry consistency at compile time.

```ts
type JsonValue =
  | string | number | boolean | null
  | readonly JsonValue[]
  | { readonly [key: string]: JsonValue };

type ChartArgumentCst = {
  description?: string;
  schema?: z.ZodType;
  default?: JsonValue;
};

type RecoveryPolicyCst = "fail" | {
  nudge?: number;
  restart?: number;
};

type ChartCst = {
  kind: "chart";
  id: string;
  recovery?: RecoveryPolicyCst;
  args?: Record<string, ChartArgumentCst>;
  initial: string;
  states: Record<string, StateCst>;
};
```

| Field | Required | Meaning |
|---|---:|---|
| `kind` | yes | Must be `"chart"`. |
| `id` | yes | Non-empty durable chart identifier. |
| `recovery` | no | Default recoverable-failure policy for agents in this chart. Defaults to `{ nudge: 2, restart: 1 }`. |
| `args` | no | Typed metadata for host launch forms, keyed by run argument name. |
| `initial` | yes | Local id of the first top-level state. |
| `states` | yes | Top-level state table. |

State ids use letters, digits, `_`, and `-`. `.`, `#`, and `:` are reserved for paths, map instances, and effect identities.

The chart-level `recovery` policy applies to every agent without its own `onFail`. An agent-level policy overrides it, and `validation.onFail` overrides both for validation rejection only. Use `"fail"` to disable automatic recovery. During normalization, the resolved policy is pinned into every agent action so durable replay does not depend on later chart defaults.

```ts
chart({
  kind: "chart",
  id: "research",
  recovery: { nudge: 2, restart: 1 },
  // ...
});
```

`args` is an explicit launch contract, not an implicit module export. `description` is a host-visible hint, `schema` is a Zod contract normalized to serializable JSON Schema, and `default` is a suggested launch value. When both `schema` and `default` are present, normalization rejects a default that the schema does not accept. Runtime-contract id/version metadata declared with `contract()` is retained beside the normalized argument schema. Defaults must still be finite JSON data; functions, Zod values used as defaults, class instances, `undefined`, circular values, and non-finite numbers are rejected. Hyperchart does not inject defaults into a run: the host shows or submits them, and the concrete values supplied at launch become the durable `args` fact.

```ts
args: {
  topic: { description: "Subject to research", schema: z.string(), default: "Hyperchart" },
  depth: { description: "Number of research passes", schema: z.number().int(), default: 2 },
},
```

The `chart()` returned by `refs<Args>()` additionally checks metadata names, schema output types, and default value types against `Args`. Every declared key must exist in `Args`, including when valid keys and a typo are mixed in the same object. Metadata may describe a subset of typed arguments, and an empty metadata object is valid; charts without metadata remain unchanged. `ArgsOf<typeof chartDefinition>` infers a registry from declared argument schemas (falling back to a declared default's type, then `unknown`).

### `final()` and `failed()`

```ts
function final(options?: TerminalOptions): FinalStateCst;
function failed(options?: TerminalOptions): FinalStateCst;

type TerminalOptions = {
  notify?: {
    prompt?: Templatable;
    artifacts?: readonly (ArtifactOfCst | JoinArtifactOfCst)[];
    scope?: StatePath;
  };
};

type FinalStateCst = {
  kind: "final";
  outcome?: "complete" | "failed";
  notify?: TerminalOptions["notify"];
};
```

Both constructors mark terminal leaves. `final()` records a `complete` run outcome; `failed()` records `failed`. State names and incoming event names never infer failure. Raw `{ kind: "final" }` remains valid and normalizes to `complete`.

A top-level terminal ends the chart. A direct terminal child completes a compound or map instance; a terminal inside a parallel region marks that region complete. The final machine outcome considers all active terminal leaves, including completed parallel regions: if any active leaf is failed, the run fails.

`notify.prompt` is appended to the host's standard terminal message. `notify.artifacts` accepts only declared `artifactOf()`/`joinArtifactOf()` references and surfaces authoritative absolute paths; contents are not inlined. `notify.scope` selects the existing action/map scope used to resolve `input()`, `key()`, and `item()` references and defaults to the terminal path. It does not add inputs to final-state projection. Result and artifact reads must dominate the reached terminal, exactly like action reads.

## `refs()`

```ts
const {
  chart,
  actorRef,
  completionRef,
  arg,
  event,
  visit,
  input,
  result,
  artifactOf,
  joinArtifactOf,
  key,
  item,
} = refs<Args, Results, Files, Maps, Inputs, Actors>();
```

```ts
function refs<
  Args extends Record<string, unknown>,
  Results extends Record<string, unknown>,
  Files extends Record<string, Record<string, unknown>> = Record<never, Record<string, unknown>>,
  Maps extends Record<string, unknown> = Record<never, unknown>,
  Inputs extends Record<string, Record<string, unknown>> = Record<never, Record<string, unknown>>,
  Actors extends Record<string, ProtocolCst> = Record<never, ProtocolCst>,
  Completions extends Record<string, CompletionContract> = Record<never, CompletionContract>,
>(): Refs<Args, Results, Files, Maps, Inputs, Actors, Completions>;
```

The registries are compile-time contracts:

| Registry | Keys | Values |
|---|---|---|
| `Args` | run argument names | argument values |
| `Results` | absolute result-producing state paths | accepted action output or ordered `callBatch` reply array |
| `Files` | artifact-producing action-state paths | artifact name → parsed file content |
| `Maps` | absolute map-state paths | one spawned item |
| `Inputs` | input-declaring state paths | input name → input value |
| `Actors` | static actor binding names | protocol returned by `protocol()` |
| `Completions` | root completion endpoint names | `{ event, payload }` contract |

The returned `chart()` checks that declared `reply`, artifact shapes, maps, inputs, actor protocols, and completion declarations agree with supplied registries in both directions. Existing five-generic calls retain their previous behavior; `actorRef()` requires the sixth registry and `completionRef()` requires the seventh.

```ts
const Plan = z.object({ sections: z.array(z.string()) });
const Review = z.object({ feedback: z.string() });
const ReportFile = z.object({ title: z.string(), body: z.string() });

type Args = { topic: string };
type Results = {
  plan: z.infer<typeof Plan>;
  review: z.infer<typeof Review>;
};
type Files = {
  write: { report: z.infer<typeof ReportFile> };
};
type Maps = Record<never, never>;
type Inputs = {
  revise: { feedback: string };
};

const refsForChart = refs<Args, Results, Files, Maps, Inputs>();
```

### Typed selectors

#### `arg(name)`

```ts
arg<K extends keyof Args & string>(name: K): InputRef<Args[K]>;
```

Reads a value from the run's durable `args` fact.

```ts
t`Write about ${arg("topic")}`
```

#### `result(state, path?)`

```ts
result<S extends keyof Results & string>(state: S): InputRef<Results[S]>;
result<S, P extends Paths<Results[S]>>(state: S, path: P): InputRef<ValueAt<Results[S], P>>;
```

Reads the latest accepted output of an action state or the completed reply array of a `callBatch` state. `state` is an absolute template path. `path` is a dot-path into an action output; `callBatch` arrays deliberately require the whole-result form and explicit `json()` when interpolated.

```ts
t`Sections: ${json(result("plan", "sections"))}`
t`Reviews: ${json(result("reviews"))}` // typed Output[] from callBatch
```

A result producer must dominate its consumer. Re-entering a `callBatch` replaces its result only when that visit's whole batch resolves; partial replies are never exposed. For other loop or back-edge data, pass visit-local data through transition inputs.

#### `input(name, path?)`

```ts
input(name): InputRef<InputValue>;
input(name, path): InputRef<SelectedValue>;
```

Reads the nearest enclosing declaration of a transition input. The name must exist in `Inputs`; the optional dot-path is type-checked.

```ts
input: { feedback: z.string() },
action: agent("writer", { task: t`Apply: ${input("feedback")}` }),
```

The package root also exports an untyped `input(name, path?)` constructor.

#### `event(path?)`

```ts
event(path?: string): EventBindingCst;
```

Binds a target input to the completion event's `output`, or to a dot-path inside `output`. Transition input values may also be any ordinary ref (`result()`, `arg()`, `input()`, `visit()`, `key()`, `item()`, and actor-local refs in actor workflows). Named actor-call reply routes accept the same `{ target, input }` transition objects; actor isolation and local result dominance are validated before execution.

```ts
transitions: {
  BLOCK: {
    target: "revise",
    input: { feedback: event("feedback") },
  },
}
```

`event()` binds the whole `output` value, not the `{ type, output }` envelope. Ref bindings resolve when the transition fires from the selected branch's replay-derived durable state. A missing result or selector fails closed before the target state enters.

```ts
transitions: {
  READY: {
    target: "score",
    input: {
      batch: event("batch"),
      hypothesisId: result("select", "decision.hypothesisId"),
    },
  },
}
```

#### `visit(state?)`

```ts
visit(state?: string): InputRef<number>;
```

Reads the 1-based visit number of the current action state or another action state. The root entry point also exports this untyped constructor.

```ts
t`Revision attempt ${visit()}`
```

#### `artifactOf(state, options?)`

```ts
artifactOf(state, { artifact?, select? }): ArtifactOfCst;
```

Reads a producer's declared artifact. Omit `artifact` only when the producer declares exactly one. `select` is a dot-path into parsed artifact content and requires a declared shape.

```ts
reads: [artifactOf("write", { artifact: "report" })]
```

For an agent action, the runtime provides the selected file/read. For a script environment variable, an unselected artifact resolves to its path; a selected artifact resolves to the serialized selected value. As a leaf of a [`gate()` payload](#gateoptions), `artifactOf()` resolves to the parsed JSON content itself (or the `select`ed value), never to a path; there the producer artifact must declare a shape and `ifMissing` is not allowed. As the [`over` of a map](#map-states), it resolves to the same parsed content under the same rules. With `refs()`, the returned ref carries the artifact's content type (or the selected sub-type) as its value type.

Artifact *content* can enter chart data only where the machine can wait for a runtime read before it writes the fact that records the value:

| Position | `artifactOf()` | Why |
|---|---|---|
| `gate({ payload })` leaves | content | The gate opens after the read; `gate/opened` records the content. |
| `map({ over })` | content | The map spawns after the read; `spawned` records the instances. |
| agent `reads`, script/`tsAction()`/guard `env` | file, or its `select`ed value | The executor receives it at dispatch; it does not become chart data. |
| transition `input` | rejected | Projection binds inputs while it applies the completion fact and recomputes them on replay; no fact would hold the content. |
| `emit()` payloads | rejected | Emits commit atomically with the accepted completion, which must not wait for another read. |
| `notify()` payloads | rejected | The payload is already checked in its own runtime round-trip; the consumer can read the artifact itself. |
| actor placement inputs, messages, and replies | rejected | The machine re-derives them from the projection while it schedules actors, before any fact records them. |
| templates (`` t`...` ``), including task text and keys | rejected | Templates render primitives; pass a file through `reads` or `env`. |

A data position (`emit()`, `notify()`, actor values) reports `ARTIFACT_REF_IN_DATA`; transition inputs and templates report `INVALID_TEMPLATE` or `INVALID_BINDING`. `joinArtifactOf()` is never chart data. To carry a value into a rejected position, return it from an action's `reply` and use `result()`.

#### `joinArtifactOf(state, options?)`

```ts
joinArtifactOf(state, { artifact? }): JoinArtifactOfCst;
```

Collects one artifact from every spawned instance of the map enclosing `state`.
Agent `reads` receive all files. Script `env` receives a JSON array of paths in
the same canonical numeric-then-lexicographic key order as `joinResultOf`. For a
nested map, the consumer must remain inside every enclosing outer-map scope.

```ts
env: { CHAPTER_FILES: joinArtifactOf("chapters.write", { artifact: "chapter" }) }
```

#### `joinResultOf(state, options?)`

```ts
joinResultOf(state, { path? }): JoinResultOfCst;
```

Collects the declared result, or one selected result field, from every spawned
instance of the map enclosing `state`. Script and imported-action `env` receive
a JSON array in canonical spawn-key order. Non-negative integer keys sort
numerically before other keys; remaining keys sort lexicographically. This
ordering is identical for live records and PostgreSQL JSONB replay. The
producing action must declare `reply`, and the map must dominate the consumer
just like other result reads. The consumer must run after leaving the joined
innermost map (normally via its `onDone` target), never inside an individual map
occurrence. For nested maps, it must remain inside every enclosing outer-map
instance scope so the joined occurrence is unambiguous.

```ts
env: { SAMPLES: joinResultOf("samples.sample") }
```

`joinResultOf` changes only effect-boundary interpolation. It writes no new
durable fact: replay reconstructs the same array from spawn facts and accepted
action results, so the durable log contract and TLA+ transition system are
unchanged.

#### `key(map)` and `item(map, path?)`

```ts
key<M extends keyof Maps & string>(map: M): InputRef<string>;
item<M extends keyof Maps & string>(map: M): InputRef<Maps[M]>;
item<M, P extends Paths<Maps[M]>>(map: M, path: P): InputRef<ValueAt<Maps[M], P>>;
```

Read the key and spawn-pinned item of the current instance of the named map.

```ts
t`Process ${key("chapters")}: ${item("chapters", "title")}`
```

### Exported type utilities

```ts
type Paths<T> = /* valid object dot-paths */;
type ValueAt<T, P extends string> = /* value selected by P */;
type ArgsOf<C> = /* run arguments inferred from chart argument schemas */;
type InputsOf<C> = /* input registry inferred from chart type C */;
type EmitsOf<C> = /* emit event name → declared payload type */;
```

Array indexes are not part of `Paths<T>`. Select the array as a value and use `json()` when embedding it.

## Templates

### `` t`...` ``

```ts
function t(
  strings: TemplateStringsArray,
  ...values: (InputRef<string | number | boolean> | string | number | boolean)[]
): TemplateCst;
```

Templates are plain data. Static primitives are folded into the string. Refs are resolved immediately before an action is dispatched.

```ts
t`Prepare these sections for ${arg("topic")}: ${json(result("plan", "sections"))}`
```

A ref resolving to an object or array must be wrapped in `json()`.

### `json(ref)`

```ts
function json<V>(ref: InputRef<V>): InputRef<string>;
```

Marks a value for JSON serialization inside a template.

```ts
t`Plan JSON: ${json(result("plan"))}`
```

Without `json()`, a non-primitive value is a type error with typed refs and a runtime error if it reaches rendering.

### `Templatable`

```ts
type Templatable = string | TemplateCst;
```

Every `Templatable` field accepts either a plain string or `t` template.

## Action states

```ts
type ActionStateCst = {
  kind: "state";
  action: AgentActionCst | ScriptActionCst | ImportedActionCst | UserActionCst | GateActionCst;
  emit?: readonly EmitCst[];
  input?: Record<string, z.ZodType>;
  transitions?: TransitionMapCst;
  after?: { delayMs: number; target: string };
  validate?: GuardRef;
  onReject?: "resume" | "restart";
  onReenter?: "restart" | ReturnType<typeof resume>;
  retries?: number;
};
```

| Field | Meaning |
|---|---|
| `action` | Work dispatched on entry, or a journal-native `user()`/`gate()` interaction. |
| `emit` | Ordered domain-event declarations appended only when the completion is accepted. |
| `input` | Zod schemas for visit-local transition inputs. Incoming bindings may select the event output or resolve ordinary refs. |
| `transitions` | Completion-event routes. |
| `after` | Deadline while the action is running. The target is a sibling. |
| `validate` | Acceptance guard for non-`FAILED` completion claims. |
| `onReject` | Continue the current action session or start the action again after rejection. Default: `"resume"`. |
| `onReenter` | Policy for a later visit. `resume()` is meaningful only where the runtime can identify and reuse an agent session. |
| `retries` | Number of rejected rounds allowed. The next rejection records global failure intent and terminalizes the run. Omitted means unbounded. Requires `validate`. |

`FAILED` is reserved global fail-fast and is not a routable transition. An executor `FAILED`, protocol/schema failure, or exhausted validation budget writes durable failure intent, blocks successors, terminalizes immediately, and emits best-effort runtime cancellation for pending actions. Use ordinary events, named actor replies, or an explicit `failed()` terminal for authored business outcomes.

### `emit(options)`

```ts
type EmitCst = {
  event: string;
  payload: ValueExpr;
  schema?: z.ZodType;
};

function emit<const O extends EmitCst>(
  options: O & Record<Exclude<keyof O, keyof EmitCst>, never>,
): O;
```

Use `emit()` entries on an action state to publish typed domain facts from an accepted outcome:

```ts
publish: {
  kind: "state",
  action: agent("publisher", { reply: z.object({ id: z.string() }) }),
  emit: [emit({
    event: "ARTICLE_PUBLISHED",
    payload: { id: result("publish", "id") },
    schema: z.object({ id: z.string() }),
  })],
  transitions: { DONE: "complete" },
},
```

`event` must be a non-empty non-reserved event name. `payload` uses the ordinary value/ref expression language; unlike templates, a ref may resolve to a structured JSON value. Optional `schema` is a declarative contract for consumers, `EmitsOf<C>` typing, and inspector UI. It is normalized exactly like a reply schema (including exact runtime-contract metadata), but the machine does not validate emitted payloads against it and the schema is not stored in the journal. Unknown declaration fields are rejected. Emits are written in declaration order in the same append as the accepted `state_action/complete`, positive `state_action/validated`, or interaction resolution. Rejected validation claims and `FAILED` outcomes append no emit records. Emit records contain only the action identity, event, resolved JSON payload, and standard journal coordinates, and are inert facts that do not route the chart or create executor work.

A state may read its own accepted completion with `result("publish", ...)` in an emit payload. That result is available at the acceptance boundary before the successor is entered. `EmitsOf<typeof chart>` maps declared event names to their inferred schema payloads; events without `schema` map to `unknown`.

### `agent(name, options?)`

```ts
function agent(name: string, options?: {
  task?: Templatable;
  artifacts?: Record<string, Templatable | ArtifactCst>;
  reads?: readonly (Templatable | ArtifactOfCst | JoinArtifactOfCst)[];
  model?: string;
  thinking?: string;
  tools?: readonly string[];
  reply?: z.ZodType;
  onFail?: RecoveryPolicyCst;
  validation?: {
    guard: GuardRef;
    onFail?: RecoveryPolicyCst;
  };
  reentry?: "restart" | { resume: Templatable };
}): AgentActionCst;
```

`name` must resolve to a concrete agent definition in the host. Missing definitions are execution errors.

```ts
const Plan = z.object({ sections: z.array(z.string()) });

action: agent("planner", {
  task: t`Plan a report about ${arg("topic")}`,
  reply: Plan,
}),
transitions: { PLANNED: "write" },
```

`reentry` applies when the containing state is entered again. Inside a `map`, `{ resume }` covers only visits within the current spawn of every enclosing map; a new spawn starts fresh unless a map declares `onReenter`. `"restart"` always starts fresh and overrides a map's `onReenter`.

`reply` validates the completion event's `output`; it is for small routing data. Put large deliverables in artifacts.

### Exact runtime contracts

Use `contract(id, version, schema)` when a reply or artifact must execute the original Zod value at runtime:

```ts
const Reply = contract("planner-reply", "1", z.object({
  approved: z.boolean(),
}).superRefine(async (value, ctx) => {
  if (!value.approved) ctx.addIssue({ code: "custom", message: "approval required" });
}));
```

The helper returns the same Zod value, so `z.infer<typeof Reply>` remains available. Normalization stores only JSON Schema and `runtimeContract: { id, version }` in the serializable AST; the original schema is retained in a parsed chart's in-memory registry. Runtime paths use async exact validation and fail closed if that registry is not threaded into the runtime. Unmarked Zod schemas retain the JSON Schema fallback behavior.

State and map inputs are replay-derived synchronously, so exact runtime contracts are rejected there; use ordinary Zod input schemas. Runtime contracts validate the supplied value but do not replace it with Zod defaulted or transformed output.

### `script(command, args?, options?)`

```ts
function script(command: string, args?: readonly string[], options?: {
  env?: Record<string, Templatable | ArtifactOfCst | JoinArtifactOfCst>;
  artifacts?: Record<string, Templatable | ArtifactCst>;
  reply?: z.ZodType;
}): ScriptActionCst;
```

`command` and `args` are static. Dynamic values belong in `env`.

```ts
action: script("node", ["scripts/render.mjs"], {
  env: {
    TOPIC: t`${arg("topic")}`,
    PLAN: t`${json(result("plan"))}`,
  },
  artifacts: { report: artifact("out/report.json", ReportFile) },
  reply: z.object({ bytes: z.number().int().nonnegative() }),
}),
```

On success, a script should print a JSON completion envelope as its last non-empty stdout line:

```json
{"type":"DONE","output":{"bytes":1234}}
```

If exactly one non-`FAILED` event is reachable, exit code 0 may omit the envelope. With multiple possible events, the envelope is required. A non-zero exit becomes `FAILED`.

The same `script(command, args, { env, artifacts, reply })` value can be used as a validation guard. Guard scripts use the same env renderer and artifact/reply validation as script actions. Guard reply output is validation-only and is not stored as the action result; guard-produced artifacts become downstream-declarable artifacts of the containing state. Stdin remains the plain ChartEvent; no guard-only artifacts field or TypeScript context artifacts are injected. Missing or invalid reads reject closed.

### `tsAction(module, exportName, options?)`

```ts
function tsAction(module: string, exportName: string, options?: {
  env?: Record<string, Templatable | ArtifactOfCst | JoinArtifactOfCst>;
  artifacts?: Record<string, Templatable | ArtifactCst>;
  reply?: z.ZodType;
}): ImportedActionCst;
```

Declares a trusted function action without placing a closure in chart data. The normalized action kind and UID action are both `"tsImport"`; source rendering emits `tsAction(...)` in action position and `tsImport(...)` only for guards.

```ts
action: tsAction("./actions/score.mjs", "scoreCandidate", {
  env: { CANDIDATE: t`${json(input("candidate"))}` },
  artifacts: { reward: artifact("artifacts/reward.json", Reward) },
  reply: z.object({ reward: z.number() }),
}),
```

Relative modules resolve from the chart directory. The named export is invoked as `fn(params, context)` and must return an explicit `{ type, output? }` or `{ type: "FAILED", error }` event; there is no implicit single-event completion rule. Rendered env entries become `params`. `context` contains resolved visit input, allowed events, action identity, absolute chart/work/project directories, absolute artifact paths, an `AbortSignal`, and optional validation-attempt metadata. Returned events, replies, and artifacts share script completion validation and artifact pinning.

This executes in the runner process. Cancellation suppresses late results and never waits for the function promise, but it cannot terminate CPU work or undo side effects. See [Recovery and safety](../safety.md#in-process-function-actions).

### `user(options)`

```ts
function user(options: {
  prompt: Templatable;
  options?: readonly string[];
  reply?: z.ZodType;
}): UserActionCst;
```

Declares a durable host-mediated input gate. `prompt` is rendered when the action phase begins, and `options` supplies the choices shown by the host. Allowed response events still come from the action's reachable transitions; when options represent routing choices, use the transition event names as in the example below. `FAILED` is reserved and cannot be a user option or human response.

```ts
action: user({
  prompt: "Approve the report?",
  options: ["APPROVED", "BLOCK"],
  reply: z.object({ feedback: z.string().optional() }),
}),
transitions: {
  APPROVED: "publish",
  BLOCK: "revise",
},
```

Each reached user phase receives a durable numeric `seqId`. The public coordinate is exactly `(runId, branchId, seqId)`; internal runtime callback ids are not part of the response contract. A host presents one owned gate at a time and commits an explicit envelope:

```json
{"runId":"review-20260723-120000","branchId":"main","seqId":14,"event":"BLOCK","output":{"feedback":"Clarify the risks."}}
```

The event must be an allowed non-`FAILED` event, and `output` must satisfy `reply` when a schema is declared. An invalid claim is rejected without consuming the interaction so the human can retry. An identical committed retry is idempotent; a different retry conflicts. Timeouts and cancellation still participate in normal machine ordering: whichever completion wins closes the phase, and later duplicate responses cannot resume it.

The detached runner remains alive while waiting, and only the branch containing the journal-open interaction blocks. Other `parallel` regions and admitted `map` instances continue. Pi and Claude Code route live answers through the owning runner control API; only a stopped run opens the serialized writer temporarily. Custom hosts use the same high-level response API and never open a second writer for a live run.

### `gate(options)`

```ts
function gate(options: {
  event: string;
  payload: GatePayloadExpr; // ValueExpr whose leaves may also be artifactOf()
  reply?: z.ZodType;
}): GateActionCst;
```

Declares a durable interaction intended for a host application rather than a human prompt:

```ts
select: {
  kind: "state",
  action: gate({
    event: "SELECT_ARTICLE",
    payload: { candidates: result("search", "articles") },
    reply: z.object({ articleId: z.string() }),
  }),
  transitions: { SELECTED: "publish", CANCELLED: "done" },
},
```

The machine renders `event`, `payload`, `reply`, action identity, phase identity, and state input into `gate/opened`, then waits without dispatching an executor. Allowed response events remain chart transitions and are derived from the selected AST during admission and replay. A host resolves the opened record through the same runner-controller and offline interaction APIs used for `user()`; an accepted answer writes `gate/resolved` and completes the action. `prompt` and `options` are intentionally invalid on `gate()` because a gate is an application contract, not a human presentation model.

A payload leaf may be `artifactOf(state, { artifact?, select? })`. The gate then carries the producer's accepted artifact content straight to the host, without an adapter action that reads the file:

```ts
admit: {
  kind: "state",
  action: gate({
    event: "dedup.requested",
    payload: {
      batch: artifactOf("generate", { artifact: "batch" }),        // whole parsed JSON content
      candidates: artifactOf("generate", { artifact: "batch", select: "candidates" }),
      parentHypothesisId: input("parentHypothesisId"),
    },
  }),
  transitions: { ADMITTED: "route", REJECTED: "done" },
},
```

The leaf is read from the producer's accepted snapshot pin (only `validated(true)` completions of guarded actions are accepted), never from the live workspace file. Because the machine performs no filesystem I/O, a gate with artifact leaves opens in two steps: the machine resolves each leaf to its pin, the runtime reads the pinned bytes from the run's artifact store, validates them against the declared shape, applies `select`, and the machine then appends `gate/opened` with the content substituted and a `payloadArtifacts` map recording which pin each leaf came from. Authoring requires the same producer checks as other artifact reads (declared, unambiguous, dominating, actor-local inside actors) plus a declared shape and a `select` path that exists in it. A producer without an accepted pin (for example a runtime without an artifact store), missing or corrupt bytes, or content that no longer matches the shape fail closed: the gate is not opened and the run fails.

Gate coordinates are `(runId, branchId, seqId)`, where `seqId` is the opened record. Allowed event, reply-schema, stale-head, idempotency, conflict, rewind, and sole-writer rules are identical to user interactions. Human interaction scanners and request/receipt files include only `user()` records; hosts discover and resolve `gate()` records through projection, targeted lookup, or controller APIs.

## Transitions and inputs

```ts
type TransitionMapCst = Record<
  string,
  string | {
    target: string;
    input?: Record<string, EventBindingCst | InputRef>;
  }
>;
```

Targets are sibling ids at the level where the transition is declared. Events bubble from the action leaf to its nearest ancestor handler. They are not broadcast between parallel regions.

```ts
review: {
  kind: "state",
  action: agent("reviewer", { reply: z.object({ feedback: z.string() }) }),
  transitions: {
    PASS: "done",
    BLOCK: {
      target: "revise",
      input: { feedback: event("feedback") },
    },
  },
},
revise: {
  kind: "state",
  input: { feedback: z.string() },
  action: agent("writer", { task: t`Fix: ${input("feedback")}` }),
  transitions: { DONE: "review" },
},
```

A required input must be bound by every incoming route that can enter the state. `event()` selects from the firing output; ordinary refs resolve from the firing state's durable ancestry scope using the same resolver as templates. Missing refs fail before target entry. A Zod default supplies an unbound value:

```ts
input: { attempt: z.number().int().default(1) }
```

## Artifacts

### `artifact(path, shape?)`

```ts
function artifact(path: Templatable): ArtifactCst;
function artifact(path: Templatable, shape: z.ZodType): ArtifactCst;
```

Declares a named deliverable under an agent or script action.

```ts
artifacts: {
  report: artifact(t`out/${arg("topic")}.json`, ReportFile),
}
```

A shape means the file contains JSON matching the Zod schema. Without a shape, the runtime only requires a readable file. Artifact paths are resolved from the run working directory; the generic runtime rejects paths escaping that directory.

### Borrow an existing artifact

The second `artifact()` form binds an already accepted artifact to this action:

```ts
artifacts: {
  labnotes: artifact({
    from: "score",
    artifact: "labnotes", // optional only when the source has exactly one artifact
    rollback: true,
    ifMissing: "empty",
  }),
}
```

`from` selects the **last accepted completion** of that concrete state occurrence
in the selected branch ancestry. Path and schema come from its declaration; bytes
come from that completion's recorded snapshot, not the current writer of the path.
For map/actor scopes the same occurrence rules as `artifactOf()` apply. Cyclic,
unknown, ambiguous, and cross-map source declarations are rejected.

A borrowed artifact is a working copy at its saved authored path, not a new request
for an agent to write that file. It adds no automatic Deliverables instruction.
Scripts/functions receive its path in the existing artifacts context, as for other
bound files. Ordinary `read`, `grep` and filesystem operations remain unchanged;
this is not an OS security sandbox or a read-only capability.

`rollback: true` records, at invoke, the path's latest **accepted** revision in this
branch (or that it has none), supplies the selected snapshot, then materializes that
accepted revision from CAS — or removes the file when there was none — after accepted
completion, failure, cancellation, or disposal. Unaccepted workspace edits to the path
made before the action are not preserved. A missing or corrupt restore revision fails
closed, like a missing or corrupt source. Rejected guard claims keep their working view
for the existing correction loop. Temporary edits are **not snapshotted into CAS**,
not accepted as a new branch revision, and not included among completion outputs.
Rollback bindings are inputs only: they do not appear in the consuming action's
accepted output index and cannot be read back as its produced artifacts.
Other declared output files are still validated and saved normally. Without
rollback the resulting working file is accepted like an ordinary output.

Concurrent actions may hold the same path when their `rollback: true` bindings select
the same snapshot and return to the same accepted revision, as parallel map instances
borrowing one producer do. They share a single mounted file: it is restored when the last
holder finishes, an edit by one holder is visible to the others, and a restarted session
does not get a fresh copy while another holder remains. Any other overlapping access to a
temporarily borrowed path is rejected; serialize conflicting actions in the chart. Cancellation cleanup finishes before that path can be reused.
Trusted in-process functions must honor cancellation: Hyperchart cannot stop an
ignored AbortSignal from causing later filesystem side effects.

`ifMissing: "empty"` is explicit initialization for a producer that has **never
completed**: provide a zero-byte file. Without it, a missing completion is an error.
It does not hide a missing/corrupt CAS object or a completed-but-unpinned output.
An empty input is not synthesized JSON data; JSON selection still requires valid JSON.
Read refs support the same initial-empty policy:

```ts
env: {
  NOTES: artifactOf("score", { artifact: "labnotes", ifMissing: "empty" }),
}
```

`artifactOf()` and `joinArtifactOf()` now expose accepted producer snapshots as
stable CAS input paths instead of restoring the branch's latest path pin over the
working file. Joined versions belong to the recorded map instances. A join requires
each selected producer to have completed; do not use it as a path-only listing of
unfinished workers. JSON `select` validates/reads the same selected snapshot.
CAS inputs must be treated as immutable; borrow through `artifacts` when a mutable
working copy is required. Raw string reads keep their existing workspace behavior.

The normalized read carries a producer-revision semantic marker. Older invocation
definitions are detected by replay as stale rather than silently reinterpreted.
The journal fact types are unchanged; replay derives a latest-per-state version
index and per-invocation bindings. Disposable checkpoints use projector version 8.


A validation guard returns only a verdict, but a script guard supports the complete script option surface: `env`, `artifacts`, and `reply`. Its `reply` validates the guard script's optional completion-envelope output and is not stored as the containing action's result. Guard artifacts are validated after exit and become declared artifacts of the containing action state for downstream `artifactOf()`/Files references; duplicate names with action artifacts are rejected. Env values use the same args/results/input/map-item/key/visit renderer as script actions. `artifactOf()` values without a selector become paths; selected values are read, shape-validated, and serialized exactly like script-action env. A guard may read the validated action's own artifact because that file exists before the verdict. `joinArtifactOf()` becomes a JSON array of rendered paths. Missing or invalid reads reject closed. Values are resolved only while validation is pending, never placed in stdin/context or durable facts.

## Compound states

```ts
function compound(options: {
  initial: string;
  states: Record<string, StateCst>;
  transitions?: TransitionMapCst;
  onDone?: string;
  after?: AfterCst;
}): CompoundStateCst;
```

A compound has one active child. It must contain a direct final child. Outside a parallel region it must route completion through `onDone`.

Optional `after: { delayMs, target }` adds a scope deadline to the compound state (`delayMs` must be a positive integer and `target` must be a sibling of the compound). The timer starts on compound entry, survives internal child transitions and loops without resetting, and is cancelled whenever the compound exits. Firing transitions to `target` and cancels all active descendant work. `after` is not allowed on parallel regions (direct children of `parallel`), `parallel`, `map`, `final`, or messaging states.

```ts
pipeline: compound({
  initial: "work",
  states: {
    work: {
      kind: "state",
      action: script("node", ["scripts/work.mjs"]),
      transitions: { DONE: "finished" },
    },
    finished: final(),
  },
  onDone: "publish",
}),
```

A transition declared on the compound catches events left unhandled by descendants.

## Parallel states

```ts
function parallel(options: {
  states: Record<string, CompoundStateCst>;
  transitions?: TransitionMapCst;
  onDone?: string;
}): ParallelStateCst;
```

Every child is a region entered concurrently. A region is authored with `compound()` but must not declare `onDone`; reaching its direct final child marks that region complete. The parallel exits through its own `onDone` after all regions complete.

```ts
fanout: parallel({
  states: {
    facts: compound({
      initial: "collect",
      states: {
        collect: {
          kind: "state",
          action: agent("fact-finder"),
          transitions: { DONE: "ready" },
        },
        ready: final(),
      },
    }),
    outline: compound({
      initial: "draft",
      states: {
        draft: {
          kind: "state",
          action: agent("outliner"),
          transitions: { DONE: "ready" },
        },
        ready: final(),
      },
    }),
  },
  onDone: "merge",
}),
```

A transition handled at the parallel level exits all regions and cancels abandoned work.

## Map states

```ts
function map(options: {
  input?: Record<string, z.ZodType>;
  over: InputRef | ArtifactOfCst;
  concurrency?: number;
  onReenter?: OnReenterCst;
  initial: string;
  states: Record<string, StateCst>;
  transitions?: TransitionMapCst;
  onDone?: string;
}): MapStateCst;
```

`over` must resolve to an array or object. Arrays use stringified indexes as keys. Object keys must match `[A-Za-z0-9_-]+`. The runtime writes a `spawned` fact containing the keys and items; replay never re-resolves that generation.

`over` may be `artifactOf(state, { artifact?, select? })`. The map then fans out over the producer's accepted JSON content, or its `select`ed value, without returning the collection through a `reply`:

```ts
generate: {
  kind: "state",
  action: agent("generator", { artifacts: { batch: artifact("batch.json", Batch) } }),
  transitions: { GENERATED: "screen" },
},
screen: map({
  over: artifactOf("generate", { artifact: "batch", select: "candidates" }),
  // ...
}),
```

With `refs()`, the item type in the `Maps` registry is checked against the element type of the selected content, so `item("screen", "id")` is typed from the artifact shape. The producer must dominate the map and declare the artifact with a shape, `select` must exist in that shape, and `ifMissing` is not allowed. The content is read once per map visit from the accepted snapshot pin, never from the live workspace file. A missing pin, missing or corrupt bytes, or content that does not match the shape fail closed: nothing is spawned and the run fails.

```ts
const Item = z.object({ title: z.string() });
const ItemFile = z.object({ title: z.string(), text: z.string() });

type Args = { items: z.infer<typeof Item>[] };
type Results = Record<never, never>;
type Files = { "items.write": { item: z.infer<typeof ItemFile> } };
type Maps = { items: z.infer<typeof Item> };

const { chart, arg, key, item, joinArtifactOf } = refs<
  Args,
  Results,
  Files,
  Maps
>();

const definition = chart({
  kind: "chart",
  id: "map-example",
  initial: "items",
  states: {
    items: map({
      over: arg("items"),
      concurrency: 4,
      initial: "write",
      states: {
        write: {
          kind: "state",
          action: agent("writer", {
            task: t`Write ${key("items")}: ${item("items", "title")}`,
            artifacts: {
              item: artifact(t`out/${key("items")}.json`, ItemFile),
            },
          }),
          transitions: { DONE: "done" },
        },
        done: final(),
      },
      onDone: "merge",
    }),
    merge: {
      kind: "state",
      action: script("node", ["scripts/merge.mjs"], {
        env: { ITEM_FILES: joinArtifactOf("items.write") },
      }),
      transitions: { DONE: "done" },
    },
    done: final(),
  },
});
```

See [`examples/deck-director.chart.ts`](../../examples/deck-director.chart.ts) for a larger checked-in map and fan-in.

`concurrency` limits active invocations, not the durable spawn set.

## Validation

### `tsImport(module, exportName, options?)`

```ts
function tsImport(
  module: string,
  exportName: string,
  options?: { env?: Record<string, Templatable | ArtifactOfCst | JoinArtifactOfCst | JoinResultOfCst> },
): GuardRef;
```

The export receives `(event, context, invocation?)`, where `invocation.env`
contains rendered environment values, and returns:

```ts
type GuardOutcome = boolean | { ok: false; reason: string };
```

Relative modules resolve from the chart directory. Imported guards intentionally
do not declare artifacts or reply schemas; use a script guard when those output
checks are required.

```ts
validate: tsImport("./validators/report.ts", "acceptReport", {
  env: { EXPECTED: t`${arg("expected")}` },
})
```

### Script guard

```ts
validate: script("node", ["validators/report.mjs"], {
  env: {
    RESULT: t`${result("draft", "path")}`,
    REPORT: artifactOf("draft", { select: "approved" }),
    ALL_REPORTS: joinArtifactOf("map.review"),
    VISIT: t`${visit()}`,
  },
  artifacts: { diagnostic: artifact("out/diagnostic.json", DiagnosticFile) },
  reply: z.object({ approved: z.boolean() }),
})
```

Guard env, artifacts, reply parsing, schema checks, and process execution use the exact same helpers as script actions. A declared reply validates the guard completion envelope but is not stored as the action result; declared guard artifacts are checked after exit and become downstream artifacts of the containing state. The event is written unchanged as plain `ChartEvent` JSON to stdin (no special `artifacts` field). Exit 0 accepts only after optional reply/artifact checks pass. A non-zero exit rejects; stderr becomes the rejection reason.

### Rejection and retries

```ts
validate: tsImport("./validators/report.ts", "acceptReport"),
onReject: "resume",
retries: 2,
transitions: {
  DONE: "done",
},
```

Accepted verdicts are durable facts and are not re-run during replay. A changed guard is reported by `explainReplay()` as stale provenance.

## Re-entry

### `resume(message)`

```ts
function resume(message: Templatable): OnReenterCst;
```

Use in `onReenter` to request reuse of an existing agent session on a later visit:

```ts
onReenter: resume(t`Re-entered on visit ${visit()}; continue with the updated context.`)
```

`"restart"` requests a fresh invocation. Session reuse is runtime-dependent. The current contract does not define general identity for partially re-entered map or parallel work; do not assume arbitrary worker-session reuse.

## Zod schemas

`z` is re-exported from the package:

```ts
import { z } from "@surprisal/hyperchart";
```

Zod values are accepted in:

- action `reply`;
- state and map `input`;
- artifact `shape`;
- user-action `reply`.

Normalization converts Zod to plain JSON Schema in the AST. Runtime validation uses that normalized schema.

## Normalization diagnostics

`normalizeChartConfig()` returns diagnostics instead of throwing. Common codes include:

| Code | Meaning |
|---|---|
| `INVALID_CHART_KIND` | Root `kind` is not `"chart"`. |
| `INVALID_CHART_ID` | Chart id is missing or empty. |
| `INVALID_CHART_ARGS` | Chart argument metadata is not an object. |
| `INVALID_CHART_ARGUMENT` | An argument name, metadata field, description, default, or schema/default pairing is invalid. |
| `INVALID_STATE_ID` | State id uses a reserved character. |
| `UNKNOWN_INITIAL_STATE` | `initial` does not name a child. |
| `MISSING_ACTION` | An action state has no action. |
| `MISSING_FINAL` | A compound, region, or map has no direct final child. |
| `MISSING_ON_DONE` | A completable container has no exit target. |
| `UNKNOWN_TRANSITION_TARGET` | Transition target is not a sibling at its declaration level. |
| `UNKNOWN_ON_DONE_TARGET` | `onDone` target does not exist. |
| `INVALID_AFTER` | `after` is malformed, `delayMs` is not a positive integer, or `target` is empty. |
| `UNKNOWN_AFTER_TARGET` | `after.target` is not a sibling at its declaration level. |
| `UNSUPPORTED_AFTER` | `after` was declared on a state kind that does not support deadlines (`parallel`, `map`, parallel regions, `final`, messaging states). |
| `UNKNOWN_INPUT_RESULT` | `result()` does not name an action state. |
| `NON_DOMINATED_REF` | A result or artifact producer does not dominate its consumer. |
| `UNKNOWN_INPUT` | `input()` has no visible declaration. |
| `MISSING_INPUT` | A required input is not bound on an incoming route. |
| `UNKNOWN_FILE_SOURCE` | `artifactOf()` names a state with no artifacts. |
| `UNKNOWN_ARTIFACT` | The requested artifact name does not exist. |
| `AMBIGUOUS_ARTIFACT` | Artifact name was omitted for a multi-artifact producer. |
| `GATE_ARTIFACT_WITHOUT_SHAPE` | A `gate()` payload `artifactOf()` leaf names an artifact without a declared shape. |
| `MAP_ARTIFACT_WITHOUT_SHAPE` | A map `over: artifactOf()` names an artifact without a declared shape. |
| `UNKNOWN_ARTIFACT_SELECTOR` | An `artifactOf()` in a `gate()` payload or map `over` selects a path that is not in the artifact shape. |
| `INVALID_GATE_PAYLOAD` | A `gate()` payload is missing, or an `artifactOf()` leaf uses `ifMissing`. |
| `INVALID_MAP` | A map has no `over`, an invalid `concurrency`, or an `over: artifactOf()` with `ifMissing`. |
| `ARTIFACT_REF_IN_DATA` | `artifactOf()` was embedded in runtime data other than a `gate()` payload or map `over`, or `joinArtifactOf()` was used in any of them. |
| `INVALID_MAP_REF` | A map-only ref is used outside a valid map scope. |
| `INVALID_VISIT_REF` | `visit()` does not name an action state. |
| `RESERVED_FAILED_TRANSITION` | An authored transition attempts to route global fail-fast `FAILED`. |
| `ON_DONE_CYCLE` | Initial/final/onDone entry cannot settle on an action or final leaf. |
| `INVALID_COMPLETION_REF` / `UNBOUND_COMPLETION_REF` / `UNKNOWN_COMPLETION_REF` | A completion capability is forged, normalized through the wrong chart binding, or names no root declaration. |
| `COMPLETION_REF_IN_DATA` | An authoring-only completion capability entered runtime data. |
| `INVALID_WAIT_FOR_PLACEMENT` / `INVALID_NOTIFY_PLACEMENT` | `waitFor()` is outside root/compound control flow or `notify()` is outside an actor workflow. |
| `COMPLETION_EVENT_MISMATCH` / `RESERVED_COMPLETION_EVENT` | Endpoint and operation events differ or use reserved `FAILED`. |
| `UNUSED_COMPLETION_WAIT` / `UNUSED_COMPLETION_NOTIFY` / `DUPLICATE_COMPLETION_REF_BINDING` | Completion ownership or one-shot usage is ambiguous. |
| `TS_MODULE_LOAD_FAILED` | The chart module could not be loaded. |

Inspect a chart before execution to obtain the complete diagnostics for that definition.

## Complete authoring export inventory

Values:

```text
actor, actorPool, actorInput, call, callBatch, chart, agent, artifact, completion, compound,
contract, emit, event, final, gate, input, json, map, message, messageInput, notify, parallel,
protocol, receive, refs, reply, resume, script, self, send, sendBatch, t, tsAction, tsImport,
user, visit, waitFor, z
```

The argument, result, artifact-read, map-key, and map-item constructors are methods returned by `refs()`.

Authoring types:

```text
ActionStateCst, ActorForwardRef, ActorSelfTarget, AgentActionCst, ArtifactCst, ArtifactOfCst, AfterCst,
ChartArgumentAst, ChartArgumentCst, ChartCst, CompletionContract, CompletionForwardRef, CompoundStateCst, EmitCst,
EventBindingCst, FinalStateCst, GateActionCst, InputRef,
JoinArtifactOfCst, MapStateCst, OnReject, OnReenterCst,
ImportedActionCst, ParallelStateCst, SchemaCst, ScriptActionCst, StateActionCst, StateCst,
TemplateCst, Templatable, TransitionCst, TransitionInputCst, TransitionMapCst,
UserActionCst, ActorsOf, ArgsOf, EmitsOf, GuardOutcome, GuardRef, InputsOf, JsonPrimitive,
JsonValue, Paths, ValueAt
```

### Chart-owned completion endpoints

```ts
const Done = z.object({ ledger: z.string() }).strict();
type Completions = { finished: { event: "FINISHED"; payload: z.infer<typeof Done> } };
const { chart: typedChart, completionRef } =
  refs<Args, Results, Files, Maps, Inputs, Actors, Completions>();
const finished = completionRef("finished");

const definition = typedChart({
  kind: "chart",
  completions: { finished: completion({ event: "FINISHED", schema: Done }) },
  // Actor workflow only:
  // publish: notify({ to: finished, event: "FINISHED", payload: { ledger: "final.json" }, target: "settle" }),
  states: {
    wait: waitFor({ from: finished, event: "FINISHED", target: "done" }),
    done: final(),
  },
});
```

A completion is a root-declared, chart-owned, one-shot durable endpoint. `completionRef(name)` is nominal, authoring-only, owned by one `refs()` binding, and resolved during normalization; it never enters the normalized AST or journal. `notify()` is legal only as an actor workflow state and completes through its generated `NOTIFIED` transition. It validates the resolved payload against the endpoint's exact schema, then atomically appends the notification fact and notify-action completion without waiting for root progress. `waitFor()` is legal only in root or compound sequential control flow. It dispatches no executor effect and atomically claims the retained notification plus completes with the notification payload.

Notify-before-wait is retained. Replay reconstructs both publication and consumption from journal facts. A second notification, a second wait visit, conflicting endpoint/event/schema bindings, forged or cross-chart refs, and reuse after consumption fail closed. Endpoint state is isolated by the ordinary run, branch, actor occurrence, and durable-log ownership boundaries. `FAILED` is reserved. Completions are deliberately not user gates, root actors, symbolic runtime lookups, callbacks, or polling primitives.

### Actor endpoints and messaging

```ts
type Actors = { worker: typeof WorkerProtocol };
const { chart: typedChart, actorRef } =
  refs<Args, Results, Files, Maps, Inputs, Actors>();
const worker = actorRef("worker"); // valid before the declaration exists

const Worker = actor({ input, protocol: WorkerProtocol, initial: "idle", states });
const Pool = actorPool({ concurrency: 4, worker: Worker });
const workers = Pool({ projectId: arg("projectId") });

send({ to: workers, event: "WORK", input: one, target: "next" });
send({ to: worker, event: "WORK", input: one, target: "next" });
sendBatch({ to: workers, event: "WORK", inputs: [one, two], target: "next" });
// Inside the worker actor template only:
sendBatch({ to: self(), event: "WORK", inputs: [one, two], target: "settle" });
call({ to: workers, event: "WORK", input: one, target: "next" });
callBatch({ to: workers, event: "WORK", inputs: result("prepare", "items"), target: "merge" });
```

`actor()` declares a capacity-one event-sourced endpoint. `actorPool()` infers the same input and protocol types from its worker and declares one endpoint with a positive safe-integer `concurrency`; concurrency and the normalized worker definition are durable replay provenance. Placements are static and lexical.

`actorRef(name)` is a typed, authoring-only forward target. `name`, events, and payloads come from the sixth `Actors` protocol registry. The marker is owned by that exact `refs()` instance and becomes usable only when the same instance's `chart()` binds exactly one static actor or pool with that name and protocol. This permits declaration-order-independent actor graphs without a runtime actor lookup. Normalize the exact object returned by that `chart()`; cloning or spreading it afterward intentionally loses the binding identity and is rejected. Normalization resolves the marker to the declaration's durable lexical path, then rejects unknown, duplicate, incompatible, out-of-scope, forged, or cross-chart bindings. An `actorRef()` cannot appear in runtime input data. The normalized AST contains only the static path, so map occurrences, generations, replay, and resume keep the existing identity rules.

`send` and `call` accept exactly one `input`. `sendBatch` and `callBatch` accept `inputs`; literal values are typed as non-empty tuples, while a ref-resolved array is checked non-empty at the runtime boundary. Every item is exact-validated before the single atomic enqueue fact. All four factories address ordinary actors or pools. `callBatch` is available only for a protocol message with one `reply` schema, waits for every item settlement, and exposes typed `Output[]` through `result("batchState")` in authored `batchIndex` order rather than completion order. It never exposes a partial array. Named- or void-reply protocols cannot be used with `callBatch`.

`self()` is a zero-argument symbolic capability available only to actor-local `send` and `sendBatch`. The containing `actor()` checks its event and input against that actor's protocol, and normalization resolves the marker independently for every placement. For an ordinary actor it addresses that actor occurrence; for a pool worker it addresses the shared pool endpoint, so any eligible idle worker may accept the FIFO message. `self()` outside an actor and `call`/`callBatch` to `self()` are rejected.

`receive()` is the only acceptance point. `reply()` validates the inferred current message and returns the worker to its authored receive target. A self-send is queued before the current workflow reaches its required `reply()` and is accepted only after an ordinary actor, or an eligible pool worker, returns to `receive()`. Use `actorInput()` and `messageInput()` for isolated actor-local data. See [Explicit event-sourced actors](../explicit-actors.md).

## Saved artifact revisions

```ts
const { currentVersion, result } = refs<Args, Results>();
```

`currentVersion(path): InputRef<ArtifactVersion>` resolves the latest **accepted**
artifact pin when the ref is resolved. It does not snapshot an uncommitted edit
of the working file. The relative path must identify an artifact
already accepted on the selected branch ancestry; a missing/unpinned artifact is
an error, never an empty file. A pending action rendered again after restart reads
the pin current at that time; this ref does not freeze action-entry state. To save
a particular version, return the reference from a capture action and reuse its
accepted result. Coordinate concurrent updates explicitly, for example through an
actor. Transition-input uses resolve at transition time like other refs.

`ArtifactVersionSchema` and its inferred `ArtifactVersion` type describe the
serializable reference `{ path, hash, size }`. Store it in a schema-checked reply
or input; treat it as a revision reference rather than a live filename.

`artifactVersion(ref): ArtifactVersionCst` accepts an `InputRef<ArtifactVersion>`
and is valid in agent `reads`, script/function `env`, and guard `env`. It resolves
through `ArtifactStore.get(hash)` to the existing verified store object path,
**not** the mutable artifact's original path. No additional workspace copy is made. It requires a run artifact store; missing/corrupt
objects fail rather than falling back to the live file. It does not grant OS-level
read isolation; consumers must treat the shared store object as read-only.

A deterministic action can capture a reference for later actions without plumbing
it through intermediate states:

```ts
capture: {
  kind: "state",
  action: tsAction("./actions.mjs", "capture", {
    env: { VERSION: t`${json(currentVersion("artifacts/notes.md"))}` },
    reply: z.object({ notesVersion: ArtifactVersionSchema }),
  }),
  transitions: { CAPTURED: "generate" },
},
// Later, after other actions have changed artifacts/notes.md:
informed: {
  kind: "state",
  action: agent("observer", {
    reads: [artifactVersion(result("capture", "notesVersion"))],
  }),
  transitions: { DONE: "done" },
},
```

The chart-owned module returns an ordinary completion:

```js
export function capture(params) {
  return {
    type: "CAPTURED",
    output: { notesVersion: JSON.parse(params.VERSION) },
  };
}
```

The capture state must dominate its consumers. Route retries directly back to
`generate` to reuse the capture result; re-enter `capture` only when beginning a
new research cycle. All paths and references remain scoped to the same run store;
a reference is not a cross-run locator.
