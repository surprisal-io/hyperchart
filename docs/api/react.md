# React API

```tsx
import {
  HyperchartInspectorDialog,
  HyperchartPortalProvider,
  HyperchartUiThemeProvider,
  type HyperchartRunInfo,
} from "@surprisal/hyperchart/react";
import "@surprisal/hyperchart/react/styles.css";
```

The React surface ships in the core package; `@surprisal/pi-hyperchart/react` remains as a compatibility re-export.

React is part of `@surprisal/pi-hyperchart`; there is no third package.

## Requirements

The React entry point expects peer dependencies compatible with:

- React 18 or 19;
- React DOM 18 or 19;
- `@xyflow/react` 12;
- ELK.js 0.11;
- `react-syntax-highlighter` 16.

Import only the public stylesheet above. It includes React Flow styles and scopes Tailwind Preflight and component rules under `[data-hyperchart-root]`.

## `HyperchartInspectorDialog`

```tsx
interface HyperchartInspectorDialogProps {
  runs: HyperchartRunInfo[];
  selectedRunId?: string | null;
  onSelectRun?: (runId: string | null) => void;
  onClose: () => void;
  onResume?: (runId: string) => void;
  onAbort?: () => void;
  onSteerSession?: (
    runId: string,
    actionKey: string,
    message: string,
  ) => void | Promise<void>;
  portal?: HyperchartPortalRenderer;
  theme?: HyperchartUiTheme;
}

function HyperchartInspectorDialog(
  props: HyperchartInspectorDialogProps,
): React.ReactElement;
```

Double-clicking a `map`, `parallel` or `compound` node of the Structure canvas opens its scope, as **Open scope** does, and fits the canvas to it.

The dialog owns run selection, graph navigation, state detail selection, responsive layout, and nested full-content dialogs. Its persistent **Action visit history** keeps the graph visible while showing the selected branch's actual invoked actions in ascending durable `invokeSeqId` order. Re-entry and retries remain separate rows; timestamps do not determine ordering. `running`, `done`, `failed`, and `cancelled` visits are labelled **In progress**, **Completed**, **Failed**, and **Cancelled** (including timeout or scope-exit reasons). Pending, waiting, skipped, and not-yet-visited states remain in the separate **State context—not visit history** disclosure and are never fabricated as visits. The latest bounded record window loads first from the exact `historySnapshot`; **Older** and **Newer** retain explicit partial-window navigation. Selecting a visit reveals its graph state when represented and opens the exact invocation's lazy Runtime details. Concrete historical paths without a current graph node remain visible and are labelled accordingly. Without a history data source, the panel uses embedded visit snapshots when available and otherwise reports that visit history is unavailable rather than claiming zero visits. On mobile the history is a collapsed disclosure above state details.

The chronology requests `readRecords({ includeActionVisits: true })`. The data source enriches only invocation records in that bounded record page with authoritative semantic `actionVisit` details, using one snapshot replay for the batch instead of one full-prefix scan per state. `originBranchId` remains attached to inherited invocations so transcript lookup can resolve an ancestor session while still proving that the invocation belongs to the selected branch ancestry. Live overview updates keep open history pinned to its current snapshot and preserve Execution viewport; **Refresh history** adopts latest received snapshot explicitly.

State Details shows the effective agent `onFail` policy separately from a validation guard override. Actor artifact reads link to their local producer. Transition tooltips show map item types, the source type inside `json(...)`, artifact revisions, and the matching protocol reply for `event()` on a `call` route.

The runtime adapter marks actor `user` and `gate` actions as waiting. A pool's `$worker` state combines visits, messages and issues across worker slots within one occurrence and generation; a failure in any slot marks the corresponding state failed. Resolved calls, batch calls and fired `after` timers count toward final and compound completion even when `onDone` immediately exits the scope.

