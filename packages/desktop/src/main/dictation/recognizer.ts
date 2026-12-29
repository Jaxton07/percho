import { createRequire } from "node:module";
import { join } from "node:path";

interface Stream {
	acceptWaveform(data: { samples: Float32Array; sampleRate: number }): void;
	inputFinished(): void;
}
interface Recognizer {
	createStream(): Stream;
	reset(stream: Stream): void;
	isReady(stream: Stream): boolean;
	decode(stream: Stream): void;
	getResult(stream: Stream): { text: string };
}

/** Normalize spaces introduced by the transducer, keeping spaces between English words. */
export function cleanTranscript(raw: string) {
	return raw
		.trim()
		.replace(/\s+/gu, " ")
		.replace(/\s+([，。、？！：；,.!?;:])/gu, "$1")
		.replace(/([，。、？！：；])\s+/gu, "$1")
		.replace(/(\p{Script=Han})\s+(?=\p{Script=Han})/gu, "$1");
}

export function loadRecognizer(dir: string, runtime = "sherpa-onnx-node") {
	const { OnlineRecognizer } = createRequire(import.meta.url)(runtime) as {
		OnlineRecognizer: new (config: object) => Recognizer;
	};
	return new OnlineRecognizer({
		featConfig: { sampleRate: 16000, featureDim: 80 },
		modelConfig: {
			transducer: {
				encoder: join(dir, "encoder.int8.onnx"),
				decoder: join(dir, "decoder.onnx"),
				joiner: join(dir, "joiner.int8.onnx"),
			},
			tokens: join(dir, "tokens.txt"),
			numThreads: 1,
			provider: "cpu",
			debug: 0,
		},
		decodingMethod: "greedy_search",
		enableEndpoint: 0,
	});
}

const rate = 16000;
const tail = rate * 0.96;
const pause = rate * 1.28;

function isQuiet(samples: Float32Array) {
	let energy = 0;
	for (const value of samples) energy += value * value;
	return energy < samples.length * 0.001 ** 2;
}

/** Bound the work on long pauses. Keep ~384 ms of onset audio, including quiet consonants. */
export function createDecoder(recognizer: Recognizer) {
	let stream: Stream | undefined;
	let paused = true;
	const pre: Float32Array[] = [];
	let quiet = 0;
	let partial = "";
	let committed = "";
	function transcript() {
		return [committed, partial].filter(Boolean).join(" ");
	}
	return (samples?: Float32Array) => {
		const silent = samples && isQuiet(samples);
		if (paused) {
			if (!samples) return committed;
			if (silent) {
				pre.push(samples);
				if (pre.length > 3) pre.shift();
				return committed;
			}
			stream ??= recognizer.createStream();
			paused = false;
			for (const block of pre) stream.acceptWaveform({ samples: block, sampleRate: rate });
			pre.length = 0;
		}
		if (!stream) return committed;
		if (samples) {
			quiet = silent ? quiet + samples.length : 0;
			stream.acceptWaveform({ samples, sampleRate: rate });
		} else {
			stream.acceptWaveform({ samples: new Float32Array(tail), sampleRate: rate });
		}
		const final = !samples || quiet >= pause;
		if (!samples) stream.inputFinished();
		if (recognizer.isReady(stream)) {
			do {
				recognizer.decode(stream);
			} while (recognizer.isReady(stream));
			partial = cleanTranscript(recognizer.getResult(stream).text);
		}
		if (final) {
			committed = transcript();
			// The native stream retains large buffers until GC. Reuse it across long
			// pauses in one dictation only. A new dictation always gets a fresh stream.
			if (samples) recognizer.reset(stream);
			else stream = undefined;
			paused = true;
			partial = "";
			quiet = 0;
		}
		return transcript();
	};
}
