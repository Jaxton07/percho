import { appendFile } from "node:fs/promises";
import { SessionTraces } from "../../src/session/traces";

const root = process.argv[2];
const closing = process.argv[3] === "close-cycles";
let release!: () => void;
const held = new Promise<void>((resolve) => {
	release = resolve;
});
let entered = false;
const traces = new SessionTraces({
	limits: {
		maxBufferBytes: closing ? 8 * 1024 ** 2 : 8192,
		batchBytes: 1024,
		closeTimeoutMs: closing ? 1 : 2000,
	},
	io: {
		append: async (file, data) => {
			entered = true;
			await held;
			await appendFile(file, data);
		},
	},
});
await traces.start("stress", root);
traces.recordCustom("stress", "begin", { text: "x".repeat(1500) });
while (!entered) await new Promise((resolve) => setTimeout(resolve, 1));
async function closeCycle(cycle: number) {
	const id = `transient-${cycle}`;
	await traces.start(id, root);
	for (let i = 0; i < 20000; i++) traces.recordCustom(id, "progress", { i });
	await traces.stop(id);
}
if (closing) {
	await traces.start("keeper", root);
	traces.recordCustom("keeper", "pending", null);
	await closeCycle(0);
} else for (let i = 0; i < 10000; i++) traces.recordCustom("stress", "progress", { i });
global.gc?.();
const before = process.memoryUsage().heapUsed;
if (closing) for (let cycle = 1; cycle <= 50; cycle++) await closeCycle(cycle);
else for (let i = 0; i < 1000000; i++) traces.recordCustom("stress", "progress", { i });
global.gc?.();
const growth = process.memoryUsage().heapUsed - before;
const snapshot = traces.snapshot();
release();
await traces.disposeAll();
console.log(
	JSON.stringify({
		growth,
		dropped: snapshot.droppedEvents,
		payload: snapshot.queuedBytes + snapshot.inFlightBytes,
	}),
);
