import { mkdirSync, mkdtempSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";

/** Tests never use an inherited SDK root as scratch space, including on a clean checkout. */
export function scheduleInstance() {
	let parent = realpathSync(resolve(import.meta.dirname, "../../../.."));
	for (const part of [".local", "tmp", "scheduled-implementation"]) {
		parent = join(parent, part);
		mkdirSync(parent, { recursive: true });
		if (realpathSync(parent) !== parent) throw new Error("Scheduled test directory is redirected");
	}
	return mkdtempSync(join(parent, "instance-"));
}
