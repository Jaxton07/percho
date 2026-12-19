import { randomUUID } from "node:crypto";
import { open, rename, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

async function publish(directory, snapshot) {
	const target = join(directory, "feed-agents.json");
	const temporary = join(directory, `.feed-agents-${randomUUID()}.tmp`);
	const file = await open(temporary, "wx", 0o600);
	try {
		try {
			await file.writeFile(`${JSON.stringify(snapshot)}\n`, "utf8");
		} finally {
			await file.close();
		}
		await rename(temporary, target);
	} finally {
		// On failure, clean up our temporary file only; never delete the destination.
		await rm(temporary, { force: true });
	}
}

const [path, ...extra] = process.argv.slice(2);
if (!path || extra.length || path.startsWith("-")) {
	console.error('Usage: node write-feed.mjs "<plugin data folder>"');
	process.exitCode = 1;
} else {
	const directory = resolve(path);
	const agents = [
		{ name: "Reviewer", task: "Check proposed changes", status: "running" },
		{ name: "Reporter", task: "Prepare a local summary", status: "running" },
	];
	try {
		await publish(directory, { agents });
		console.log("Published running agents.");
		await delay(3000);
		await publish(directory, { agents: agents.map((agent) => ({ ...agent, status: "completed" })) });
		console.log("Published completed agents.");
	} catch (error) {
		console.error("Could not publish feed-agents.json:", error.message);
		process.exitCode = 1;
	}
}
