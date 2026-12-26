import type { CodeSource, StateCode } from "../../react/components/inspector/code/state-code.js";
import type { CodeReference, HyperchartExtraction, StateCodeReferences } from "../document.js";
import type { ChangeStatus } from "./sections.js";

type Role = keyof StateCode;

const ROLES: readonly Role[] = ["action", "guard"];

interface CodeSide extends CodeSource {
	sha256: string;
}

/** What a state runs, as its action or its guard, on whichever sides it does. Its status is that of the text. */
export interface CodeDiff {
	role: Role;
	status: ChangeStatus;
	before?: CodeSide;
	after?: CodeSide;
}

type Extraction = HyperchartExtraction | undefined;

function sides(extraction: Extraction, references: readonly CodeReference[] | undefined): CodeSide[] {
	const files = extraction?.metadata?.code.files ?? {};
	return (references ?? []).flatMap((reference) => {
		const file = files[reference.path];
		return file === undefined ? [] : [{ ...file, ...reference }];
	});
}

/** Pairs what one role runs: the same file first, then in order, for a state that moved to another file. */
function pairRole(role: Role, before: CodeSide[], after: CodeSide[], comparing: boolean): CodeDiff[] {
	const left = [...before];
	const take = (matches: (side: CodeSide) => boolean): CodeSide | undefined => {
		const index = left.findIndex(matches);
		return index === -1 ? undefined : left.splice(index, 1)[0];
	};
	const samePaths = after.map((side) => take(({ path }) => path === side.path));
	const pairs = after.map((side, index): CodeDiff => {
		const old = samePaths[index] ?? take(() => true);
		if (!comparing) {
			return { role, status: "unchanged", after: side };
		}
		return old === undefined
			? { role, status: "added", after: side }
			: { role, status: old.sha256 === side.sha256 ? "unchanged" : "modified", before: old, after: side };
	});
	return [...pairs, ...left.map((side): CodeDiff => ({ role, status: "removed", before: side }))];
}

/** How the code of one state of a chart differs between two extractions. */
export function diffStateCode(
	before: Extraction,
	after: Extraction,
	chartKey: string,
	stateId: string,
	comparing: boolean,
): CodeDiff[] {
	const references = (extraction: Extraction): StateCodeReferences =>
		extraction?.metadata?.code.states[chartKey]?.[stateId] ?? {};
	return ROLES.flatMap((role) =>
		pairRole(role, sides(before, references(before)[role]), sides(after, references(after)[role]), comparing),
	);
}

/** The code of one side, as the Inspector's own panel shows it. */
export function stateCodeOf(code: readonly CodeDiff[], side: "before" | "after"): StateCode {
	const ofRole = (role: Role) =>
		code.filter((diff) => diff.role === role).flatMap((diff) => (diff[side] === undefined ? [] : [diff[side]]));
	return { action: ofRole("action"), guard: ofRole("guard") };
}
