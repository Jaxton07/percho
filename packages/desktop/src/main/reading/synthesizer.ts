import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { join } from "node:path";
import type { ReadingAudio, SpeechSegment } from "@percho/shared";
import { pronounce } from "./pronunciation";

interface Engine {
	generate(params: {
		text: string;
		enableExternalBuffer: boolean;
		generationConfig: { sid: number; speed: number; silenceScale: number };
	}): ReadingAudio;
}

export function createSynthesizer(dir: string, runtime = "sherpa-onnx-node") {
	const { OfflineTts } = createRequire(import.meta.url)(runtime) as {
		OfflineTts: new (options: object) => Engine;
	};
	const file = (name: string) => join(dir, name);
	const lexicon = new Set<string>();
	for (const match of readFileSync(file("lexicon-us-en.txt"), "utf8").matchAll(/^(\S+) /gm)) {
		if (match[1]) lexicon.add(match[1]);
	}
	const engine = new OfflineTts({
		model: {
			kokoro: {
				model: file("model.int8.onnx"),
				voices: file("voices.bin"),
				tokens: file("tokens.txt"),
				lexicon: ["lexicon-us-en.txt", "lexicon-zh.txt"].map(file).join(","),
			},
			numThreads: 2,
			provider: "cpu",
			debug: false,
		},
		maxNumSentences: 1,
		ruleFsts: ["date-zh.fst", "phone-zh.fst", "number-zh.fst"].map(file).join(","),
	});
	return ({ text, sid, speed }: SpeechSegment): ReadingAudio => {
		const { samples, sampleRate } = engine.generate({
			text: pronounce(text, sid < 3, lexicon),
			// Electron requires V8-owned memory for typed arrays returned from native code.
			enableExternalBuffer: false,
			generationConfig: { sid, speed, silenceScale: 0.45 },
		});
		return { samples, sampleRate };
	};
}
