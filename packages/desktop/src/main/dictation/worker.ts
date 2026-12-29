import { createDecoder, loadRecognizer } from "./recognizer";

// Electron utility process. Termination releases native inference memory even if ONNX retains arenas.
const directory = process.argv[2];
if (!directory) throw new Error("Missing speech directory");
const engine = loadRecognizer(directory, process.argv[3]);
let decode: ReturnType<typeof createDecoder> | undefined;
process.parentPort.on("message", ({ data }) => {
	if (data === "start") {
		decode = createDecoder(engine);
		process.parentPort.postMessage("");
		return;
	}
	if (!decode) throw new Error("Missing dictation stream");
	const final = data === "finish";
	const text = decode(final ? undefined : data);
	if (final) decode = undefined;
	process.parentPort.postMessage(text);
});
