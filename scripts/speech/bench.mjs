// Run each profile in its own process so peak RSS includes the recognizer and initialization.
import { readdirSync, readFileSync, statSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { performance } from "node:perf_hooks";

const [manifest, dir, beam = "1", pad = "0.96", threads = "1"] = process.argv
	.slice(2)
	.filter((a) => a !== "--app");
const app = process.argv.includes("--app")
	? await import("../../packages/desktop/src/main/dictation/recognizer.ts")
	: null;
const sp = createRequire(import.meta.url)("sherpa-onnx-node");
const files = readdirSync(dir);
function select(kind, quantized) {
	const names = files.filter((f) => f.startsWith(kind) && f.endsWith(".onnx"));
	const file = names.find((f) => f.includes("int8") === quantized);
	if (!file) throw new Error(`Missing ${kind} in ${dir}`);
	return join(dir, file);
}
const models = {
	encoder: select("encoder", true),
	decoder: select("decoder", process.env.INT8_DECODER === "1"),
	joiner: select("joiner", true),
};
const tokens = join(dir, "tokens.txt");
const bytes = Object.values({ ...models, tokens }).reduce((n, f) => n + statSync(f).size, 0);
const start = performance.now();
const recognizer = app
	? app.loadRecognizer(dir)
	: new sp.OnlineRecognizer({
			featConfig: { sampleRate: 16000, featureDim: 80 },
			modelConfig: { transducer: models, tokens, numThreads: Number(threads), provider: "cpu", debug: 0 },
			decodingMethod: Number(beam) > 1 ? "modified_beam_search" : "greedy_search",
			maxActivePaths: Number(beam),
			enableEndpoint: 0,
		});
const initMs = performance.now() - start;
function units(text, lang) {
	const words = text.toLowerCase().match(/[a-z0-9]+(?:'[a-z]+)*|\p{Script=Han}/gu) ?? [];
	return lang === "zh" ? Array.from(words.join("")) : words;
}
function edits(a, b) {
	const row = Array.from({ length: b.length + 1 }, (_, i) => i);
	for (const x of a) {
		let diag = row[0]++;
		for (let j = 1; j <= b.length; j++) {
			const last = row[j];
			row[j] = Math.min(last + 1, row[j - 1] + 1, diag + Number(x !== b[j - 1]));
			diag = last;
		}
	}
	return row[b.length];
}
const groups = {};
const tail = [];
let audio = 0,
	elapsed = 0;
for (const { file, reference, lang } of JSON.parse(readFileSync(manifest, "utf8"))) {
	const { samples, sampleRate } = sp.readWave(join(dirname(manifest), file));
	if (sampleRate !== 16000) throw new Error("Expected 16 kHz PCM");
	const begin = performance.now();
	const stream = app ? null : recognizer.createStream();
	const decode = app?.createDecoder(recognizer);
	function feed(block, final = false) {
		if (decode) return decode(final ? undefined : block);
		stream.acceptWaveform({ samples: block, sampleRate });
		if (final) stream.inputFinished();
		while (recognizer.isReady(stream)) recognizer.decode(stream);
		return recognizer.getResult(stream).text;
	}
	let first;
	const blockSize = app ? 2048 : 1600;
	for (let i = 0; i < samples.length; i += blockSize) {
		if (feed(samples.subarray(i, i + blockSize)) && first === undefined) first = (i + blockSize) / 16;
	}
	const end = performance.now();
	const text = feed(new Float32Array(Number(pad) * 16000), true);
	const done = performance.now();
	tail.push(done - end);
	elapsed += done - begin;
	audio += samples.length / 16;
	const ref = units(reference, lang),
		err = edits(ref, units(text, lang));
	groups[lang] ??= { n: 0, errors: 0, units: 0 };
	const group = groups[lang];
	group.n++;
	group.errors += err;
	group.units += ref.length;
	console.log(JSON.stringify({ file, reference, text, err, first }));
}
tail.sort((a, b) => a - b);
console.error(
	JSON.stringify({
		dir,
		app: !!app,
		beam,
		pad,
		threads,
		bytes,
		initMs,
		groups,
		audioMs: audio,
		rtf: elapsed / audio,
		p50tailMs: tail[Math.floor(tail.length * 0.5)],
		p95tailMs: tail[Math.floor(tail.length * 0.95)],
		peakMiB: process.resourceUsage().maxRSS / 1024,
		endMiB: process.memoryUsage.rss() / 1048576,
	}),
);
