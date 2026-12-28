import { access } from "node:fs/promises";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";

const packageName = process.argv[2];
/** The last files each package's build writes in its steps; with all of them there, nothing is left to build. */
const outputsByPackage = {
	"@surprisal/hyperchart": [
		"packages/hyperchart/dist/index.js",
		"packages/hyperchart/dist/projection/extract.js",
		"packages/hyperchart/dist/inspector-web/client.js",
		"packages/hyperchart/dist/projection-renderer/index.html",
		"packages/hyperchart/dist/projection-renderer/renderer.json",
	],
	"@surprisal/pi-hyperchart": ["packages/pi-hyperchart/dist/command.js"],
	"@surprisal/pi-durable-hyperchart": ["packages/pi-durable-hyperchart/dist/index.js"],
};
const outputs = outputsByPackage[packageName];
if (outputs === undefined) {
	throw new Error(`Unknown package '${packageName}'`);
}

const root = resolve(import.meta.dirname, "..");
try {
	await Promise.all(outputs.map((output) => access(resolve(root, output))));
	process.exit(0);
} catch {}

run("npm", ["install", "--include=dev", "--ignore-scripts"], root);
if (packageName === "@surprisal/pi-hyperchart" || packageName === "@surprisal/pi-durable-hyperchart") {
	run("npm", ["run", "build", "-w", "@surprisal/hyperchart"], root);
}
run("npm", ["run", "build", "-w", packageName], root);

function run(command, args, cwd) {
	const result = spawnSync(command, args, { cwd, stdio: "inherit" });
	if (result.status !== 0) {
		throw new Error(`${command} ${args.join(" ")} failed with ${result.status}`);
	}
}
