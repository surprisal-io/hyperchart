import type { ArtifactVersionAst, GatePayloadAst } from "./types.js";
import { isArtifactOfAst, isInputRef } from "./types.js";
import type {
	ActionStateAst,
	ActorDefinitionAst,
	ActorEndpointDeclarationAst,
	ActorWorkflowStateAst,
	ArtifactAst,
	ArtifactOfAst,
	ChartAst,
	GuardRefAst,
	InputRef,
	JoinArtifactOfAst,
	JoinResultOfAst,
	JsonSchema,
	JsonValue,
	OnReenterAst,
	SchemaAst,
	StateActionAst,
	StatePath,
	TemplateAst,
	TransitionAst,
	TransitionInputAst,
} from "./types.js";

const DSL_INDENT = "\t";

export function hyperchartSource(ast: ChartAst, selectedStateId: StatePath | null = null): string {
	if (selectedStateId === null) {
		const actorBindings = new Map(
			Object.keys(ast.actors)
				.sort()
				.map((path, index) => [path, `actorDeclaration${index + 1}`]),
		);
		if (actorBindings.size === 0) {
			return `chart(${chartDsl(ast, actorBindings)})`;
		}
		// Allocate every static capability before evaluating any actor body. This keeps
		// actor-to-actor send cycles representable without strings or temporal-dead-zone
		// failures; Object.create(null) is intentionally typed as `any` in generated TS.
		const placeholders = [...actorBindings.values()]
			.map((binding) => `const ${binding} = Object.create(null);`)
			.join("\n");
		const declarations = [...actorBindings]
			.map(([path, binding]) => `Object.assign(${binding}, ${actorDeclarationDsl(ast.actors[path]!, actorBindings)});`)
			.join("\n");
		return `(() => {\n${indentDslValue(`${placeholders}\n${declarations}`)}\n\treturn chart(${indentDslValue(chartDsl(ast, actorBindings))});\n})()`;
	}
	const actorBindings = new Map(
		Object.keys(ast.actors)
			.sort()
			.map((path, index) => [path, `actorDeclaration${index + 1}`]),
	);
	const actor = ast.actors[selectedStateId];
	if (actor !== undefined) {
		return `${objectKeyDsl(actor.name)}: ${actorDeclarationDsl(actor, actorBindings)}`;
	}
	const actorOwner = Object.values(ast.actors)
		.filter((candidate) => selectedStateId.startsWith(`${candidate.path}.`))
		.sort((left, right) => right.path.length - left.path.length)[0];
	if (actorOwner !== undefined) {
		const workerPrefix = actorOwner.kind === "actorPool" ? "$worker." : "";
		const localState = selectedStateId
			.slice(actorOwner.path.length + 1)
			.replace(new RegExp(`^${workerPrefix.replace("$", "\\$")}`), "");
		const actorState = actorDefinition(actorOwner).states[localState];
		if (actorState !== undefined) {
			return `${objectKeyDsl(localState)}: ${actorStateDsl(actorState, actorBindings)}`;
		}
	}
	const state = ast.states[selectedStateId];
	if (state === undefined) {
		return "undefined";
	}
	return `${objectKeyDsl(state.id)}: ${stateDsl(ast, selectedStateId, actorBindings)}`;
}

export function hyperchartStateSources(ast: ChartAst): Record<StatePath, string> {
	return Object.fromEntries(Object.keys(ast.states).map((path) => [path, hyperchartSource(ast, path)]));
}

function childStatePaths(ast: ChartAst, parent: StatePath | undefined): StatePath[] {
	return Object.entries(ast.states).flatMap(([path, state]) => (state.parent === parent ? [path] : []));
}

function indentDslValue(value: string): string {
	return value.replace(/\n/g, `\n${DSL_INDENT}`);
}

function objectKeyDsl(key: string): string {
	return /^[A-Za-z_$][\w$]*$/.test(key) ? key : JSON.stringify(key);
}

function stringDsl(value: string): string {
	if (value.includes("\n")) {
		return `\`${value.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${")}\``;
	}
	return JSON.stringify(value);
}

function objectDsl(entries: Array<[string, string | undefined]>): string {
	const present = entries.filter((entry): entry is [string, string] => entry[1] !== undefined);
	if (present.length === 0) {
		return "{}";
	}
	return `{\n${present.map(([key, value]) => `${DSL_INDENT}${objectKeyDsl(key)}: ${indentDslValue(value)},`).join("\n")}\n}`;
}

function arrayDsl(values: string[]): string {
	if (values.length === 0) {
		return "[]";
	}
	const inline = `[${values.join(", ")}]`;
	if (!values.some((value) => value.includes("\n")) && inline.length <= 100) {
		return inline;
	}
	return `[\n${values.map((value) => `${DSL_INDENT}${indentDslValue(value)},`).join("\n")}\n]`;
}