Actor mailbox details show the latest generation's current and queued messages first; `Show history` reveals every actor generation as a separate instance section with its own processed messages, so re-entry never flattens distinct mailboxes into one list. Actor-internal agent, script, user, receive, reply, send, and call Runtime sections use the same latest-instance-first presentation: the current generation is visible immediately, previous generations stay behind `Show history`, and each generation label links back to the parent actor node. Runtime details for `send` and `call` label each visit with the concrete target's logical actor path and generation; the message id remains a separate message identity. Final-state details expose the normalized complete/failed outcome and terminal-notification parameters. Notification prompts use the shared rich interpolation renderer; attached artifacts retain producer provenance, type tooltips, and click-to-contract navigation. A transition that binds several target inputs renders one TypeScript object type for the complete target input contract, followed by the authored binding object, rather than repeating one schema card per field. Script command templates and environment values use the same interpolation renderer and type tooltips as prompts: `input()`, `result()`, `visit()`, `key()`, and `json(...)` remain typed and navigable instead of becoming plain code text. Imported function actions remain a distinct `tsImport` state kind: details show the `tsAction` module/export identity and declared params, graph cards use their own kind styling, and runtime visit rows show the resolved function identity, params, and artifact paths. The selected state's run-specific `Runtime` section keeps a latest-session card from `state.session` and adds an independent `View session` control to every `visitHistory` entry that has its own `visit.session`; live latest sessions expand `Runtime` by default. Visit rows are compact timeline disclosures: status, completion event, duration, emit count, and a differing origin branch stay scannable in the header, while accepted reply JSON, ordered emitted facts, inputs, artifact pins, and invocation provenance remain in the expanded detail. This preserves every visit's transcript instead of making repeated visits point at the newest session. Agent cards show declared definition metadata (`role`, `toolset`, fallbacks) and resolved host configuration (`resolvedModel`, `resolvedTools`) but no session controls, so reusing one agent across states or runs cannot make its operational transcript look like static configuration. `View session` opens a compact transcript with its role/model/thinking/toolset/tool launch plan, completed reasoning, throttled live reasoning/text, and current-tool activity. Completed reasoning and tool/read entries start collapsed with a two-line preview and an ellipsis when content is hidden; user and assistant messages stay fully visible, as do currently streaming blocks. Each tool call and its result render as one lifecycle card with loading, complete, or error status. The session dialog grows with its transcript up to its viewport cap rather than reserving a fixed empty height; once assistant text or a tool starts, the preceding live reasoning becomes a normal collapsible reasoning block. Supplying `onSteerSession` enables its steering composer; the host must deliver the message to the matching live session. Historical sessions remain read-only because their status is not live. The component does not fetch data or mutate runs itself. The exported component is memoized; hosts should preserve `runs` and callback references when a poll produces no semantic change so shallow equality can skip the inspector subtree.

```tsx
import { useEffect, useState } from "react";
import type {
  HyperchartHostAdapter,
  HyperchartRunInfo,
} from "@surprisal/hyperchart/host";

function RunInspector({
  host,
  cwd,
  selectedRunId,
  onClose,
}: {
  host: HyperchartHostAdapter;
  cwd: string;
  selectedRunId: string | null; // non-null only while the inspector is open
  onClose: () => void;
}) {
  const [inspectorOverview, setInspectorOverview] =
    useState<HyperchartRunOverview>();

  useEffect(() => {
    setInspectorOverview(undefined);
    if (selectedRunId === null) return;

    let cancelled = false;
    void host.readRunOverview(cwd, selectedRunId).then((overview) => {
      if (!cancelled) setInspectorOverview(overview);
    });
    return () => {
      cancelled = true;
    };
  }, [host, cwd, selectedRunId]);

  if (selectedRunId === null || inspectorOverview === undefined) return null;
  return (
    <HyperchartInspectorDialog
      runs={[inspectorOverview.run]}
      selectedRunId={selectedRunId}
      onClose={() => {
        setInspectorOverview(undefined);
        onClose();
      }}
      portal={(children) => createPortal(children, document.body)}
      theme={{ resolved: "light" }}
    />
  );
}
```

