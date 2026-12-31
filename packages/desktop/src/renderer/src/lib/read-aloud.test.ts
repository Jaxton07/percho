// @vitest-environment happy-dom
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { readAloud, setDictating, spokenChunks, stopReading } from "./read-aloud";

const localEn = { lang: "en-US", localService: true },
	localZh = { lang: "zh-CN", localService: true };
const synth = Object.assign(new EventTarget(), { getVoices: vi.fn(), speak: vi.fn(), cancel: vi.fn() });
beforeEach(() => {
	vi.resetAllMocks();
	synth.getVoices.mockReturnValue([localEn, localZh]);
	vi.stubGlobal("speechSynthesis", synth);
	vi.stubGlobal(
		"SpeechSynthesisUtterance",
		class {
			constructor(readonly text: string) {}
		},
	);
});
afterEach(() => {
	setDictating(false);
	stopReading();
	vi.unstubAllGlobals();
});

it("reads Markdown prose in bounded chunks and skips fenced code, images and URLs", () => {
	expect(
		spokenChunks("# 确认。\n~~~js\nconst x=123\n~~~\n[More](https://example.com) here. ![alt](image.png)"),
	).toEqual([
		{ lang: "zh", text: "确认。" },
		{ lang: "en", text: "More here." },
	]);
	const long = spokenChunks("字".repeat(410));
	expect(long).toHaveLength(3);
	expect(long.every((c) => c.text.length <= 180)).toBe(true);
	expect(long.map((c) => c.text).join("")).toBe("字".repeat(410));
});

it("waits for local voices and switches languages at sentence boundaries", () => {
	const done = vi.fn();
	synth.getVoices.mockReturnValueOnce([]);
	readAloud("你好。Hello.", done);
	expect(synth.speak).not.toHaveBeenCalled();
	synth.dispatchEvent(new Event("voiceschanged"));
	expect(synth.speak.mock.calls[0]?.[0].voice).toBe(localZh);
	synth.speak.mock.calls[0]?.[0].onend();
	expect(synth.speak.mock.calls[1]?.[0].voice).toBe(localEn);
	synth.speak.mock.calls[1]?.[0].onend();
	expect(done).toHaveBeenCalledExactlyOnceWith(false);
});

it("never selects remote voices or an unspecified default", () => {
	const done = vi.fn();
	synth.getVoices.mockReturnValue([{ ...localEn, localService: false, default: true }, localZh]);
	readAloud("Hello", done);
	expect(done).toHaveBeenCalledExactlyOnceWith(true);
	expect(synth.speak).not.toHaveBeenCalled();
});

it("stops between sentences and cannot play into an active dictation", () => {
	const done = vi.fn();
	const stop = readAloud("Hello. 下一句。", done);
	stop();
	synth.speak.mock.calls[0]?.[0].onend();
	expect(done).toHaveBeenCalledExactlyOnceWith(false);
	setDictating(true);
	readAloud("New request", vi.fn());
	expect(synth.speak).toHaveBeenCalledOnce();
});

it("prefers installed narrators to an alphabetical character voice and uses the chosen rate", () => {
	const first = { ...localEn, name: "Albert", default: true };
	const voice = { ...localEn, name: "Samantha" };
	synth.getVoices.mockReturnValue([first, voice]);
	readAloud("Good morning! How are you?", vi.fn());
	expect(synth.speak.mock.calls[0]?.[0]).toMatchObject({
		voice,
		rate: 0.95,
		text: "Good morning! How are you?",
	});
});

it("uses a higher quality local voice, supports manual choice and ignores a removed or remote one", () => {
	const normal = { ...localZh, name: "婷婷", default: true, voiceURI: "basic" };
	const enhanced = { ...localZh, name: "婷婷（增强）", voiceURI: "better" };
	const remote = { ...localZh, localService: false, name: "Cloud", voiceURI: "cloud" };
	synth.getVoices.mockReturnValue([normal, remote, enhanced]);
	for (const [id, expected] of [
		["basic", normal],
		["deleted", enhanced],
		["cloud", enhanced],
	] as const) {
		readAloud("好。", vi.fn(), { en: "", zh: JSON.stringify(["zh-CN", id]), rate: 1.1 });
		expect(synth.speak.mock.calls.at(-1)?.[0]).toMatchObject({ voice: expected, rate: 1.1 });
	}
});