function recoveryPolicyDsl(policy: { nudge: number; restart: number }): string {
	return objectDsl([
		["nudge", String(policy.nudge)],
		["restart", String(policy.restart)],
	]);
}

function chartDsl(ast: ChartAst, actorBindings: ReadonlyMap<StatePath, string>): string {
	return objectDsl([
		["kind", stringDsl("chart")],
		["id", stringDsl(ast.id)],
		["recovery", recoveryPolicyDsl(ast.recovery)],
		[
			"args",
			ast.args === undefined
				? undefined
				: objectDsl(
						Object.entries(ast.args).map(([name, metadata]) => [
							name,
							objectDsl([
								["description", metadata.description === undefined ? undefined : stringDsl(metadata.description)],
								["schema", metadata.schema === undefined ? undefined : schemaDsl(metadata.schema)],
								["default", metadata.default === undefined ? undefined : jsonValueDsl(metadata.default)],
							]),
						]),
					),
		],
		[
			"completions",
			Object.keys(ast.completions).length === 0
				? undefined
				: objectDsl(
						Object.entries(ast.completions).map(([name, declaration]) => [
							name,
							`completion(${objectDsl([
								["event", stringDsl(declaration.event)],
								["schema", schemaDsl(declaration.schema)],
							])})`,
						]),
					),
		],
		["actors", actorsDsl(ast, undefined, actorBindings)],
		["initial", stringDsl(ast.initial)],
		["states", statesDsl(ast, undefined, actorBindings)],
	]);
}

export function hyperchartValueSource(value: import("./types.js").ValueAst | GatePayloadAst): string {
	if (value === null || typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return JSON.stringify(value);
	}
	if (Array.isArray(value)) {
		return arrayDsl(value.map(hyperchartValueSource));
	}
	if (isInputRef(value)) {
		return inputRefDsl(value);
	}
	if (isArtifactOfAst(value)) {
		return artifactOfDsl(value);
	}
	return objectDsl(Object.entries(value).map(([key, child]) => [key, hyperchartValueSource(child)]));
}

function jsonValueDsl(value: JsonValue): string {
	if (value === null) {
		return "null";
	}
	if (typeof value === "string") {
		return stringDsl(value);
	}
	if (typeof value === "number" || typeof value === "boolean") {
		return String(value);
	}
	if (Array.isArray(value)) {
		return arrayDsl(value.map(jsonValueDsl));
	}
	return objectDsl(Object.entries(value).map(([key, child]) => [key, jsonValueDsl(child)]));
}

function statesDsl(
	ast: ChartAst,
	parent: StatePath | undefined,
	actorBindings: ReadonlyMap<StatePath, string>,
): string {
	return objectDsl(
		childStatePaths(ast, parent).map((path) => [ast.states[path]?.id ?? path, stateDsl(ast, path, actorBindings)]),
	);
}

function actorsDsl(
	ast: ChartAst,
	owner: StatePath | undefined,
	actorBindings: ReadonlyMap<StatePath, string>,
): string | undefined {
	const declarations = Object.values(ast.actors).filter((actor) => actor.owner === owner);
	if (declarations.length === 0) {
		return undefined;
	}
	return objectDsl(
		declarations.map((actor) => [
			actor.name,
			actorBindings.get(actor.path) ?? actorDeclarationDsl(actor, actorBindings),
		]),
	);
}

function actorDefinition(actor: ActorEndpointDeclarationAst): ActorDefinitionAst {
	return actor.kind === "actorPool" || actor.kind === "actorMap"
		? actor.worker
		: { input: actor.input, protocol: actor.protocol, initial: actor.initial, states: actor.states };
}

function actorDeclarationDsl(
	actor: ActorEndpointDeclarationAst,
	actorBindings: ReadonlyMap<StatePath, string>,
): string {
	const definition = actorDefinition(actor);
	const protocol = `protocol(${objectDsl(
		Object.entries(definition.protocol).map(([event, message]) => [
			event,
			`message(${objectDsl([
				["input", schemaDsl(message.input)],
				["reply", message.reply.kind === "single" ? schemaDsl(message.reply.schema) : undefined],
				[
					"replies",
					message.reply.kind === "named"
						? objectDsl(Object.entries(message.reply.schemas).map(([name, schema]) => [name, schemaDsl(schema)]))
						: undefined,
				],
			])})`,
		]),
	)})`;
	const worker = `actor(${objectDsl([
		["input", schemaDsl(definition.input)],
		["protocol", protocol],
		["initial", stringDsl(definition.initial)],
		[
			"states",
			objectDsl(Object.entries(definition.states).map(([id, state]) => [id, actorStateDsl(state, actorBindings)])),
		],
	])})`;
	const template =
		actor.kind === "actorPool"
			? `actorPool(${objectDsl([
					["concurrency", String(actor.concurrency)],
					["worker", worker],
				])})`
			: actor.kind === "actorMap"
				? `actorMap(${worker})`
				: worker;
	return `${template}(${hyperchartValueSource(actor.inputValue)})`;
}

