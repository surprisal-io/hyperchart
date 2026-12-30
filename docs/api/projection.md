# Projection API

Shows how a change reshapes the charts of a repository: states, transitions, prompts, tools, inputs, schemas, artifacts, validation, actors and the scripts behind them, drawn with the Inspector's own components. The package ships everything a repository needs: an extractor for [GitHub Projections](https://github.com/githubnext/projections), the renderer built into one self-contained page, and a command that puts a comparison into that page for a pull request artifact.

| File in `node_modules/@surprisal/hyperchart` | What it is |
|---|---|
| `dist/projection/extract.js` | Extractor command: writes one revision's charts as a `graph/v0` document |
| `dist/projection/embed.js` | `embed.js <comparison.json> <page.html>`: one page that needs no host around it |
| `dist/projection-renderer/` | The built renderer: `index.html` and `renderer.json` |

## Add it to a repository

Install `@surprisal/hyperchart`, then define the projection in `.github/projections/hyperchart/projection.json`:

```json
{
  "$schema": "https://schemas.projections.githubnext.com/definition/v0.json",
  "id": "hyperchart",
  "title": "Hyperchart statecharts",
  "extractor": {
    "command": ["node", "node_modules/@surprisal/hyperchart/dist/projection/extract.js"],
    "access": "files"
  },
  "renderer": "graph",
  "execution": { "determinism": "environmental", "timeoutMs": 60000 },
  "relevance": [".hypercharts/**"]
}
```

Add to `relevance` the other files your charts import. Then compare two revisions from a checkout with installed dependencies, and write the page:

```sh
projections compare main..HEAD -p hyperchart --definition head --trust --no-cache --json > comparison.json
node node_modules/@surprisal/hyperchart/dist/projection/embed.js comparison.json page.html
```

`page.html` opens from disk and is what a workflow publishes as the pull request's `embedded_html` artifact. The renderer takes about 3 MB of GitHub's 16 MB limit; the rest is the two revisions' charts and scripts.

`--no-cache` matters because both sides are read by the installed Hyperchart, which the cache key does not name. Reading both with one Hyperchart also means that upgrading the package by itself shows no change of a chart; the charts of the base must still be valid for it.

### Draw it inside the Projections viewer too

`"renderer": "graph"` makes the viewer and `--html` draw Projections' generic graph. Projections reads a renderer named by `bundle` through Git, so it cannot point into `node_modules`. From Projections 0.10, a definition can name a small package that copies the built renderer instead:

```json
"renderer": { "source": ".github/projections/hyperchart/renderer" }
```

Its `renderer.json` is the one in `dist/projection-renderer/` with this field added, and its `dist/` stays ignored by Git:

```json
"build": {
  "command": ["cp", "-R", "../../../../node_modules/@surprisal/hyperchart/dist/projection-renderer/.", "dist"],
  "output": "dist"
}
```

Projections builds it with `--trust`, for the working tree's definition only.

## What the extractor reads

Charts are found by `.hypercharts/*/chart.ts`. Other places are given as globs relative to the repository, by `--charts <glob>` (repeatable) in the definition's `command`, or by `HYPERCHART_PROJECTION_CHARTS`, separated by commas, which the definition must then list in `execution.environment`. A chart is named by its directory (`review` for `.hypercharts/review/chart.ts`) or its path (`docs.quickstart` for `docs/quickstart.chart.ts`), with `/<export>` added for an export that is not the default.

A chart module is executed, as when a runner loads it, but never its actions. Its strings, numbers and booleans exported beside the chart are shown as the chart's constants. Agent definitions are read from `agents/*.md` next to the chart.

Packages that charts import come from the examined revision's `node_modules`, which Projections links into its copies. A revision without any is read with those of `--toolchain <directory>`, `HYPERCHART_TOOLCHAIN`, or the checkout the package is installed in. `@surprisal/hyperchart` itself always resolves to the package that runs.

`--root <directory>` reads a directory without a request on standard input and prints its document.

### Scripts and functions

The extractor keeps the source of every repository file that a state runs: the module of a `tsAction()` or of a `tsImport()` guard, and the files named in the command of a `script()` action or guard. Paths are resolved from the chart's directory, script paths also from the repository's root and `$HYPERCHART_PROJECT_DIR`. Files those modules import are not followed.

A file is kept once per revision. Only regular files inside the repository are read, wherever a link leads, never from `node_modules` or `.git`, and only files the revision lists when the request names them. A file over 256 KB, or past 3 MB in one revision, is compared by its hash and named without its text.

The published page holds these sources, so publish it only where the repository's code may be read.

In the page, a state names what it runs. On **Base** and **Head** the name opens the highlighted file at the called function. On **Changes** it opens a highlighted diff, of the changes only or of the full file. Comment-only edits in scripts and modules are ignored and never shown in diffs. A state that is written as before but runs a changed file is marked **Script changed** on its card and in the list of changes, and the document reports the file as one changed `script` item.

## Library

```ts
import { embedComparison, extractHypercharts, readRendererPage } from "@surprisal/hyperchart/projection";

const before = await extractHypercharts({ root: "/tmp/base" });
const after = await extractHypercharts({ root: "." });
const page = embedComparison(readRendererPage(), { before: { extraction: before }, after: { extraction: after } });
```

| Export | Contract |
|---|---|
| `extractHypercharts(options)` | Resolves to the document of one revision; rejects with Hyperchart's diagnostics when a chart is invalid |
| `DEFAULT_CHART_PATTERNS` | The globs used when `charts` is absent |
| `readRendererPage()` | The built renderer's HTML |
| `embedComparison(page, comparison)` | The page with the comparison in it |
| `ExtractHyperchartsOptions` | `root`; optional `charts`, `toolchainRoot`, and `files`, the revision's own files |
| `HyperchartExtraction` | The `graph/v0` document, with the inspected charts and their code in `metadata` |
| `HyperchartComparison` | The two extractions, as `projections compare --json` saves them |
| `ProjectionEntity`, `ProjectionRelationship`, `ProjectionEvidence` | Items of the document and the file each comes from |
| `ProjectionCode`, `CodeFile`, `CodeReference`, `StateCodeReferences` | Script files by path, and what each state runs of them |
