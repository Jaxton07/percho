// Standalone worker. Match the SDK's JSONL reader, leaving migration and repair to SessionManager.
import { closeSync, openSync, readSync } from "node:fs";
import { parentPort, workerData } from "node:worker_threads";

const port = parentPort;
if (!port) throw new Error("Session reader requires a parent");
const fd = openSync(workerData.file, "r");
try {
	const buffer = Buffer.allocUnsafe(2 * 1024 * 1024);
	let pending = "";
	const decoder = new TextDecoder("utf-8", { ignoreBOM: true });
	for (;;) {
		const n = readSync(fd, buffer);
		const text = decoder.decode(buffer.subarray(0, n), { stream: n > 0 });
		const rows: unknown[] = [];
		const parse = (line: string) => {
			try {
				const entry = JSON.parse(line);
				if (entry) rows.push(entry);
			} catch {
				/* Like Pi, skip malformed lines, including interrupted writes. */
			}
		};
		let start = 0;
		for (let end = text.indexOf("\n"); end >= 0; end = text.indexOf("\n", start)) {
			parse(pending + text.slice(start, end));
			pending = "";
			start = end + 1;
		}
		pending += text.slice(start);
		if (!n && pending) parse(pending);
		if (rows.length) port.postMessage({ rows });
		if (!n) {
			port.postMessage({ missingNewline: !!pending });
			break;
		}
	}
} finally {
	closeSync(fd);
}
