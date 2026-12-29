import { expect, it, vi } from "vitest";
import { cleanTranscript, createDecoder } from "./recognizer";

function setup() {
	let ready = false;
	const acceptWaveform = vi.fn(() => {
		ready = true;
	});
	const inputFinished = vi.fn();
	const createStream = vi.fn(() => ({ acceptWaveform, inputFinished }));
	const getResult = vi.fn().mockReturnValue({ text: "你 好 ， 朋友 " });
	const reset = vi.fn();
	const decode = createDecoder({
		reset,
		createStream,
		isReady: () => ready,
		decode: () => {
			ready = false;
		},
		getResult,
	});
	return { reset, decode, createStream, acceptWaveform, inputFinished, getResult };
}

const silence = new Float32Array(2048);
const soft = new Float32Array(2048).fill(0.0011);
it("skips long silence without allocating a native stream", () => {
	const { decode, createStream } = setup();
	for (let i = 0; i < 100; i++) expect(decode(silence)).toBe("");
	expect(decode()).toBe("");
	expect(createStream).not.toHaveBeenCalled();
});

it("retains onset audio, flushes the tail and starts a new segment after a pause", () => {
	const { reset, decode, createStream, acceptWaveform, inputFinished, getResult } = setup();
	for (let i = 0; i < 40; i++) decode(silence);
	expect(decode(soft)).toBe("你好，朋友");
	expect(acceptWaveform).toHaveBeenCalledTimes(4);
	for (let i = 0; i < 80; i++) decode(silence);
	expect(reset).toHaveBeenCalledOnce();
	expect(acceptWaveform).toHaveBeenCalledTimes(14);
	getResult.mockReturnValue({ text: "English words ." });
	expect(decode(soft)).toBe("你好，朋友 English words.");
	expect(decode()).toBe("你好，朋友 English words.");
	expect(createStream).toHaveBeenCalledOnce();
	expect(inputFinished).toHaveBeenCalledOnce();
	expect(acceptWaveform).toHaveBeenLastCalledWith({ sampleRate: 16000, samples: new Float32Array(15360) });
});

it("normalizes punctuation while preserving English words", () => {
	expect(cleanTranscript("  请 测 试   new code ! ")).toBe("请测试 new code!");
});
