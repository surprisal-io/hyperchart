import type {
	HyperchartInspectActorDeclaration,
	HyperchartInspectActorMessageDefinition,
	HyperchartInspectAgentValidation,
	HyperchartInspectArtifact,
	HyperchartInspectEnv,
	HyperchartInspectGuard,
	HyperchartInspectOnReenter,
	HyperchartInspectRecoveryPolicy,
	HyperchartInspectResult,
	HyperchartInspectState,
} from "../core/inspect_ast.js";
import type { ActorWorkflowStateAst, ChartAst, StateActionAst, StateAst } from "../core/types.js";
import type { JsonRecord, ProjectionEntity, ProjectionEvidence, ProjectionRelationship } from "./document.js";

/** A chart export of a revision, normalized and inspected. */
export interface ProjectedChart {
	/** Names the chart in every ID: its directory, and its export unless that is the default one. */
	key: string;
	file: string;
	source: string;
	exportName: string;
	/** The strings, numbers and booleans the chart's module exports beside its charts, such as a version. */
	constants: JsonRecord;
	ast: ChartAst;
	inspected: HyperchartInspectResult;
}

type StateNodeAst = StateAst | ActorWorkflowStateAst;

/**
 * Turns a normalized Hyperchart into the entities and relationships of a Projections `graph/v0` document.
 *
 * An entity's `data` holds only what the chart authors on that item: the comparator calls an item
 * modified whenever its `data` changes. Facts Hyperchart derives from other states (the schema behind
 * a map's `over`, the shape of an artifact read from its producer) stay in the document's metadata.
 */

function compact(record: JsonRecord): JsonRecord {
	return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined));
}

function byName<T extends { name: string }>(
	items: readonly T[] | undefined,
	toValue: (item: T) => unknown,
): JsonRecord | undefined {
	if (!items?.length) {
		return undefined;
	}
	return Object.fromEntries(items.map((item) => [item.name, toValue(item)]));
}

function isRef(value: object): value is { kind: string; preview: string } {
	return "kind" in value && typeof value.kind === "string" && "preview" in value && typeof value.preview === "string";
}

/** A payload with every reference written as its DSL call, for example `input("batch")`. */
function payloadText(value: unknown): unknown {
	if (value === null || typeof value !== "object") {
		return value;
	}
	if (Array.isArray(value)) {
		return value.map(payloadText);
	}
	if (isRef(value)) {
		return value.preview;
	}
	return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, payloadText(child)]));
}

function artifactData(artifact: HyperchartInspectArtifact): JsonRecord {
	return compact({
		path: artifact.path,
		from: artifact.sourceState,
		sourceArtifact: artifact.sourceArtifact,
		ifMissing: artifact.ifMissing,
		rollback: artifact.rollback,
		schema: artifact.shape,
	});
}

function envData(env: readonly HyperchartInspectEnv[] | undefined): JsonRecord | undefined {
	return byName(env, (entry) => entry.value ?? "");
}

/** A recovery policy, only where it departs from the chart's own, which is what a state inherits. */
function ownRecovery(
	policy: HyperchartInspectRecoveryPolicy | undefined,
	chartPolicy: HyperchartInspectRecoveryPolicy,
): HyperchartInspectRecoveryPolicy | undefined {
	return policy === undefined || (policy.nudge === chartPolicy.nudge && policy.restart === chartPolicy.restart)
		? undefined
		: policy;
}

function guardData(guard: HyperchartInspectGuard): JsonRecord {
	switch (guard.kind) {
		case "script":
			return compact({
				kind: guard.kind,
				command: [guard.command, ...(guard.args ?? [])].join(" "),
				env: envData(guard.env),
				artifacts: byName(guard.artifacts, artifactData),
				reply: guard.reply,
			});
		case "tsImport":
			return compact({ kind: guard.kind, module: guard.module, export: guard.export, env: envData(guard.env) });
	}
}

function validationData(
	validation: HyperchartInspectAgentValidation | undefined,
	chartPolicy: HyperchartInspectRecoveryPolicy,
): JsonRecord | undefined {
	if (validation === undefined) {
		return undefined;
	}
	const { guard, onFail } = validation;
	return compact({ guard: guardData(guard), onFail: ownRecovery(onFail, chartPolicy) });
}

