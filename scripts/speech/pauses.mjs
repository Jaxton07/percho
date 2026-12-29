// Run the actual streaming decoder over two speech files with controlled pauses.
import { createRequire } from "node:module";
import { setImmediate } from "node:timers/promises";
import { createDecoder, loadRecognizer } from "../../packages/desktop/src/main/dictation/recognizer.ts";

const [pack, first, second] = process.argv.slice(2);
const sherpa = createRequire(import.meta.url)("sherpa-onnx-node");
const voice = [first, second].map((file) => {
	const { samples, sampleRate } = sherpa.readWave(file);
	if (sampleRate !== 16000) throw new Error("Expected 16 kHz PCM");
	return samples;
});
const engine = loadRecognizer(pack);
const zero = new Float32Array(2048);
const quiet = zero.map((_, i) => 0.00005 * Math.sin(i));
const memory = () => ({
	rssMiB: process.memoryUsage.rss() / 1048576,
	peakMiB: process.resourceUsage().maxRSS / 1024,
});
if (process.argv.includes("--stress")) {
	let decode = createDecoder(engine);
	for (let i = 0; i < 110; i++) {
		const samples = voice[i % 2];
		for (let j = 0; j < samples.length; j += 2048) {
			decode(samples.subarray(j, j + 2048));
			await setImmediate();
		}
		for (let j = 0; j < 14; j++) decode(zero);
		if (i === 0 || i % 10 === 9) console.log({ segments: i + 1, ...memory(), last: decode(zero).slice(-85) });
		if (i % 40 === 39) {
			decode();
			decode = createDecoder(engine);
		}
	}
	decode();
} else {
	for (const [label, seq] of [
		["silence", Array(160).fill(zero)],
		["low-level tone", Array(160).fill(quiet)],
		["language switch", [voice[0], ...Array(80).fill(zero), voice[1]]],
		["no extra silence", [voice[0]]],
		["long tail", [voice[0], ...Array(80).fill(zero)]],
	]) {
		const start = performance.now(),
			decode = createDecoder(engine);
		let seconds = 0;
		for (const audio of seq) {
			seconds += audio.length / 16000;
			for (let i = 0; i < audio.length; i += 2048) decode(audio.subarray(i, i + 2048));
		}
		const stop = performance.now(),
			result = decode();
		console.log({ label, seconds, runMs: stop - start, tailMs: performance.now() - stop, result });
	}
}
