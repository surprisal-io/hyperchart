import { ArrowPathIcon, CheckBadgeIcon } from "@heroicons/react/24/outline";
import type { HyperchartStateInfo } from "../../../types.js";
import { CodeSourceButtons } from "../code/CodeSourceButton.js";
import { useStateCode } from "../code/state-code.js";
import { validationRetryLabel } from "../helpers/state.js";
import { ExpandablePre } from "../ui/ExpandablePre.js";
import { Section } from "../ui/Section.js";

export function ValidationSection({ state }: { state: HyperchartStateInfo }) {
	const code = useStateCode(state.id);
	const validationLabel = validationRetryLabel(state);
	const guard = state.validationPolicy?.guard;
	const policy = state.validationPolicy?.onFail;
	const rejectionReason =
		state.validation?.latestRejectedReason ??
		state.issues?.find((issue) => issue.kind === "validation_rejected")?.message;
	if (guard === undefined && validationLabel === undefined && rejectionReason === undefined) {
		return null;
	}
	return (
		<Section title="Validation guard" icon={CheckBadgeIcon}>
			{guard === undefined ? (
				<div className="text-[var(--text-muted)]">No guard definition available.</div>
			) : guard.kind === "script" ? (
				<div className="space-y-1">
					<div className="inline-flex rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--hc-green-text)]">
						script guard
					</div>
					<ExpandablePre collapsedLines={5} language="bash">
						{[guard.command, ...(guard.args ?? [])].join(" ")}
					</ExpandablePre>
				</div>
			) : (
				<div className="space-y-1">
					<div className="inline-flex rounded border border-emerald-500/25 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-[var(--hc-green-text)]">
						imported guard
					</div>
					<dl className="grid grid-cols-2 gap-2 text-[11px]">
						<div>
							<dt className="text-[var(--text-muted)]">module</dt>
							<dd>
								<code className="block overflow-x-auto whitespace-pre rounded bg-[var(--bg-code)] px-1.5 py-0.5 font-mono text-[10px]">
									{guard.module}
								</code>
							</dd>
						</div>
						<div>
							<dt className="text-[var(--text-muted)]">export</dt>
							<dd>
								<code className="block overflow-x-auto whitespace-pre rounded bg-[var(--bg-code)] px-1.5 py-0.5 font-mono text-[10px]">
									{guard.export}
								</code>
							</dd>
						</div>
					</dl>
				</div>
			)}
			<CodeSourceButtons sources={code?.guard} />
			{validationLabel && (
				<div className="inline-flex max-w-full items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-[var(--hc-amber-text)]">
					<ArrowPathIcon className="h-3 w-3 shrink-0" aria-hidden="true" />
					<span className="truncate">{validationLabel}</span>
				</div>
			)}
			{rejectionReason && (
				<div className="rounded-lg border border-amber-500/25 bg-amber-500/10 p-2 text-[11px] text-[var(--text-secondary)]">
					<div className="mb-1 font-semibold text-[var(--hc-amber-text)]">latest rejection</div>
					<div className="whitespace-pre-wrap break-words">{rejectionReason}</div>
				</div>
			)}
			{policy !== undefined && (
				<dl className="grid grid-cols-2 gap-2 text-[11px]">
					<div>
						<dt className="text-[var(--text-muted)]">nudges/session</dt>
						<dd>{policy.nudge}</dd>
					</div>
					<div>
						<dt className="text-[var(--text-muted)]">restarts</dt>
						<dd>{policy.restart}</dd>
					</div>
				</dl>
			)}
		</Section>
	);
}