Keep the bounded `HyperchartRunOverview` in inspector-local state as above and provide the same host as the inspector history data source. Do not pass `readSessionSnapshot().runs` summaries to the inspector; load the overview only after it opens and discard it on close.

Historical `HyperchartRunInfo` values are treated as immutable snapshots. While the modal inspector is open, the public stylesheet pauses CSS animations in sibling application roots under `body`; visible animations inside the inspector continue normally.

## `HyperchartInspectorSidePanel`

```tsx
interface HyperchartInspectorSidePanelProps {
  run: HyperchartRunInfo;
  selectedStateId?: string | null;
  onClearSelection?: () => void;
  onOpenScope?: (stateId: string) => void;
  onNavigateToState?: (stateId: string) => void;
  onSteerSession?: (
    actionKey: string,
    message: string,
  ) => void | Promise<void>;
  className?: string;
  definitionSource?: string;
}

function HyperchartInspectorSidePanel(
  props: HyperchartInspectorSidePanelProps,
): React.ReactElement;
```

Renders run overview or one selected state's full details without the outer dialog or graph. `Agents in scope` keeps first state for each unique `state.agent` name, preserving source order across map and parallel instances. Compound selections omit aggregated descendant `Contracts in scope`; selecting an action state still shows its own contracts. Agent reads are presented compactly as `producer → artifact` with the rendered path as secondary text. A single `artifactOf()` read uses the archive icon; a `joinArtifactOf()` fan-in uses the stacked-artifacts icon for both its authored contract and every expanded runtime file. Hovering anywhere on an artifact-backed read exposes the TypeScript-shaped contract, hovering only its icon identifies it as an artifact or joined artifact, and activating the read reveals, scrolls to, and highlights the producer artifact under `Contracts in scope`, including on narrow/mobile layouts. Authored and resolved prompts share the same two-line wrapped preview and lazy `Open full` dialog; oversized prompt text is buffered before expansion so the complete value is not mounted initially. Structured refs remain projection metadata used by contextual controls and are not duplicated in a standalone `Refs` section. `definitionSource` overrides generated source for the active view.

## `HyperchartGraphPreview`

```tsx
function HyperchartGraphPreview(props: {
  run: HyperchartRunInfo;
  className?: string;
  visibleStateIds?: readonly string[];
}): React.ReactElement;
```

Renders a read-only, auto-laid-out React Flow graph. The default class is `h-72`. `visibleStateIds` is a presentation-only focus selector: it filters the projected graph without cloning or mutating the source run or its state models.

```tsx
<HyperchartGraphPreview run={run} className="h-[36rem]" />
```

## `HyperchartRunStrip`

```tsx
interface HyperchartRunStripProps {
  hypercharts: HyperchartSummaryInfo[];
  runs: Array<HyperchartRunInfo | HyperchartRunSummaryInfo>;
  selectedRunId?: string | null;
  onSelectRun?: (runId: string | null) => void;
  onRun?: (chartName: string) => void;
  onOpenDefinition?: (chart: HyperchartSummaryInfo) => void;
  onResume?: (runId: string) => void;
  onAbort?: () => void;
  onOpenInspector?: (runId?: string | null) => void;
}

function HyperchartRunStrip(
  props: HyperchartRunStripProps,
): React.ReactElement | null;
```

Shows the selected or running run, available progress/usage/active-state metadata, up to five recent runs, and a dialog for additional runs/definitions. Pass `readSessionSnapshot().hypercharts` directly: the strip and its More dialog type chart entries as canonical `HyperchartSummaryInfo`, including summaries whose optional `stateCount` is absent. Full `HyperchartInfo` values remain structurally assignable, but the callbacks expose only the summary contract.

