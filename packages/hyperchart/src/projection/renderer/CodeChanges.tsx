import { CodeBracketIcon } from "@heroicons/react/24/outline";
import { useMemo } from "react";
import { CodeSourceButton } from "../../react/components/inspector/code/CodeSourceButton.js";
import type { CodeSource } from "../../react/components/inspector/code/state-code.js";
import { CodeDiffDialog, changedLineCounts } from "./CodeDiffView.js";
import type { CodeDiff } from "./code-diff.js";
import { DiffSection } from "./SectionList.js";
import { StatusBadge } from "./StatusBadge.js";

const ROLE_TITLES: Record<CodeDiff["role"], string> = { action: "Action code", guard: "Guard code" };

function LineCounts({ before, after }: { before: CodeSource; after: CodeSource }) {
	const { added, removed } = useMemo(() => changedLineCounts(before, after), [before, after]);
	if (before.text === undefined || after.text === undefined) {
		return <StatusBadge status="modified" />;
	}
	return (
		<span className="shrink-0">
			<span className="text-[var(--hc-green-text)]">+{added}</span>{" "}
			<span className="text-[var(--hc-red-text)]">−{removed}</span>
		</span>
	);
}

function CodeChange({ code }: { code: CodeDiff }) {
	const { before, after, status } = code;
	const source = after ?? before;
	if (source === undefined) {
		return null;
	}
	if (status !== "modified" || before === undefined || after === undefined) {
		return (
			<CodeSourceButton source={source}>{status !== "unchanged" && <StatusBadge status={status} />}</CodeSourceButton>
		);
	}
	return (
		<CodeSourceButton
			source={source}
			renderDialog={(title, onClose) => (
				<CodeDiffDialog title={title} before={before} after={after} onClose={onClose} />
			)}
		>
			<LineCounts before={before} after={after} />
		</CodeSourceButton>
	);
}

/** The scripts and functions a state runs, each opening its diff, or the file when it did not change. */
export function CodeChanges({ code }: { code: readonly CodeDiff[] }) {
	return (["action", "guard"] as const).map((role) => {
		const ofRole = code.filter((diff) => diff.role === role);
		const status = ofRole.find((diff) => diff.status !== "unchanged")?.status ?? "unchanged";
		return (
			ofRole.length > 0 && (
				<DiffSection key={role} title={ROLE_TITLES[role]} icon={CodeBracketIcon} status={status} open>
					{ofRole.map((diff) => (
						<CodeChange key={`${diff.before?.path}:${diff.after?.path}:${diff.after?.export}`} code={diff} />
					))}
				</DiffSection>
			)
		);
	});
}
