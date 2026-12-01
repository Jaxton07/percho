import { appendFile } from "node:fs/promises";
import { SessionTraces } from "../../src/session/traces";

const root = process.argv[2];
let release!: () => void;
const held = new Promise<void>((resolve) => {
	release = resolve;
});
let entered = false;
const traces = new SessionTraces({
	limits: { maxBufferBytes: 8192, batchBytes: 1024 },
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
for (let i = 0; i < 10000; i++) traces.recordCustom("stress", "progress", { i });
global.gc?.();
const before = process.memoryUsage().heapUsed;
for (let i = 0; i < 1000000; i++) traces.recordCustom("stress", "progress", { i });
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