function actorStateDsl(state: ActorWorkflowStateAst, actorBindings: ReadonlyMap<StatePath, string>): string {
	if (state.kind === "receive") {
		return `receive(${objectDsl([["on", objectDsl(Object.entries(state.on).map(([event, target]) => [event, stringDsl(target)]))]])})`;
	}
	if (state.kind === "reply") {
		return `reply(${objectDsl([
			["target", stringDsl(state.target)],
			["event", state.event === undefined ? undefined : stringDsl(state.event)],
			["output", state.output === undefined ? undefined : hyperchartValueSource(state.output)],
		])})`;
	}
	if (state.kind === "send") {
		return `send(${objectDsl([
			["to", state.self === true ? "self()" : (actorBindings.get(state.to) ?? stringDsl(state.to))],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "sendBatch") {
		return `sendBatch(${objectDsl([
			["to", state.self === true ? "self()" : (actorBindings.get(state.to) ?? stringDsl(state.to))],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["inputs", hyperchartValueSource(state.inputs)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "broadcast") {
		return `broadcast(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			[
				"exclude",
				state.excludeSelf === true ? "self()" : state.exclude === undefined ? undefined : agentTextDsl(state.exclude),
			],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "call") {
		return `call(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", state.target === undefined ? undefined : stringDsl(state.target)],
			["transitions", transitionsDsl(state.transitions)],
		])})`;
	}
	if (state.kind === "callBatch") {
		return `callBatch(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["inputs", hyperchartValueSource(state.inputs)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "callAll") {
		return `callAll(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			[
				"exclude",
				state.excludeSelf === true ? "self()" : state.exclude === undefined ? undefined : agentTextDsl(state.exclude),
			],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "state" && state.action.kind === "notify") {
		return `notify(${objectDsl([
			["to", `completionRef(${stringDsl(state.action.to)})`],
			["event", stringDsl(state.action.event)],
			["payload", hyperchartValueSource(state.action.payload)],
			["target", stringDsl(state.transitions.NOTIFIED?.target ?? "")],
		])})`;
	}
	if (state.kind === "state") {
		return objectDsl([
			["kind", stringDsl("state")],
			["input", schemaRecordDsl(state.input)],
			["action", actionDsl(state.action)],
			["emit", emitsDsl(state.emit)],
			["transitions", transitionsDsl(state.transitions)],
			[
				"after",
				state.after === undefined
					? undefined
					: objectDsl([
							["delayMs", String(state.after.delayMs)],
							["target", stringDsl(state.after.target)],
						]),
			],
		]);
	}
	return "undefined";
}

function stateDsl(ast: ChartAst, path: StatePath, actorBindings: ReadonlyMap<StatePath, string>): string {
	const state = ast.states[path];
	if (state === undefined) {
		return "undefined";
	}
	if (state.kind === "final") {
		const factory = state.outcome === "failed" ? "failed" : "final";
		if (state.notify === undefined) {
			return `${factory}()`;
		}
		const notifyEntries: [string, string | undefined][] = [];
		if (state.notify.prompt !== undefined) {
			notifyEntries.push(["prompt", templateDsl(state.notify.prompt)]);
		}
		if (state.notify.artifacts !== undefined) {
			notifyEntries.push(["artifacts", arrayDsl(state.notify.artifacts.map(readDsl))]);
		}
		if (state.notify.scope !== undefined) {
			notifyEntries.push(["scope", stringDsl(state.notify.scope)]);
		}
		const notify = objectDsl(notifyEntries);
		return `${factory}(${objectDsl([["notify", notify]])})`;
	}
	if (state.kind === "state" && state.action.kind === "waitFor") {
		return `waitFor(${objectDsl([
			["from", `completionRef(${stringDsl(state.action.from)})`],
			["event", stringDsl(state.action.event)],
			["target", stringDsl(state.transitions[state.action.event]?.target ?? "")],
		])})`;
	}
	if (state.kind === "state") {
		return objectDsl([
			["kind", stringDsl("state")],
			["input", schemaRecordDsl(state.input)],
			["action", actionDsl(state.action)],
			["emit", emitsDsl(state.emit)],
			["transitions", transitionsDsl(state.transitions)],
			[
				"after",
				state.after === undefined
					? undefined
					: objectDsl([
							["delayMs", String(state.after.delayMs)],
							["target", stringDsl(state.after.target)],
						]),
			],
			["retryFrom", retryFromDsl(state.retryFrom)],
		]);
	}
	if (state.kind === "send") {
		return `send(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "sendBatch") {
		return `sendBatch(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["inputs", hyperchartValueSource(state.inputs)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "broadcast") {
		return `broadcast(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			[
				"exclude",
				state.excludeSelf === true ? "self()" : state.exclude === undefined ? undefined : agentTextDsl(state.exclude),
			],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "call") {
		return `call(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", state.target === undefined ? undefined : stringDsl(state.target)],
			["transitions", transitionsDsl(state.transitions)],
		])})`;
	}
	if (state.kind === "callBatch") {
		return `callBatch(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			["key", state.key === undefined ? undefined : agentTextDsl(state.key)],
			["event", stringDsl(state.event)],
			["inputs", hyperchartValueSource(state.inputs)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "callAll") {
		return `callAll(${objectDsl([
			["to", actorBindings.get(state.to) ?? stringDsl(state.to)],
			[
				"exclude",
				state.excludeSelf === true ? "self()" : state.exclude === undefined ? undefined : agentTextDsl(state.exclude),
			],
			["event", stringDsl(state.event)],
			["input", hyperchartValueSource(state.input)],
			["target", stringDsl(state.target)],
		])})`;
	}
	if (state.kind === "map") {
		return `map(${objectDsl([
			["actors", actorsDsl(ast, path, actorBindings)],
			["input", schemaRecordDsl(state.input)],
			["over", hyperchartValueSource(state.over)],
			["concurrency", state.concurrency === undefined ? undefined : String(state.concurrency)],
			["onReenter", onReenterDsl(state.onReenter)],
			["initial", stringDsl(state.initial)],
			["states", statesDsl(ast, path, actorBindings)],
			["transitions", transitionsDsl(state.transitions)],
			["onDone", stringDsl(state.onDone)],
		])})`;
	}
	if (state.kind === "parallel") {
		return `parallel(${objectDsl([
			["actors", actorsDsl(ast, path, actorBindings)],
			["states", statesDsl(ast, path, actorBindings)],
			["transitions", transitionsDsl(state.transitions)],
			["onDone", stringDsl(state.onDone)],
		])})`;
	}
	return `compound(${objectDsl([
		["actors", actorsDsl(ast, path, actorBindings)],
		["initial", stringDsl(state.initial)],
		["states", statesDsl(ast, path, actorBindings)],
		["transitions", transitionsDsl(state.transitions)],
		...(state.kind === "compound"
			? ([
					["onDone", stringDsl(state.onDone)],
					[
						"after",
						state.after === undefined
							? undefined
							: objectDsl([
									["delayMs", String(state.after.delayMs)],
									["target", stringDsl(state.after.target)],
								]),
					],
				] as Array<[string, string | undefined]>)
			: []),
	])})`;
}

function agentTextDsl(value: string | TemplateAst): string {
	return typeof value === "string" ? stringDsl(value) : (templateDsl(value) ?? stringDsl(""));
}

function actionDsl(action: StateActionAst): string {
	if (action.kind === "agent") {
		const options = objectDsl([
			["task", templateDsl(action.task)],
			["artifacts", artifactsDsl(action.artifacts)],
			["reads", readsDsl(action.reads)],
			["model", action.model === undefined ? undefined : agentTextDsl(action.model)],
			["thinking", action.thinking === undefined ? undefined : agentTextDsl(action.thinking)],
			["tools", action.tools === undefined ? undefined : arrayDsl(action.tools.map(stringDsl))],
			["reply", action.reply === undefined ? undefined : schemaDsl(action.reply)],
			["onFail", recoveryPolicyDsl(action.onFail)],
			[
				"validation",
				action.validation === undefined
					? undefined
					: objectDsl([
							["guard", guardDsl(action.validation.guard)],
							["onFail", recoveryPolicyDsl(action.validation.onFail)],
						]),
			],
			[
				"reentry",
				action.reentry === undefined
					? undefined
					: action.reentry === "restart"
						? stringDsl("restart")
						: objectDsl([["resume", templateDsl(action.reentry.resume)]]),
			],
		]);
		return options === "{}" ? `agent(${agentTextDsl(action.name)})` : `agent(${agentTextDsl(action.name)}, ${options})`;
	}
	if (action.kind === "script") {
		return scriptDsl(action);
	}
	if (action.kind === "tsImport") {
		return importedActionDsl(action);
	}
	if (action.kind === "gate") {
		return `gate(${objectDsl([
			["event", stringDsl(action.event)],
			["payload", hyperchartValueSource(action.payload)],
			["reply", action.reply === undefined ? undefined : schemaDsl(action.reply)],
		])})`;
	}
	if (action.kind === "waitFor") {
		return `waitFor(${objectDsl([
			["from", `completionRef(${stringDsl(action.from)})`],
			["event", stringDsl(action.event)],
		])})`;
	}
	if (action.kind === "notify") {
		return `notify(${objectDsl([
			["to", `completionRef(${stringDsl(action.to)})`],
			["event", stringDsl(action.event)],
			["payload", hyperchartValueSource(action.payload)],
		])})`;
	}
	return `user(${objectDsl([
		["prompt", templateDsl(action.prompt)],
		["options", action.options.length === 0 ? undefined : arrayDsl(action.options.map(stringDsl))],
		["reply", action.reply === undefined ? undefined : schemaDsl(action.reply)],
	])})`;
}

function retryFromDsl(retryFrom: ActionStateAst["retryFrom"]): string | undefined {
	if (retryFrom === undefined) {
		return undefined;
	}
	if (retryFrom.whenCodes === undefined) {
		return stringDsl(retryFrom.state);
	}
	return objectDsl([
		["state", stringDsl(retryFrom.state)],
		["whenCodes", arrayDsl(retryFrom.whenCodes.map(stringDsl))],
	]);
}

function emitsDsl(emits: ActionStateAst["emit"]): string | undefined {
	if (emits === undefined) {
		return undefined;
	}
	return arrayDsl(
		emits.map(
			(emitted) =>
				`emit(${objectDsl([
					["event", stringDsl(emitted.event)],
					["payload", hyperchartValueSource(emitted.payload)],
					["schema", emitted.schema === undefined ? undefined : schemaDsl(emitted.schema)],
				])})`,
		),
	);
}

function scriptDsl(
	value: Extract<StateActionAst, { kind: "script" }> | Extract<GuardRefAst, { kind: "script" }>,
): string {
	const args = "args" in value && value.args.length > 0 ? value.args : undefined;
	const optionEntries: Array<[string, string | undefined]> = [["env", envDsl(value.env)]];
	if ("artifacts" in value) {
		optionEntries.push(["artifacts", artifactsDsl(value.artifacts as Readonly<Record<string, ArtifactAst>>)]);
	}
	if ("reply" in value) {
		optionEntries.push(["reply", value.reply === undefined ? undefined : schemaDsl(value.reply as SchemaAst)]);
	}
	const options = objectDsl(optionEntries);
	const callArgs = [
		stringDsl(value.command),
		...(args === undefined ? (options === "{}" ? [] : ["[]"]) : [arrayDsl(args.map(stringDsl))]),
		...(options === "{}" ? [] : [options]),
	];
	return `script(${callArgs.join(", ")})`;
}

function importedActionDsl(value: Extract<StateActionAst, { kind: "tsImport" }>): string {
	const options = objectDsl([
		["env", envDsl(value.env)],
		["artifacts", artifactsDsl(value.artifacts)],
		["reply", value.reply === undefined ? undefined : schemaDsl(value.reply)],
	]);
	return `tsAction(${stringDsl(value.module)}, ${stringDsl(value.export)}${options === "{}" ? "" : `, ${options}`})`;
}

function guardDsl(value: GuardRefAst): string {
	if (value.kind === "script") {
		return scriptDsl(value);
	}
	const options = objectDsl([["env", envDsl(value.env)]]);
	return `tsImport(${stringDsl(value.module)}, ${stringDsl(value.export)}${options === "{}" ? "" : `, ${options}`})`;
}

function transitionsDsl(transitions: Readonly<Record<string, TransitionAst>>): string | undefined {
	const entries = Object.entries(transitions);
	if (entries.length === 0) {
		return undefined;
	}
	return objectDsl(entries.map(([eventType, transition]) => [eventType, transitionDsl(transition)]));
}

function transitionDsl(transition: TransitionAst): string {
	if (transition.input === undefined || Object.keys(transition.input).length === 0) {
		return stringDsl(transition.target);
	}
	return objectDsl([
		["target", stringDsl(transition.target)],
		["input", transitionInputsDsl(transition.input)],
	]);
}

function transitionInputsDsl(input: Readonly<Record<string, TransitionInputAst>>): string {
	return objectDsl(
		Object.entries(input).map(([name, binding]) => [
			name,
			binding.kind === "event"
				? binding.path === undefined
					? "event()"
					: `event(${stringDsl(binding.path)})`
				: inputRefDsl(binding),
		]),
	);
}

function onReenterDsl(value: OnReenterAst | undefined): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value === "restart") {
		return stringDsl("restart");
	}
	return `resume(${templateDsl(value.message)})`;
}

function templateDsl(value: TemplateAst | undefined): string | undefined {
	if (value === undefined) {
		return undefined;
	}
	if (value.refs.length === 0) {
		return stringDsl(value.strings.join(""));
	}
	const chunks = value.strings.map((chunk) =>
		chunk.replace(/\\/g, "\\\\").replace(/`/g, "\\`").replace(/\$\{/g, "\\${"),
	);
	return `t\`${chunks.reduce((acc, chunk, index) => {
		const ref = value.refs[index];
		return ref === undefined ? `${acc}${chunk}` : `${acc}${chunk}\${${inputRefDsl(ref)}}`;
	}, "")}\``;
}

function inputRefDsl(ref: InputRef): string {
	const rendered = inputRefDslBase(ref);
	return ref.json === true ? `json(${rendered})` : rendered;
}

function inputRefDslBase(ref: InputRef): string {
	switch (ref.kind) {
		case "currentVersion":
			return `currentVersion(${stringDsl(ref.path)})`;
		case "arg":
			return `arg(${stringDsl(ref.name)})`;
		case "result":
			return ref.path === undefined
				? `result(${stringDsl(ref.state)})`
				: `result(${stringDsl(ref.state)}, ${stringDsl(ref.path)})`;
		case "input":
			return ref.path === undefined
				? `input(${stringDsl(ref.name)})`
				: `input(${stringDsl(ref.name)}, ${stringDsl(ref.path)})`;
		case "visit":
			return ref.state === undefined ? "visit()" : `visit(${stringDsl(ref.state)})`;
		case "key":
			return ref.map === undefined ? "key()" : `key(${stringDsl(ref.map)})`;
		case "item":
			if (ref.map !== undefined) {
				return ref.path === undefined
					? `item(${stringDsl(ref.map)})`
					: `item(${stringDsl(ref.map)}, ${stringDsl(ref.path)})`;
			}
			return ref.path === undefined ? "item()" : `item(${stringDsl(ref.path)})`;
		case "actorInput":
			return ref.path === undefined ? "actorInput()" : `actorInput(${stringDsl(ref.path)})`;
		case "actorKey":
			return "actorKey()";
		case "messageInput":
			return ref.path === undefined
				? `messageInput(${stringDsl(ref.message)})`
				: `messageInput(${stringDsl(ref.message)}, ${stringDsl(ref.path)})`;
	}
}

function schemaRecordDsl(input: Readonly<Record<string, SchemaAst>> | undefined): string | undefined {
	if (input === undefined || Object.keys(input).length === 0) {
		return undefined;
	}
	return objectDsl(Object.entries(input).map(([name, schema]) => [name, schemaDsl(schema)]));
}

function schemaDsl(schema: SchemaAst): string {
	return jsonSchemaDsl(schema.schema);
}

const SCHEMA_ANNOTATION_KEYS = new Set([
	"$id",
	"$schema",
	"title",
	"description",
	"default",
	"deprecated",
	"readOnly",
	"writeOnly",
	"examples",
]);

function jsonSchemaDsl(schema: Readonly<JsonSchema>): string {
	if (Array.isArray(schema.enum)) {
		const enumValues = schema.enum;
		const value = enumValues.every((item) => typeof item === "string")
			? `z.enum(${arrayDsl(enumValues.map((item) => stringDsl(String(item))))})`
			: `z.union(${arrayDsl(enumValues.map((item) => `z.literal(${JSON.stringify(item)})`))})`;
		return withSchemaMetadata(schema, value, new Set(["enum"]));
	}
	if ("const" in schema) {
		return withSchemaMetadata(schema, `z.literal(${JSON.stringify(schema.const)})`, new Set(["const"]));
	}
	if (Array.isArray(schema.anyOf)) {
		const value = `z.union(${arrayDsl(schema.anyOf.map((item) => jsonSchemaDsl(item as JsonSchema)))})`;
		return withSchemaMetadata(schema, value, new Set(["anyOf"]));
	}
	if (Array.isArray(schema.oneOf)) {
		const value = `z.union(${arrayDsl(schema.oneOf.map((item) => jsonSchemaDsl(item as JsonSchema)))})`;
		return withSchemaMetadata(schema, value, new Set(["oneOf"]));
	}
	if (Array.isArray(schema.allOf) && schema.allOf.length > 0) {
		const members = schema.allOf.map((item) => jsonSchemaDsl(item as JsonSchema));
		const value = members
			.slice(1)
			.reduce((left, right) => `z.intersection(${left}, ${right})`, members[0] ?? "z.any()");
		return withSchemaMetadata(schema, value, new Set(["allOf"]));
	}
	if (Array.isArray(schema.type) && schema.type.length > 0) {
		const members = schema.type.map((type) => jsonSchemaDsl({ ...schema, type, default: undefined }));
		return withSchemaMetadata(schema, `z.union(${arrayDsl(members)})`, new Set(["type"]));
	}
	if (schema.type === "string") {
		return stringSchemaDsl(schema);
	}
	if (schema.type === "integer") {
		return numberSchemaDsl(schema, true);
	}
	if (schema.type === "number") {
		return numberSchemaDsl(schema, false);
	}
	if (schema.type === "boolean") {
		return withSchemaMetadata(schema, "z.boolean()", new Set(["type"]));
	}
	if (schema.type === "null") {
		return withSchemaMetadata(schema, "z.null()", new Set(["type"]));
	}
	if (schema.type === "array") {
		return arraySchemaDsl(schema);
	}
	if (schema.type === "object" || schema.properties !== undefined || schema.additionalProperties !== undefined) {
		return objectSchemaDsl(schema);
	}
	return withSchemaMetadata(schema, "z.any()", new Set());
}

function stringSchemaDsl(schema: Readonly<JsonSchema>): string {
	let value = "z.string()";
	const supported = new Set(["type"]);
	if (typeof schema.minLength === "number") {
		value += `.min(${schema.minLength})`;
		supported.add("minLength");
	}
	if (typeof schema.maxLength === "number") {
		value += `.max(${schema.maxLength})`;
		supported.add("maxLength");
	}
	if (typeof schema.pattern === "string") {
		value += `.regex(new RegExp(${stringDsl(schema.pattern)}))`;
		supported.add("pattern");
	}
	if (typeof schema.format === "string") {
		const formatMethod: Record<string, string> = {
			email: "email",
			uri: "url",
			uuid: "uuid",
			"date-time": "datetime",
			date: "date",
			time: "time",
		};
		const method = formatMethod[schema.format];
		if (method !== undefined) {
			value += `.${method}()`;
			supported.add("format");
		}
	}
	return withSchemaMetadata(schema, value, supported);
}

function numberSchemaDsl(schema: Readonly<JsonSchema>, integer: boolean): string {
	let value = integer ? "z.number().int()" : "z.number()";
	const supported = new Set(["type"]);
	const exclusiveMinimum = schema.exclusiveMinimum;
	const exclusiveMaximum = schema.exclusiveMaximum;
	if (typeof exclusiveMinimum === "number") {
		value += `.gt(${exclusiveMinimum})`;
		supported.add("exclusiveMinimum");
	} else if (typeof schema.minimum === "number") {
		value += exclusiveMinimum === true ? `.gt(${schema.minimum})` : `.min(${schema.minimum})`;
		supported.add("minimum");
		if (typeof exclusiveMinimum === "boolean") {
			supported.add("exclusiveMinimum");
		}
	}
	if (typeof exclusiveMaximum === "number") {
		value += `.lt(${exclusiveMaximum})`;
		supported.add("exclusiveMaximum");
	} else if (typeof schema.maximum === "number") {
		value += exclusiveMaximum === true ? `.lt(${schema.maximum})` : `.max(${schema.maximum})`;
		supported.add("maximum");
		if (typeof exclusiveMaximum === "boolean") {
			supported.add("exclusiveMaximum");
		}
	}
	if (typeof schema.multipleOf === "number" && schema.multipleOf > 0) {
		value += `.multipleOf(${schema.multipleOf})`;
		supported.add("multipleOf");
	}
	return withSchemaMetadata(schema, value, supported);
}

function arraySchemaDsl(schema: Readonly<JsonSchema>): string {
	const tupleItems = Array.isArray(schema.prefixItems)
		? schema.prefixItems
		: Array.isArray(schema.items)
			? schema.items
			: undefined;
	let value =
		tupleItems === undefined
			? `z.array(${jsonSchemaDsl((schema.items as JsonSchema | undefined) ?? {})})`
			: `z.tuple(${arrayDsl(tupleItems.map((item) => jsonSchemaDsl(item as JsonSchema)))})`;
	const supported = new Set(["type", tupleItems === schema.prefixItems ? "prefixItems" : "items"]);
	if (typeof schema.minItems === "number") {
		value += `.min(${schema.minItems})`;
		supported.add("minItems");
	}
	if (typeof schema.maxItems === "number") {
		value += `.max(${schema.maxItems})`;
		supported.add("maxItems");
	}
	if (schema.uniqueItems === true) {
		value +=
			'.refine((items) => new Set(items.map((item) => JSON.stringify(item))).size === items.length, "Expected unique items")';
		supported.add("uniqueItems");
	}
	return withSchemaMetadata(schema, value, supported);
}

function objectSchemaDsl(schema: Readonly<JsonSchema>): string {
	const properties = schema.properties as Record<string, JsonSchema> | undefined;
	const required = new Set(
		Array.isArray(schema.required) ? schema.required.filter((value): value is string => typeof value === "string") : [],
	);
	const additional = schema.additionalProperties;
	let value: string;
	if (properties !== undefined && Object.keys(properties).length > 0) {
		value = `z.object(${objectDsl(
			Object.entries(properties).map(([name, property]) => {
				const propertyValue = jsonSchemaDsl(property);
				return [name, required.has(name) ? propertyValue : `${propertyValue}.optional()`];
			}),
		)})`;
		if (additional === false) {
			value += ".strict()";
		} else if (typeof additional === "object" && additional !== null) {
			value += `.catchall(${jsonSchemaDsl(additional as JsonSchema)})`;
		} else {
			value += ".loose()";
		}
	} else if (typeof additional === "object" && additional !== null) {
		value = `z.record(z.string(), ${jsonSchemaDsl(additional as JsonSchema)})`;
	} else {
		value = additional === false ? "z.object({}).strict()" : "z.looseObject({})";
	}
	const supported = new Set(["type", "properties", "required", "additionalProperties"]);
	if (typeof schema.minProperties === "number") {
		value += `.refine((object) => Object.keys(object).length >= ${schema.minProperties}, "Expected at least ${schema.minProperties} properties")`;
		supported.add("minProperties");
	}
	if (typeof schema.maxProperties === "number") {
		value += `.refine((object) => Object.keys(object).length <= ${schema.maxProperties}, "Expected at most ${schema.maxProperties} properties")`;
		supported.add("maxProperties");
	}
	return withSchemaMetadata(schema, value, supported);
}

function withSchemaMetadata(schema: Readonly<JsonSchema>, value: string, supported: ReadonlySet<string>): string {
	const unsupported = Object.keys(schema).filter(
		(key) => !supported.has(key) && !SCHEMA_ANNOTATION_KEYS.has(key) && schema[key] !== undefined,
	);
	const warning = unsupported.length === 0 ? "" : ` /* unsupported JSON Schema keywords: ${unsupported.join(", ")} */`;
	const rendered = `${value}${warning}`;
	return "default" in schema && schema.default !== undefined
		? `${rendered}.default(${JSON.stringify(schema.default)})`
		: rendered;
}

function artifactsDsl(artifacts: Readonly<Record<string, ArtifactAst>> | undefined): string | undefined {
	if (artifacts === undefined || Object.keys(artifacts).length === 0) {
		return undefined;
	}
	return objectDsl(Object.entries(artifacts).map(([name, value]) => [name, artifactDsl(value)]));
}

function artifactDsl(value: ArtifactAst): string {
	if (value.source !== undefined) {
		return `artifact(${objectDsl([
			["from", stringDsl(value.source.state)],
			["artifact", value.source.artifact === undefined ? undefined : stringDsl(value.source.artifact)],
			["rollback", value.rollback === undefined ? undefined : String(value.rollback)],
			["ifMissing", value.source.ifMissing === undefined ? undefined : stringDsl(value.source.ifMissing)],
		])})`;
	}
	const path = templateDsl(value.path) ?? stringDsl("");
	return value.shape === undefined ? path : `artifact(${path}, ${schemaDsl(value.shape)})`;
}

function readsDsl(
	reads: readonly (TemplateAst | ArtifactVersionAst | ArtifactOfAst | JoinArtifactOfAst)[] | undefined,
): string | undefined {
	if (reads === undefined || reads.length === 0) {
		return undefined;
	}
	return arrayDsl(reads.map(readDsl));
}

function readDsl(read: TemplateAst | ArtifactVersionAst | ArtifactOfAst | JoinArtifactOfAst): string {
	if (read.kind === "artifactVersion") {
		return `artifactVersion(${inputRefDsl(read.version)})`;
	}
	if (read.kind === "artifactOf") {
		return artifactOfDsl(read);
	}
	if (read.kind === "joinArtifactOf") {
		return joinArtifactOfDsl(read);
	}
	return templateDsl(read) ?? stringDsl("");
}

function artifactOfDsl(read: ArtifactOfAst): string {
	const options = objectDsl([
		["artifact", read.artifact === undefined ? undefined : stringDsl(read.artifact)],
		["select", read.select === undefined ? undefined : stringDsl(read.select)],
		["ifMissing", read.ifMissing === undefined ? undefined : stringDsl(read.ifMissing)],
	]);
	return options === "{}" ? `artifactOf(${stringDsl(read.state)})` : `artifactOf(${stringDsl(read.state)}, ${options})`;
}

function joinArtifactOfDsl(read: JoinArtifactOfAst): string {
	const options = objectDsl([["artifact", read.artifact === undefined ? undefined : stringDsl(read.artifact)]]);
	return options === "{}"
		? `joinArtifactOf(${stringDsl(read.state)})`
		: `joinArtifactOf(${stringDsl(read.state)}, ${options})`;
}

function joinResultOfDsl(read: JoinResultOfAst): string {
	const options = objectDsl([["path", read.path === undefined ? undefined : stringDsl(read.path)]]);
	return options === "{}"
		? `joinResultOf(${stringDsl(read.state)})`
		: `joinResultOf(${stringDsl(read.state)}, ${options})`;
}

function envDsl(
	env:
		| Readonly<
				Record<string, string | TemplateAst | ArtifactVersionAst | ArtifactOfAst | JoinArtifactOfAst | JoinResultOfAst>
		  >
		| undefined,
): string | undefined {
	if (env === undefined || Object.keys(env).length === 0) {
		return undefined;
	}
	return objectDsl(
		Object.entries(env).map(([name, value]) => [
			name,
			typeof value === "string"
				? stringDsl(value)
				: value.kind === "joinResultOf"
					? joinResultOfDsl(value)
					: readDsl(value),
		]),
	);
}
