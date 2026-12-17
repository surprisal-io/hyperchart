import type { ReactNode } from "react";
import type { HyperchartLaunchArgumentInfo, HyperchartStateInfo } from "../../../types.js";
import { hasInterpolation, interpolationAction, isPromptInterpolationToken } from "../helpers/interpolation.js";
import { schemaLabel, schemaTypeText } from "../helpers/schema.js";
import { ArtifactRow } from "./ArtifactRow.js";
import { PathChip } from "./PathChip.js";
import { InterpolationToken } from "../prompt/InterpolationToken.js";
import { TemplateTextBlock } from "../prompt/TemplateTextBlock.js";

function InlineInterpolatedText({
	text,
	state,
	allStates,
	launchArgs,
	onHighlightInput,
	onHighlightReply,
	onHighlightRef,
}: {
	text: string;
	state: HyperchartStateInfo;
	allStates: HyperchartStateInfo[];
	launchArgs?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
	onHighlightInput?: (name: string) => void;
	onHighlightReply?: (stateId: string, path: string) => void;
	onHighlightRef?: (value: string) => void;
}) {
	const parts: ReactNode[] = [];
	const pattern = /\{([^{}]+)\}/g;
	let lastIndex = 0;
	let match = pattern.exec(text);
	while (match !== null) {
		if (match.index > lastIndex) {
			parts.push(text.slice(lastIndex, match.index));
		}
		const token = match[1] ?? "";
		if (isPromptInterpolationToken(token)) {
			const action = interpolationAction(token, state, allStates, {
				...(launchArgs === undefined ? {} : { launchArgs }),
				...(onHighlightInput === undefined ? {} : { onHighlightInput }),
				...(onHighlightReply === undefined ? {} : { onHighlightReply }),
				...(onHighlightRef === undefined ? {} : { onHighlightRef }),
			});
			parts.push(<InterpolationToken key={`${token}:${match.index}`} token={token} action={action} inline />);
		} else {
			parts.push(match[0]);
		}
		lastIndex = match.index + match[0].length;
		match = pattern.exec(text);
	}
	if (lastIndex < text.length) {
		parts.push(text.slice(lastIndex));
	}
	return <>{parts}</>;
}

