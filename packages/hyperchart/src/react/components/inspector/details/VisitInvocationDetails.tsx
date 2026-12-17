import type {
	HyperchartLaunchArgumentInfo,
	HyperchartStateInfo,
	HyperchartVisitInvocationInfo,
} from "../../../types.js";
import { createBufferedTextPreview } from "../helpers/textPreview.js";
import { CssExpandableBlock } from "../ui/CssExpandableBlock.js";
import { ExpandablePre } from "../ui/ExpandablePre.js";
import { schemaTypeText } from "../helpers/schema.js";
import { TemplateTextBlock } from "../prompt/TemplateTextBlock.js";
import { JsonBlock } from "../ui/JsonBlock.js";
import { ArtifactRow } from "./ArtifactRow.js";

function ResolvedPromptBlock({ text }: { text: string }) {
	const preview = createBufferedTextPreview(text);
	return (
		<CssExpandableBlock
			contentTruncated={preview.truncated}
			previewText={preview.text}
			fullText={text}
			render={(value, full) => (
				<div
					className={`min-w-0 max-w-full p-2 font-mono text-[11px] leading-relaxed text-[var(--text-secondary)] [overflow-wrap:anywhere] ${full ? "whitespace-pre-wrap" : "whitespace-normal"}`}
				>
					{value}
				</div>
			)}
		/>
	);
}

export function VisitInvocationDetails({
	invocation,
	state,
	allStates,
	launchArgs,
	onHighlightArtifact,
	recordOnly = false,
}: {
	recordOnly?: boolean;
	invocation: HyperchartVisitInvocationInfo;
	state: HyperchartStateInfo;
	allStates: HyperchartStateInfo[];
	launchArgs?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
	onHighlightArtifact?: (stateId: string, artifactName: string) => void;
}) {
	if (invocation.kind === "actor") {
		return null;
	}
	if (invocation.kind === "user") {
		return (
			<div>
				<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
					{recordOnly ? "Recorded prompt template" : "resolved prompt"}
				</div>
				<ExpandablePre collapsedLines={9}>{invocation.prompt}</ExpandablePre>
			</div>
		);
	}
	if (invocation.kind === "gate") {
		return (
			<div className="space-y-2">
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">gate event</div>
					<ExpandablePre collapsedLines={3}>{invocation.event}</ExpandablePre>
				</div>
				{invocation.payload !== undefined && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">payload</div>
						<JsonBlock value={invocation.payload} previewLines={9} />
					</div>
				)}
			</div>
		);
	}
	if (invocation.kind === "waitFor" || invocation.kind === "notify") {
		return (
			<div className="space-y-2">
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
						{invocation.kind === "waitFor" ? "waiting for event" : "notification request"}
					</div>
					<ExpandablePre collapsedLines={3}>{`${invocation.endpoint}.${invocation.event}`}</ExpandablePre>
				</div>
				{invocation.kind === "notify" && invocation.payload !== undefined && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">payload</div>
						<JsonBlock value={invocation.payload} previewLines={9} />
					</div>
				)}
			</div>
		);
	}
	if (invocation.kind === "tsImport") {
		return (
			<div className="space-y-2">
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
						{recordOnly ? "Recorded function" : "resolved function"}
					</div>
					<ExpandablePre collapsedLines={3}>{`${invocation.module}#${invocation.export}`}</ExpandablePre>
				</div>
				{invocation.params !== undefined && Object.keys(invocation.params).length > 0 && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">resolved params</div>
						<JsonBlock value={invocation.params} previewLines={9} />
					</div>
				)}
				{invocation.artifacts !== undefined && invocation.artifacts.length > 0 && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">artifacts</div>
						<JsonBlock value={invocation.artifacts} previewLines={7} />
					</div>
				)}
			</div>
		);
	}
	if (invocation.kind === "script") {
		return (
			<div className="space-y-2">
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
						{recordOnly ? "Recorded command" : "resolved command"}
					</div>
					<ExpandablePre collapsedLines={5} language="bash">
						{[invocation.command, ...invocation.args].join(" ")}
					</ExpandablePre>
				</div>
				{invocation.args.length > 0 && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">arguments</div>
						<JsonBlock value={invocation.args} previewLines={7} />
					</div>
				)}
				{invocation.env !== undefined && Object.keys(invocation.env).length > 0 && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">resolved env</div>
						<JsonBlock value={invocation.env} previewLines={9} />
					</div>
				)}
				{invocation.artifacts !== undefined && invocation.artifacts.length > 0 && (
					<div>
						<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">artifacts</div>
						<JsonBlock value={invocation.artifacts} previewLines={7} />
					</div>
				)}
			</div>
		);
	}
	const resolvedAgent = [
		invocation.agent === undefined ? undefined : `@${invocation.agent}`,
		invocation.model,
		invocation.thinking === undefined ? undefined : `thinking ${invocation.thinking}`,
	].filter((part): part is string => part !== undefined);
	return (
		<div className="space-y-2">
			{resolvedAgent.length > 0 && (
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
						{recordOnly ? "Recorded agent" : "resolved agent"}
					</div>
					<div className="break-all font-mono text-[10px] text-[var(--text-primary)]">{resolvedAgent.join(" · ")}</div>
				</div>
			)}
			{invocation.task !== undefined && (
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
						{recordOnly ? "Recorded prompt template" : "resolved prompt"}
					</div>
					{recordOnly ? (
						<TemplateTextBlock
							text={invocation.task}
							state={state}
							allStates={allStates}
							{...(launchArgs === undefined ? {} : { launchArgs })}
							cssCollapse
						/>
					) : (
						<ResolvedPromptBlock text={invocation.task} />
					)}
				</div>
			)}
			{invocation.resumeMessage !== undefined && (
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">resume message</div>
					<ExpandablePre collapsedLines={6}>{invocation.resumeMessage}</ExpandablePre>
				</div>
			)}
			{invocation.reads !== undefined && invocation.reads.length > 0 && (
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">resolved reads</div>
					<div className="grid gap-1.5">
						{invocation.reads.map((read, index) => {
							const artifactBacked = read.sourceState !== undefined && read.name !== undefined;
							const joined = read.readKind === "join";
							const typeName =
								(read.name ?? `read-${index + 1}`)
									.split(/[^A-Za-z0-9_$]+/)
									.filter(Boolean)
									.map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
									.join("") || "Read";
							return (
								<ArtifactRow
									key={JSON.stringify(read)}
									{...(artifactBacked ? { kind: joined ? ("join" as const) : ("single" as const) } : {})}
									label={artifactBacked ? `${read.sourceState} → ${read.name}` : read.path}
									{...(artifactBacked
										? { detail: `${read.path}${read.select === undefined ? "" : ` · select ${read.select}`}` }
										: {})}
									{...(read.schema === undefined
										? {}
										: { typeText: `type ${typeName} = ${schemaTypeText(read.schema)};` })}
									{...(artifactBacked && onHighlightArtifact !== undefined
										? { onClick: () => onHighlightArtifact(read.sourceState!, read.name!) }
										: {})}
								/>
							);
						})}
					</div>
				</div>
			)}
			{invocation.artifacts !== undefined && invocation.artifacts.length > 0 && (
				<div>
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">artifacts</div>
					<JsonBlock value={invocation.artifacts} previewLines={7} />
				</div>
			)}
		</div>
	);
}
