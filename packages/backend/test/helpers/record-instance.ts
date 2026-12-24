import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

export function recordInstance() {
	let parent = realpathSync(resolve(import.meta.dirname, "../../../.."));
	for (const part of [".local", "tmp", "general-optimization", "record"]) {
		parent = join(parent, part);
		mkdirSync(parent, { recursive: true });
		if (realpathSync(parent) !== parent) throw new Error("Record test directory is redirected");
	}
	return mkdtempSync(join(parent, "instance-"));
}