it("keeps versions, decimals, initials and same-language sentences together", () => {
	expect(spokenChunks("今天试试 API 3.14。版本 1.2.3 已发布！Dr. Smith uses Node.js. It works!")).toEqual([
		{ lang: "zh", text: "今天试试 API 3.14。版本 1.2.3 已发布！" },
		{ lang: "en", text: "Dr. Smith uses Node.js. It works!" },
	]);
	expect(spokenChunks("先看这个，Please try again tomorrow，然后告诉我。").map((c) => c.lang)).toEqual([
		"zh",
		"en",
		"zh",
	]);
	const text = "What should we do next? ".repeat(30).trim();
	const chunks = spokenChunks(text);
	expect(chunks.every((c) => c.text.length <= 180)).toBe(true);
	expect(chunks.map((c) => c.text).join(" ")).toBe(text);
});

it("plays neural speech in order with at most one segment of lookahead and no system audio", async () => {
	const done = vi.fn();
	const readSpeech = vi
		.fn()
		.mockResolvedValue({ state: "audio", sampleRate: 16000, samples: new Float32Array([0.1]) });
	vi.stubGlobal("pi", { readSpeech });
	const close = vi.fn().mockResolvedValue(undefined);
	const starts: number[] = [];
	const clips: { onended?: () => void }[] = [];
	vi.stubGlobal(
		"AudioContext",
		class {
			currentTime = 0;
			close = close;
			async resume() {}
			createBuffer() {
				return { duration: 2, getChannelData: () => new Float32Array(1) };
			}
			createBufferSource() {
				const source = {
					onended: undefined,
					connect() {},
					start(time: number) {
						starts.push(time);
					},
				};
				clips.push(source);
				return source;
			}
		},
	);
	readAloud("你好。Good morning.\n再见。", done, { en: "", zh: "", rate: 1.1 });
	await vi.waitFor(() => expect(clips).toHaveLength(2));
	expect(starts).toEqual([0, 2.08]);
	expect(readSpeech.mock.calls.map((c) => c[0].lang)).toEqual(["zh", "en"]);
	expect(readSpeech.mock.calls[0]?.[0]).toMatchObject({ text: "你好。", speed: 1.1, last: false });
	clips[0]?.onended?.();
	await vi.waitFor(() => expect(clips).toHaveLength(3));
	expect(readSpeech.mock.calls[2]?.[0]).toMatchObject({ lang: "zh", last: true });
	expect(done).not.toHaveBeenCalled();
	clips[1]?.onended?.();
	clips[2]?.onended?.();
	await vi.waitFor(() => expect(done).toHaveBeenCalledExactlyOnceWith(false));
	expect(close).toHaveBeenCalledOnce();
	expect(synth.speak).not.toHaveBeenCalled();
});

it("cancels inference before the first result and ignores its late reply", async () => {
	const done = vi.fn();
	let resolve: ((value: unknown) => void) | undefined;
	const readSpeech = vi
		.fn()
		.mockImplementationOnce(
			() =>
				new Promise((r) => {
					resolve = r;
				}),
		)
		.mockResolvedValue({ state: "cancelled" });
	vi.stubGlobal("pi", { readSpeech });
	const stop = readAloud("你好。", done);
	stop();
	expect(readSpeech).toHaveBeenLastCalledWith({ action: "cancel", id: readSpeech.mock.calls[0]?.[0].id });
	resolve?.({ state: "missing" });
	await Promise.resolve();
	expect(synth.speak).not.toHaveBeenCalled();
	expect(done).toHaveBeenCalledExactlyOnceWith(false);
});

it("only uses system speech when explicitly requested on desktop", async () => {
	const readSpeech = vi.fn().mockResolvedValue({ state: "missing" });
	vi.stubGlobal("pi", { readSpeech });
	const done = vi.fn();
	readAloud("Hello", done);
	await vi.waitFor(() => expect(done).toHaveBeenCalledWith(true));
	expect(synth.speak).not.toHaveBeenCalled();
	readAloud("Goodbye", vi.fn(), { en: "", zh: "", rate: 1, engine: "system" });
	expect(readSpeech).toHaveBeenCalledOnce();
	expect(synth.speak).toHaveBeenCalledOnce();
});

it("limits neural synthesis to short segments and preserves all Chinese text", () => {
	const text = "早上好，今天想先做点什么？上次的修改已经保存了，我们可以接着往下看。".repeat(3);
	const chunks = spokenChunks(text, true);
	expect(chunks[0]?.text).toBe("早上好，今天想先做点什么？");
	expect(chunks.every((c) => c.text.length <= 24)).toBe(true);
	expect(chunks.map((c) => c.text).join("")).toBe(text);
});

it("balances a long sentence at a comma instead of leaving a one-word tail", () => {
	const first = "我们现在就来试一下，";
	const second = "看看新的本地语音听起来怎么样。";
	expect(spokenChunks(first + second, true).map((p) => p.text)).toEqual([first, second]);
	expect(spokenChunks("字".repeat(25), true).map((p) => p.text.length)).toEqual([13, 12]);
});
