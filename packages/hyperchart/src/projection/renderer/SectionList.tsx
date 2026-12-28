import {
	ArchiveBoxIcon,
	ArrowsRightLeftIcon,
	BellIcon,
	CheckBadgeIcon,
	CodeBracketSquareIcon,
	CommandLineIcon,
} from "@heroicons/react/24/outline";
import type { ReactNode } from "react";
import type { HeroIcon } from "../../react/components/inspector/types.js";
import { Section as InspectorSection } from "../../react/components/inspector/ui/Section.js";
import type { TransitionDiff, TransitionEnd } from "./chart-diff.js";
import { StatusBadge } from "./StatusBadge.js";
import type { ChangeStatus, Section } from "./sections.js";
import { TextDiff } from "./TextDiff.js";

/** The icons the Inspector's side panel gives the same parts of a state. */
const FIELD_ICONS: Record<string, HeroIcon> = {
	prompt: CommandLineIcon,
	instructions: CommandLineIcon,
	validation: CheckBadgeIcon,
	artifacts: ArchiveBoxIcon,
	final: BellIcon,
};

/** The Inspector's collapsible section, with the change of what it holds. */
export function DiffSection({
	title,
	icon = CodeBracketSquareIcon,
	status,
	open,
	children,
}: {
	title: string;
	icon?: HeroIcon | undefined;
	status: ChangeStatus;
	open: boolean;
	children: ReactNode;
}) {
	return (
		<div className="hcp-section relative">
			<InspectorSection title={title} icon={icon} defaultOpen={open}>
				{children}
			</InspectorSection>
			{status !== "unchanged" && (
				<span className="hcp-section-badge pointer-events-none absolute right-3 flex">
					<StatusBadge status={status} />
				</span>
			)}
		</div>
	);
}

/** Sections whose text is formatted as TypeScript types or structured values. */
const CODE_FIELDS = new Set(["artifacts", "reply", "inputSchema", "inputs", "args", "emits", "protocol", "constants"]);

export function SectionList({ sections }: { sections: Section[] }) {
	const isChanged = ({ status }: Section) => status !== "unchanged";
	const unchanged = sections.filter((section) => !isChanged(section));
	const row = (section: Section) => {
		const field = section.key.split(".", 1)[0] ?? "";
		return (
			<DiffSection
				key={section.key}
				title={section.title}
				icon={FIELD_ICONS[field]}
				status={section.status}
				open={isChanged(section)}
			>
				<TextDiff
					before={section.before}
					after={section.after}
					language={CODE_FIELDS.has(field) ? "typescript" : undefined}
				/>
			</DiffSection>
		);
	};
	return (
		<>
			{sections.filter(isChanged).map(row)}
			{unchanged.length > 0 && (
				<InspectorSection title={`${unchanged.length} unchanged fields`} defaultOpen={false}>
					{unchanged.map(row)}
				</InspectorSection>
			)}
		</>
	);
}

function bindingsText(end: TransitionEnd | undefined): string | undefined {
	return end?.input === undefined
		? undefined
		: Object.entries(end.input)
				.map(([name, binding]) => `${name}: ${binding}`)
				.join("\n");
}

function Target({ transition }: { transition: TransitionDiff }) {
	const { before, after } = transition;
	if (before !== undefined && after !== undefined) {
		return before.target === after.target ? (
			after.target
		) : (
			<>
				<del className="text-[var(--hc-red-text)]">{before.target}</del>{" "}
				<ins className="text-[var(--hc-green-text)]">{after.target}</ins>
			</>
		);
	}
	return (after ?? before)?.target;
}

/** The Inspector's Transitions section, with each transition's change. */
export function TransitionList({ transitions }: { transitions: TransitionDiff[] }) {
	return (
		<InspectorSection title="Transitions" icon={ArrowsRightLeftIcon}>
			<div className="grid gap-2">
				{transitions.map((transition) => {
					const before = bindingsText(transition.before);
					const after = bindingsText(transition.after);
					return (
						<div
							key={transition.event}
							className="rounded-lg border border-[var(--border-secondary)] bg-[var(--bg-secondary)] p-2"
						>
							<div className="grid grid-cols-[auto_auto_minmax(0,1fr)_auto] items-center gap-2 text-[11px]">
								<code className="rounded bg-[var(--bg-code)] px-1.5 py-0.5 text-[10px] text-[var(--hc-amber-text)]">
									{transition.event}
								</code>
								<span className="text-[var(--text-muted)]">→</span>
								<span className="min-w-0 break-words font-mono text-[var(--text-primary)]">
									<Target transition={transition} />
								</span>
								{transition.status !== "unchanged" && <StatusBadge status={transition.status} />}
							</div>
							<div className="mt-2 text-[10px] text-[var(--text-muted)]">
								{before === undefined && after === undefined ? (
									"No input object is passed on this transition."
								) : (
									<TextDiff before={before} after={after} />
								)}
							</div>
						</div>
					);
				})}
			</div>
		</InspectorSection>
	);
}
