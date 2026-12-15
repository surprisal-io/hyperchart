#!/usr/bin/env node
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";
import { createJiti } from "jiti";

const configPath = process.argv[2];
let rawConfig;
let preloadedConfig;
if (configPath !== undefined) {
	rawConfig = JSON.parse(readFileSync(configPath, "utf8"));
} else {
	const chunks = [];
	for await (const chunk of process.stdin) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk);
	}
	const text = Buffer.concat(chunks).toString("utf8");
	if (text.trim().length === 0) {
		throw new Error("hyperchart runner requires a config on stdin or a config path");
	}
	rawConfig = JSON.parse(text);
	preloadedConfig = rawConfig;
}

const piModules = rawConfig?.piModules;
const codingAgent = requiredModulePath(piModules?.codingAgent, "piModules.codingAgent");
const typebox = requiredModulePath(piModules?.typebox, "piModules.typebox");

const jiti = createJiti(import.meta.url, {
	alias: {
		"@earendil-works/pi-coding-agent": codingAgent,
		typebox,
	},
});
const mod = await jiti.import("./hyperchart_runner.ts");
await mod.main(process.argv.slice(2), preloadedConfig);

function requiredModulePath(value, field) {
	if (typeof value !== "string" || !isAbsolute(value) || !existsSync(value)) {
		throw new Error(`Invalid hyperchart runner config: ${field} must be an existing absolute path`);
	}
	return value;
}