/** The action settings written in the chart; defaults of the agent's own file belong to its entity. */
function actionData(
	state: HyperchartInspectState,
	action: StateActionAst | undefined,
	chartPolicy: HyperchartInspectRecoveryPolicy,
): JsonRecord | undefined {
	switch (state.kind) {
		case "agent": {
			const authored = action?.kind === "agent" ? action : undefined;
			return compact({
				agent: state.agent,
				model: authored?.model === undefined ? undefined : state.model,
				thinking: authored?.thinking === undefined ? undefined : state.thinking,
				tools: authored?.tools,
				onFail: ownRecovery(state.onFail, chartPolicy),
			});
		}
		case "script":
			return compact({ command: state.command, env: envData(state.env) });
		case "tsImport":
			return compact({
				module: state.module,
				export: state.export,
				env: envData(state.env),
			});
		case "user":
			return action?.kind === "user" && action.options.length > 0 ? { options: action.options } : undefined;
		case "gate":
			return {
				event: state.gateEvent,
				payload: payloadText(state.gatePayload),
			};
		case "waitFor":
		case "notify":
			return compact({
				endpoint: state.completion?.endpoint,
				event: state.completion?.event,
				payload: payloadText(state.completion?.payload ?? null) ?? undefined,
			});
		default:
			return messageData(state.actorMessageDefinition);
	}
}

/** Contracts belong to the receiving actor's protocol, so only the message itself is kept here. */
function messageData(definition: HyperchartInspectActorMessageDefinition | undefined): JsonRecord | undefined {
	if (definition === undefined) {
		return undefined;
	}
	return compact({
		kind: definition.kind,
		to: definition.to,
		key: definition.key,
		exclude: definition.exclude,
		event: definition.event,
		payload: definition.payload?.source,
	});
}

function finalData(finalConfig: HyperchartInspectState["finalConfig"]): JsonRecord | undefined {
	if (finalConfig === undefined) {
		return undefined;
	}
	const { outcome, notify } = finalConfig;
	return compact({
		outcome,
		notify:
			notify === undefined
				? undefined
				: compact({
						prompt: notify.prompt,
						scope: notify.scope,
						artifacts: notify.artifacts?.map((artifact) => `${artifact.sourceState}:${artifact.name}`),
					}),
	});
}

function promptOf(state: HyperchartInspectState): string | undefined {
	return state.kind === "agent" || state.kind === "user" ? state.task : undefined;
}

/** Messaging and waiting states only repeat the contract of the actor or completion they name. */
function hasOwnReply(state: HyperchartInspectState, action: StateActionAst | undefined): boolean {
	return action?.reply !== undefined && state.kind !== "waitFor";
}

function stateData(
	state: HyperchartInspectState,
	node: StateNodeAst | undefined,
	chartPolicy: HyperchartInspectRecoveryPolicy,
): JsonRecord {
	const action = stateAction(node);
	return compact({
		type: state.kind,
		initial: state.initial,
		prompt: promptOf(state),
		action: actionData(state, action, chartPolicy),
		reads: state.reads,
		inputs: byName(state.inputs, (input) => compact({ required: input.required, schema: input.schema })),
		map: state.kind === "map" ? compact({ over: state.over, concurrency: state.concurrency }) : undefined,
		reentry: reentryData(state.reentry ?? state.onReenter),
		retryFrom: node?.kind === "state" ? node.retryFrom : undefined,
		validation: validationData(state.validation, chartPolicy),
		artifacts: byName(state.artifacts, artifactData),
		reply: hasOwnReply(state, action) ? state.reply : undefined,
		emits: state.emits?.map((emitted) =>
			compact({
				event: emitted.event,
				payload: payloadText(emitted.payload),
				schema: emitted.schema,
			}),
		),
		final: finalData(state.finalConfig),
	});
}

function reentryData(reentry: HyperchartInspectOnReenter | undefined): JsonRecord | undefined {
	return reentry === undefined
		? undefined
		: compact({ mode: reentry.mode, message: reentry.mode === "resume" ? reentry.message : undefined });
}

function actorData(actor: HyperchartInspectActorDeclaration): JsonRecord {
	return compact({
		kind: actor.kind,
		initialReceive: actor.initialReceive,
		concurrency: actor.concurrency,
		input: actor.inputSource,
		inputSchema: actor.inputSchema,
		protocol: Object.fromEntries(
			actor.protocol.map((message) => [message.event, { input: message.inputSchema, reply: message.reply }]),
		),
	});
}