It accepts lightweight `HyperchartRunSummaryInfo` values directly, including metadata-only summaries where graph-derived fields are absent, so dashboard session state does not need a full graph/runtime snapshot. Summary progress is rendered only when `progressDone`, `progressTotal`, and `progressPercent` are all present; omitted or partial metadata hides the bar rather than implying 0%. Independently known status and active-state labels remain visible. Fetch a separate `HyperchartRunInfo` only when opening the inspector. Returns `null` when no run is available. The component is memoized and follows the same immutable-array and stable-callback reference contract as the inspector.

## `HyperchartToolSummary`

```tsx
interface HyperchartToolSummaryProps {
  toolName: string;
  args?: Record<string, unknown>;
  status: "running" | "done" | "error" | string;
  details?: unknown;
  runs?: HyperchartRunInfo[];
  onOpenRun?: (runId: string) => void;
}

function HyperchartToolSummary(
  props: HyperchartToolSummaryProps,
): React.ReactElement;
```

Adapts `hyperchart_*` tool details through `hyperchartRunFromToolDetails()`, falls back to matching persisted runs, and lazily loads the inspector only when opened.

## `HyperchartLaunchDialog`

```tsx
interface HyperchartLaunchDialogProps {
  chartName: string;
  description?: string;
  args?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
  submitLabel?: string;
  placeholder?: string;
  onSubmit: (argsText: string) => void;
  onCancel: () => void;
  onOpenGraph?: () => void;
  portal?: HyperchartPortalRenderer;
}

function HyperchartLaunchDialog(
  props: HyperchartLaunchDialogProps,
): React.ReactElement;
```

Collects JSON argument text and returns the raw text through `onSubmit`; the host owns parsing, validation, and execution. Each `args` entry may contain a serializable `description` and JSON `default`. The current JSON editor uses defaults to build its placeholder; custom host forms may also render descriptions. Do not pass concrete `HyperchartRunInfo.args` here.

Load metadata only when launch opens:

```tsx
const definition = await host.readChartSnapshot(cwd, chartName);
<HyperchartLaunchDialog
  chartName={chartName}
  args={definition?.args}
  onSubmit={launch}
  onCancel={close}
/>;
```

This is the minimal dashboard integration: no CST parsing or chart-module export convention is required.

## Portals

```ts
type HyperchartPortalRenderer = (
  children: React.ReactNode,
) => React.ReactPortal | React.ReactNode;
```

### `HyperchartPortalProvider`

```tsx
function HyperchartPortalProvider(props: {
  children: React.ReactNode;
  portal?: HyperchartPortalRenderer;
}): React.ReactElement;
```

Provides portal rendering to all nested Hyperchart dialogs. When omitted, it inherits the nearest provider.

```tsx
<HyperchartPortalProvider portal={(children) => createPortal(children, overlayRoot)}>
  <HyperchartInspectorSidePanel run={run} />
</HyperchartPortalProvider>
```

`HyperchartInspectorDialog` and `HyperchartLaunchDialog` also accept `portal` directly and create the provider internally.

## Theme

```ts
interface HyperchartUiTheme {
  resolved?: "light" | "dark";
  themeName?: string;
}
```

### `HyperchartUiThemeProvider`

```tsx
function HyperchartUiThemeProvider(props: {
  children: React.ReactNode;
  theme?: HyperchartUiTheme;
}): React.ReactElement;
```

Merges provided values with the nearest provider. `resolved` controls the inspector palette through `data-theme`; `themeName` is available to host integrations.

```tsx
<HyperchartUiThemeProvider theme={{ resolved: "dark", themeName: "app-dark" }}>
  <HyperchartGraphPreview run={run} />
</HyperchartUiThemeProvider>
```

## Graph helpers

### `buildGraph()`

```ts
function buildGraph(
  run: HyperchartRunInfo,
  visibleIds: Set<string>,
  layoutPositions?: Map<string, { x: number; y: number }>,
  layoutRoutes?: Map<string, Array<{ x: number; y: number }>>,
): {
  nodes: import("@xyflow/react").Node[];
  edges: import("@xyflow/react").Edge[];
};
```

