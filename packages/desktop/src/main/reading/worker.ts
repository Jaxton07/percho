import { createSynthesizer } from "./synthesizer";

const dir = process.argv[2];
if (!dir) throw new Error("Missing reading directory");
const synthesize = createSynthesizer(dir, process.argv[3]);
process.parentPort.on("message", ({ data }) => {
	process.parentPort.postMessage(synthesize(data));
});
