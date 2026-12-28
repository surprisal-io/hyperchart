import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";

export type RevisionFiles = Record<string, string>;

/** Writes files into a new directory that stands for one revision of a repository. */
export function makeRevision(files: RevisionFiles): string {
	const root = mkdtempSync(path.join(tmpdir(), "hyperchart-revision-"));
	for (const [file, content] of Object.entries(files)) {
		mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
		writeFileSync(path.join(root, file), content);
	}
	return root;
}

export const SAMPLE_CHART = ".hypercharts/sample/chart.ts";
export const REVIEW_SCRIPT = ".hypercharts/sample/scripts/review.mjs";
export const CHECK_GUARD = ".hypercharts/sample/validators/check.ts";
export const PUBLISH_SCRIPT = "tools/publish.sh";

const EVENTS = `import { z } from "@surprisal/hyperchart";
export const Finding = z.strictObject({ title: z.string().max(72) });
`;

const AGENT = `---
name: writer
description: Writes findings.
tools: read, grep
---

Write one finding.
`;

const REVIEW = `import { readFile } from "node:fs/promises";

const LIMIT = 3;

/** Accepts a finding that is short enough. */
export async function review(input, context) {
  const text = await readFile(context.draft, "utf8");
  if (text.length > LIMIT) {
    return { type: "REJECTED" };
  }
  return { type: "ACCEPTED" };
}

export function other() {
  return null;
}
`;

const CHECK = `export function check(event: { type: string }): boolean {
  return event.type === "WRITTEN";
}
`;

const PUBLISH = `#!/usr/bin/env bash
set -euo pipefail
echo "published"
`;

const CHART = `import {
  actor, agent, artifact, completion, final, map, message, messageInput, notify,
  protocol, receive, refs, reply, script, send, t, tsAction, tsImport, waitFor, z,
} from "@surprisal/hyperchart";
import { Finding } from "../../src/core/events.js";

export const CHART_VERSION = 1;
const { chart, arg, input, item, completionRef } = refs<any, any, any, any, any, any, any>();
const finished = completionRef("finished");
const log = actor({
  input: z.strictObject({}),
  protocol: protocol({ NOTE: message({ input: Finding }) }),
  initial: "idle",
  states: {
    idle: receive({ on: { NOTE: "announce" } }),
    announce: notify({
      to: finished,
      event: "FINISHED",
      payload: { title: messageInput("NOTE", "title") },
      target: "settle",
    }),
    settle: reply({ target: "idle" }),
  },
})({});

export default chart({
  kind: "chart",
  id: "sample",
  args: { tasks: { description: "Tasks", default: [] }, chosen: { description: "Chosen", default: [] } },
  completions: { finished: completion({ event: "FINISHED", schema: Finding }) },
  actors: { log },
  initial: "write",
  states: {
    write: {
      kind: "state",
      input: { attempt: z.number().int().max(3).default(1) },
      action: agent("writer", {
        task: t\`Write attempt \${input("attempt")}.\`,
        tools: ["read"],
        reentry: { resume: t\`Try again.\` },
        artifacts: { draft: artifact("artifacts/draft.json", Finding) },
        validation: { guard: tsImport("./validators/check.js", "check", { env: { LIMIT: "3" } }) },
        reply: Finding,
      }),
      transitions: { WRITTEN: "review" },
    },
    review: {
      kind: "state",
      retryFrom: { state: "write", whenCodes: ["STALE"] },
      action: tsAction("./scripts/review.mjs", "review", { reply: Finding }),
      transitions: { ACCEPTED: "each" },
    },
    each: map({
      over: arg("tasks"),
      concurrency: 2,
      initial: "check",
      states: {
        check: {
          kind: "state",
          action: agent("writer", { task: t\`Check \${item("each")}.\`, reply: Finding }),
          transitions: { CHECKED: "publish" },
        },
        publish: {
          kind: "state",
          action: script("bash", ["-c", "exec $HYPERCHART_PROJECT_DIR/tools/publish.sh --all"]),
          transitions: { PUBLISHED: "done" },
        },
        done: final(),
      },
      onDone: "note",
    }),
    note: send({ to: log, event: "NOTE", input: { title: "noted" }, target: "wait" }),
    wait: waitFor({ from: finished, event: "FINISHED", target: "done" }),
    done: final(),
  },
});
`;

/** A chart that uses every part the projection shows, with the scripts it runs. */
export const SAMPLE: RevisionFiles = {
	[SAMPLE_CHART]: CHART,
	[REVIEW_SCRIPT]: REVIEW,
	[CHECK_GUARD]: CHECK,
	[PUBLISH_SCRIPT]: PUBLISH,
	".hypercharts/sample/agents/writer.md": AGENT,
	"src/core/events.ts": EVENTS,
};

/** The sample revision's files with one of them edited. */
export function sampleWith(file: string, search: string, replacement: string): RevisionFiles {
	const content = SAMPLE[file];
	const edited = content?.replaceAll(search, () => replacement);
	if (edited === undefined || edited === content) {
		throw new Error(`Nothing to replace in ${file}: ${search}`);
	}
	return { ...SAMPLE, [file]: edited };
}