/** The normalized AST node behind an inspected state; a state inside an actor lives in its worker. */
export function astNode(ast: ChartAst, state: HyperchartInspectState): StateNodeAst | undefined {
	if (state.actorInternal === undefined) {
		return ast.states[state.id];
	}
	const { declarationPath, localState } = state.actorInternal;
	const actor = ast.actors[declarationPath];
	return (actor?.kind === "actor" ? actor : actor?.worker)?.states[localState];
}

export function stateAction(node: StateNodeAst | undefined): StateActionAst | undefined {
	return node?.kind === "state" ? node.action : undefined;
}

function localName(path: string): string {
	return path.slice(path.lastIndexOf(".") + 1);
}

/** Best-effort line of a state or actor: the only `name:` property of that name in the chart file. */
function lineOf(source: string, name: string): number | undefined {
	const escaped = name.replace(/[$()*+.?[\\\]^{|}]/g, "\\$&");
	const matches = [...source.matchAll(new RegExp(`^[ \\t]*"?${escaped}"?:`, "gm"))];
	const [only] = matches;
	return only !== undefined && matches.length === 1 ? source.slice(0, only.index).split("\n").length : undefined;
}

function chartArguments(args: HyperchartInspectResult["args"]): JsonRecord | undefined {
	return args === undefined || Object.keys(args).length === 0
		? undefined
		: Object.fromEntries(
				Object.entries(args).map(([name, argument]) => [
					name,
					compact({
						description: argument.description,
						default: argument.default,
						schema: argument.schema?.schema,
					}),
				]),
			);
}

function chartData(chart: ProjectedChart): JsonRecord {
	const { ast, inspected, constants } = chart;
	return compact({
		chartId: inspected.chartId,
		file: chart.file,
		export: chart.exportName,
		constants: Object.keys(constants).length === 0 ? undefined : constants,
		initial: ast.initial,
		recovery: inspected.recovery,
		args: chartArguments(inspected.args),
		completions: inspected.completionDeclarations?.map(({ name, event, schema }) => ({ name, event, schema })),
	});
}

/** The entities and relationships of one chart. */
export function chartItems(chart: ProjectedChart): {
	entities: ProjectionEntity[];
	relationships: ProjectionRelationship[];
} {
	const { key, ast, inspected, file, source } = chart;
	const evidence = (name?: string): ProjectionEvidence[] => {
		const line = name === undefined ? undefined : lineOf(source, name);
		return [{ kind: "file", source: file, ...(line !== undefined && { location: { line } }) }];
	};
	const chartEntity = `chart:${key}`;
	const actors = inspected.actorDeclarations ?? [];
	const actorPaths = new Set(actors.map((actor) => actor.declarationPath));
	const entityId = (path: string) => (actorPaths.has(path) ? `actor:${key}/${path}` : `state:${key}/${path}`);
	const parentId = (path: string, scope: string | undefined) => {
		const dot = path.lastIndexOf(".");
		const parent = scope ?? (dot === -1 ? undefined : path.slice(0, dot));
		return parent === undefined ? chartEntity : entityId(parent);
	};

	const entities: ProjectionEntity[] = [
		{
			id: chartEntity,
			kind: "chart",
			label: key,
			data: chartData(chart),
			evidence: evidence(),
		},
	];
	const relationships: ProjectionRelationship[] = [];
	const add = (path: string, scope: string | undefined, kind: string, data: JsonRecord) => {
		const id = entityId(path);
		const where = evidence(localName(path));
		entities.push({ id, kind, label: path, data, evidence: where });
		relationships.push({
			id: `contains:${key}/${path}`,
			kind: "contains",
			from: parentId(path, scope),
			to: id,
			evidence: where,
		});
		return where;
	};

	for (const actor of actors) {
		add(actor.declarationPath, actor.ownerPath, "actor", actorData(actor));
	}
	for (const state of inspected.states) {
		const where = add(
			state.id,
			state.scopeParentId,
			"state",
			stateData(state, astNode(ast, state), inspected.recovery),
		);
		for (const { event, target, input } of state.transitions ?? []) {
			relationships.push({
				id: `transition:${key}/${state.id}:${event}`,
				kind: "transition",
				from: entityId(state.id),
				to: entityId(target),
				data: compact({ event, input }),
				evidence: where,
			});
		}
	}
	return { entities, relationships };
}