Builds React Flow nodes and transition edges. Without layout positions it uses a deterministic vertical fallback. The inspector's hook applies ELK layout separately. States selected by a root or nested `initial` declaration display an `initial` badge independently from their runtime status; final nodes remain `pending` until reached. Concurrency-gated map actions use the amber `waiting` status until their invoke is admitted, instead of presenting them as active sessions. Running transitions keep the SVG path static and move a separate HTML marker with precomputed `transform` keyframes, avoiding React Flow's repaint-heavy `stroke-dashoffset` animation.

### `immediateMapScopeId()`

```ts
function immediateMapScopeId(stateId: string): string | undefined;
```

Returns the immediate containing scope:

- `chapters#intro.write` → `chapters`;
- `pipeline.review` → `pipeline`;
- `root` → `undefined`.

Despite the historical name, it also returns the immediate dotted parent for non-map nested states.

### `visibleStateIdsForScope()`

```ts
function visibleStateIdsForScope(
  states: HyperchartStateInfo[],
  options?: { scopeId?: string | null },
): Set<string>;
```

The root scope contains only root states. Nested states are shown only after entering their compound, actor, or map scope. Implicit failure-final nodes are always hidden.

## Display helpers

```ts
function hyperchartStatusClasses(status: string): string;
function hyperchartStatusDotClass(status: string): string;
function hyperchartStatusIcon(status: string): React.ComponentType;
function formatHyperchartTime(timestamp?: number): string;
function formatHyperchartDateTime(timestamp?: number): string;
function summarizeHyperchartProgress(
  run?: HyperchartRunInfo,
): { done: number; total: number; pct: number };
function runningHyperchartStates(
  run?: HyperchartRunInfo,
): HyperchartStateInfo[];
function formatHyperchartUsage(
  usage?: HyperchartUsageInfo,
): string | null;
function hyperchartChartName(run: HyperchartRunInfo): string;
function hyperchartRunLabel(run: HyperchartRunInfo): string;
```

Time formatters return `—` for missing/zero timestamps and use host locale. Progress for a full run combines completed visits on the actual run path with the shortest remaining transition path from the current state to any final state. Reaching any final outcome forces `pct: 100`, including failure finals. For lightweight run summaries, the run strip renders progress only when `progressDone`, `progressTotal`, and `progressPercent` are all authoritative and present; partial or omitted progress metadata renders no bar or counts. Inspector and run strip render progress bars without `done/total states` counters. Usage displays total tokens and cost when positive.

## Data adapters and model types

The React entry point re-exports:

```text
hyperchartRunFromInfo
hyperchartRunFromInspectResult
hyperchartRunFromToolDetails
```

It also re-exports every type from `@surprisal/hyperchart/host`, including `HyperchartInfo`, `HyperchartSummaryInfo`, `HyperchartLaunchArgumentInfo`, `HyperchartRunInfo`, `HyperchartRunSummaryInfo`, and `HyperchartStateInfo`. See [Host API](host.md).

## Complete React export inventory

```text
HyperchartInspectorDialog, HyperchartInspectorDialogProps
HyperchartInspectorSidePanel, HyperchartInspectorSidePanelProps
HyperchartGraphPreview, buildGraph
immediateMapScopeId, visibleStateIdsForScope
HyperchartRunStrip, HyperchartRunStripInfo, HyperchartRunStripProps
HyperchartToolSummary, HyperchartToolSummaryProps
HyperchartLaunchDialog, HyperchartLaunchDialogProps
HyperchartPortalProvider, HyperchartPortalRenderer
HyperchartUiThemeProvider, HyperchartUiTheme
hyperchartChartName, hyperchartRunLabel
hyperchartStatusClasses, hyperchartStatusDotClass, hyperchartStatusIcon
formatHyperchartDateTime, formatHyperchartTime, formatHyperchartUsage
runningHyperchartStates, summarizeHyperchartProgress
all host model types and the three public host adapter functions
HyperchartRunFromInspectOptions
HyperchartRuntimeSessionProgressFile, HyperchartRuntimeSessionProgressInfo
```

