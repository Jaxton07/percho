import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import { type FileEntry, SessionManager } from "@earendil-works/pi-coding-agent";
import { type Fingerprint, fingerprint } from "./source-snapshot";

// Worker startup outweighs parsing small histories. Stream batches back so the UI
// never has to deserialize the entire history in a single message.
export async function openSessionFile(file: string, before: Fingerprint) {
	if (Number(before.stamp.split(":")[0]) < 48 * 1024 * 1024) return SessionManager.open(file);
	const directory = dirname(fileURLToPath(import.meta.url));
	const source = join(directory, "session-open-worker.ts");
	const path = existsSync(source) ? source : join(directory, "session-open-worker.mjs");
	const entries: FileEntry[] = [];
	const missingNewline = await new Promise<boolean>((resolve, reject) => {
		const worker = new Worker(path, {
			workerData: { file },
			execArgv: path.endsWith(".ts") ? ["--experimental-strip-types"] : [],
		});
		let trailing: boolean | undefined;
		worker.on("message", (message: { rows: FileEntry[] } | { missingNewline: boolean }) => {
			if ("rows" in message) {
				for (const row of message.rows) entries.push(row);
			} else trailing = message.missingNewline;
		});
		worker.once("error", reject);
		worker.once("exit", (code) => {
			if (code !== 0 || trailing === undefined) reject(new Error("Session reader exited before completion"));
			else resolve(trailing);
		});
	});
	const after = fingerprint(file);
	if (after.identity !== before.identity || after.stamp !== before.stamp)
		throw new Error("Session changed while opening");
	return SessionManager.openParsed(file, entries, missingNewline);
}