export function AgentInfoCard({
	state,
	allStates,
	launchArgs,
	onHighlightInput,
	onHighlightReply,
	onHighlightRef,
	onHighlightArtifact,
}: {
	state: HyperchartStateInfo;
	allStates: HyperchartStateInfo[];
	launchArgs?: Readonly<Record<string, HyperchartLaunchArgumentInfo>>;
	onHighlightInput?: (name: string) => void;
	onHighlightReply?: (stateId: string, path: string) => void;
	onHighlightRef?: (value: string) => void;
	onHighlightArtifact?: (stateId: string, artifactName: string) => void;
}) {
	const effectiveModel = state.resolvedModel ?? state.model;
	const effectiveTools = state.resolvedTools ?? state.tools;
	const modelTitle =
		state.role === undefined
			? effectiveModel
			: effectiveModel === undefined
				? `Role ${state.role} is not resolved`
				: `Role ${state.role} resolves to ${effectiveModel}`;
	const inlineProps = {
		state,
		allStates,
		...(launchArgs === undefined ? {} : { launchArgs }),
		...(onHighlightInput === undefined ? {} : { onHighlightInput }),
		...(onHighlightReply === undefined ? {} : { onHighlightReply }),
		...(onHighlightRef === undefined ? {} : { onHighlightRef }),
	};
	return (
		<div className="rounded-lg border border-blue-500/20 bg-blue-500/10 p-2">
			<div className="flex min-w-0 flex-wrap items-center gap-1.5">
				{state.agent !== undefined && hasInterpolation(state.agent) ? (
					<span className="max-w-full rounded border border-blue-500/35 bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--hc-blue-text)]">
						@<InlineInterpolatedText text={state.agent} {...inlineProps} />
					</span>
				) : (
					<span
						className="max-w-full truncate rounded border border-blue-500/35 bg-blue-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--hc-blue-text)]"
						title={`@${state.agent}`}
					>
						@{state.agent}
					</span>
				)}
				{state.role && (
					<span className="rounded border border-violet-500/30 bg-violet-500/10 px-1.5 py-0.5 text-[10px] text-[var(--hc-purple-text)]">
						role {state.role}
					</span>
				)}
				{effectiveModel !== undefined ? (
					hasInterpolation(effectiveModel) ? (
						<span className="max-w-full rounded border border-[var(--border-secondary)] px-1.5 py-0.5 text-[10px] text-[var(--text-tertiary)]">
							<InlineInterpolatedText text={effectiveModel} {...inlineProps} />
						</span>
					) : (
						<span
							className="max-w-full truncate rounded border border-[var(--border-secondary)] px-1.5 py-0.5 text-[10px] text-[var(--text-tertiary)]"
							title={modelTitle}
						>
							{effectiveModel}
						</span>
					)
				) : state.role !== undefined ? (
					<span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 text-[10px] text-[var(--hc-amber-text)]">
						model unresolved
					</span>
				) : null}
				{state.thinking &&
					(hasInterpolation(state.thinking) ? (
						<span className="rounded border border-[var(--border-secondary)] px-1.5 py-0.5 text-[10px] text-[var(--text-tertiary)]">
							think <InlineInterpolatedText text={state.thinking} {...inlineProps} />
						</span>
					) : (
						<span className="rounded border border-[var(--border-secondary)] px-1.5 py-0.5 text-[10px] text-[var(--text-tertiary)]">
							think {state.thinking}
						</span>
					))}
				{state.artifacts?.length ? (
					<span className="rounded border border-purple-500/30 bg-purple-500/10 px-1.5 py-0.5 text-[10px] text-[var(--hc-purple-text)]">
						{state.artifacts.length} artifacts
					</span>
				) : null}
				{state.replySchema && (
					<span className="rounded border border-emerald-500/30 bg-emerald-500/10 px-1.5 py-0.5 text-[10px] text-[var(--hc-green-text)]">
						reply {schemaLabel(state.replySchema)}
					</span>
				)}
			</div>
			{state.agentDescription ? (
				<p className="mt-2 text-xs leading-relaxed text-[var(--text-secondary)]">{state.agentDescription}</p>
			) : null}
			{state.agentDefinitionUnavailable === true ? (
				<div
					role="alert"
					className="mt-2 rounded-md border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-[11px] text-[var(--hc-amber-text)]"
				>
					Agent definition could not be loaded. Model, thinking, tools, and system prompt are unavailable; this state
					cannot run.
				</div>
			) : null}
			<div className="mt-2">
				<div className="mb-1 flex flex-wrap items-center gap-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">
					<span>tools</span>
					{state.toolset !== undefined && (
						<span className="rounded border border-violet-500/25 bg-violet-500/10 px-1 py-0.5 font-mono normal-case tracking-normal text-[var(--hc-purple-text)]">
							toolset {state.toolset}
						</span>
					)}
				</div>
				<div className="flex flex-wrap gap-1">
					{state.agentDefinitionUnavailable === true ? (
						<span className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--hc-amber-text)]">
							unavailable
						</span>
					) : effectiveTools === undefined && state.toolset !== undefined ? (
						<span className="rounded border border-amber-500/25 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--hc-amber-text)]">
							toolset unresolved
						</span>
					) : effectiveTools === undefined ? (
						<span className="rounded border border-[var(--border-secondary)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
							host default tools
						</span>
					) : effectiveTools.length > 0 ? (
						effectiveTools.map((tool) => (
							<span
								key={tool}
								className="rounded bg-[var(--bg-tertiary)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-tertiary)]"
							>
								{tool}
							</span>
						))
					) : (
						<span className="rounded border border-[var(--border-secondary)] px-1.5 py-0.5 font-mono text-[10px] text-[var(--text-muted)]">
							no tools
						</span>
					)}
				</div>
			</div>
			{state.onFail !== undefined && (
				<div className="mt-2 text-[11px] text-[var(--text-secondary)]">
					<span className="text-[var(--text-muted)]">Agent onFail: </span>
					{state.onFail.nudge === 0 && state.onFail.restart === 0
						? "fail immediately"
						: `nudges/session: ${state.onFail.nudge} · restarts: ${state.onFail.restart}`}
				</div>
			)}
			{state.reads?.length ? (
				<div className="mt-2">
					<div className="mb-1 text-[10px] uppercase tracking-wide text-[var(--text-muted)]">reads</div>
					<div className="grid min-w-0 gap-1.5">
						{state.readArtifacts?.map((artifact) => {
							const { sourceState } = artifact;
							const typeName =
								artifact.name
									.split(/[^A-Za-z0-9_$]+/)
									.filter(Boolean)
									.map((part) => `${part.charAt(0).toUpperCase()}${part.slice(1)}`)
									.join("") || "Artifact";
							return (
								<ArtifactRow
									key={`${sourceState ?? ""}:${artifact.name}`}
									kind={artifact.readKind === "join" ? "join" : "single"}
									label={`${sourceState ?? "artifact"} → ${artifact.name}`}
									{...(artifact.path ? { detail: artifact.path } : {})}
									typeText={`type ${typeName} = ${schemaTypeText(artifact.schema)};`}
									{...(sourceState !== undefined && onHighlightArtifact !== undefined
										? { onClick: () => onHighlightArtifact(sourceState, artifact.name) }
										: {})}
								/>
							);
						})}
						{state.reads
							.filter((read) => !/^(?:artifactOf|joinArtifactOf)\(/.test(read))
							.map((read) =>
								hasInterpolation(read) ? (
									<TemplateTextBlock
										key={read}
										text={read}
										state={state}
										allStates={allStates}
										{...(launchArgs === undefined ? {} : { launchArgs })}
										nowrap
										compact
										{...(onHighlightInput === undefined ? {} : { onHighlightInput })}
										{...(onHighlightReply === undefined ? {} : { onHighlightReply })}
										{...(onHighlightRef === undefined ? {} : { onHighlightRef })}
									/>
								) : (
									<PathChip key={read} value={read} />
								),
							)}
					</div>
				</div>
			) : null}
		</div>
	);
}