## Actor pool Inspector UI

Chart-owned completion actions retain their concrete `waitFor` and `notify` state kinds. State Details shows the static endpoint/event and the authored notification payload; runtime visits display the actual resolved payload and accepted wait output. When both actions are visible, the Inspector graph derives a dashed `completion · EVENT` connection from their production-projected endpoint metadata (not from Storybook-only models). The dedicated `Hyperchart/Inspector/State Details/Actors → Notify And Wait For` board groups `notify` (`@worker.publish`) and `waitFor` definitions with their event signatures/payload schemas and executed pending/running/done/failed visits. The Notify runtime section shows the exact accepted `completion/notified` event and sent payload from the durable log; Wait For shows the received event/output. Graph/Actors and Dialog/Actors retain the connected runtime scenario. Graph Card Atlas has one Storybook board per concrete state kind, organized under Actions, Actors, and Flow. Each board shows the reachable statuses captured from normalized charts and replay-valid execution-loop logs; actor/pool, batch, self-send, re-entry, and completion variants stay on their respective kind's board. The host adapter derives completed `call` and `callBatch` statuses from their durable resolution facts (and clears prior completion on a new enqueue), so ordered batch results and singleton replies appear as done rather than pending. The `Notify` and `Wait For` boards include actual publication, failed delivery, waiting, and consumption snapshots, with links to definition and runtime State Details. Their retained, invoked, and consumed snapshots execute and replay-check actual durable facts; the ordered batch-result cases similarly execute a `callBatch` consumer through the production pipeline.

The Inspector graph represents a pool as one endpoint and one canonical `$worker` workflow scope. Runtime node previews show active/concurrency. Selecting the endpoint opens the Workers section with concurrency, active/idle counts, backlog/next assignment, concrete `$worker-N` state links, worker-local message/visit/result/session history, and ordered partial `callBatch` membership. Worker links navigate to the canonical workflow state while retaining the concrete occurrence in the slot card. Actor-local self-sends render a distinct `self()` target badge with the resolved endpoint and a dashed graph edge labelled `self`; pool self-edges terminate at the shared endpoint rather than a worker slot. The cards use adapter-derived data and support dark/light themes and narrow overflow; no React-only semantic fixture model is supported.

Execution centers the top/bottom card handles and draws one-to-one chronology links as straight lines. Fan-out and join links retain smooth orthogonal routing; Structure handle placement is unchanged.

### Inspecting a historical branch boundary

`hyperchartRunFromRunId(runId, { snapshot: { branchId, headSeqId }, ... })`
restores the semantic projection and reads history at the same immutable boundary.
An explicit `branchId` must match the snapshot. No branch is moved and no journal
facts are written. Historical inspection excludes live runner status and mutable
session-progress overlays; embedded transcripts are reconstructed only for durable
invocations no longer pending at that boundary. Timestamped transcript messages
after the boundary and messages without timestamps are omitted. The selected branch entry and
`historySnapshot` retain the requested head rather than the live branch head.
This lets a host display an unanswered user gate even after that branch continued.

Visit-session reads require `{ runId, snapshot, invokeSeqId }`, not an origin
branch. The selected snapshot proves ancestry even for inherited invocations.
Session identity comes from the durable invoke record (not timestamps or the
latest state session); completion status and transcript boundaries come from the
same semantic visit. Validator retries remain part of that invocation's session.
The Runtime summary and Visit history session buttons share one snapshot-scoped
reader and promise cache. Snapshot/data-source refresh invalidates that cache;
late responses from an earlier reader are ignored. Historical reads exclude later
invocations and transcript messages; a still-pending invocation at the current
branch head may expose its current live transcript.
