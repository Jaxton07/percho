// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useAudioPacks } from "../../stores/audio-packs";
import { ReadAloudButton } from "../chat/ReadAloudButton";
import { ReadAloudSettings } from "./ReadAloudSettings";

const openWith = vi.hoisted(() => vi.fn());
vi.mock("../../stores/settings", () => ({ useLocalSettingsStore: { getState: () => ({ openWith }) } }));
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
	vi.clearAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	useAudioPacks.setState({ tts: { phase: "checking" }, asr: { phase: "checking" } });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	localStorage.removeItem("percho.read-aloud.v1");
	vi.unstubAllGlobals();
});
async function render() {
	await act(async () => root.render(<ReadAloudSettings />));
}
it("本地朗读可选中英文音色和速度，试听与停止不触发远端声音", async () => {
	const synth = Object.assign(new EventTarget(), {
		getVoices: () => [
			{ lang: "en-US", name: "Albert", voiceURI: "albert", localService: true },
			{ lang: "en-US", name: "Samantha", voiceURI: "sam", localService: true },
			{ lang: "en-GB", name: "Daniel", voiceURI: "dan", localService: true },
			{ lang: "zh-CN", name: "婷婷", voiceURI: "ting", localService: true },
			{ lang: "zh-CN", name: "网络语音", localService: false },
		],
		speak: vi.fn(),
		cancel: vi.fn(),
	});
	vi.stubGlobal("speechSynthesis", synth);
	vi.stubGlobal(
		"SpeechSynthesisUtterance",
		class {
			constructor(readonly text: string) {}
		},
	);
	const { readingPreferences } = await import("../../lib/reading-voices");
	await render();
	const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
	expect(button("英文声音")?.textContent).toContain("Samantha");
	expect(button("中文声音")?.textContent).toContain("婷婷");
	const choose = async (name: string, label: string) => {
		await act(async () => button(name)?.click());
		const option = Array.from(document.querySelectorAll<HTMLButtonElement>("[role=option]")).find((o) =>
			o.textContent?.includes(label),
		);
		expect(option).toBeDefined();
		await act(async () => option?.click());
	};
	await choose("英文声音", "Daniel");
	await choose("朗读速度", "1.1×");
	expect(readingPreferences().rate).toBe(1.1);
	await act(async () => button("试听英文声音")?.click());
	expect(synth.speak.mock.calls[0]?.[0]).toMatchObject({ voice: { name: "Daniel" }, rate: 1.1 });
	await act(async () => button("停止朗读")?.click());
	expect(synth.cancel).toHaveBeenCalledOnce();
	expect(button("试听英文声音")).toBeTruthy();
	localStorage.removeItem("percho.read-aloud.v1");
});

it("opens Audio on the first speaker click, continues on close, and shares progress without duplicate installs", async () => {
	let finish: (response: unknown) => void = () => {};
	let phase = "missing";
	const readSpeech = vi.fn(async ({ action }) => {
		if (action === "install") {
			phase = "installing";
			return new Promise((resolve) => {
				finish = resolve;
			});
		}
		return { state: phase, percent: 42 };
	});
	vi.stubGlobal("pi", { readSpeech });
	await render();
	expect(host.textContent).toContain("未下载安装");
	expect(readSpeech).toHaveBeenCalledExactlyOnceWith({ action: "status" });
	const clickSpeaker = async () => {
		await act(() => root.render(<ReadAloudButton text="你好。" />));
		await act(async () => host.querySelector("button")?.click());
		expect(openWith).toHaveBeenCalledWith("audio");
		await render();
	};
	await clickSpeaker();
	expect(host.textContent).toContain("下载中 42%");
	expect(host.querySelector("progress")?.value).toBe(42);
	await clickSpeaker();
	expect(readSpeech.mock.calls.filter(([req]) => req.action === "install")).toHaveLength(1);
	expect(readSpeech.mock.calls.some(([req]) => req.action === "cancel")).toBe(false);
	phase = "ready";
	await act(async () => finish({ state: phase }));
	expect(host.textContent).toContain("可使用语音朗读");
	expect(host.querySelector("progress")).toBeNull();
	expect(host.querySelector('button[aria-label="试听中文声音"]')).toBeTruthy();
});

it("keeps a failed download retryable and cancels by owner ID", async () => {
	let busy = false;
	const readSpeech = vi.fn(async ({ action }) => {
		if (action === "install") {
			if (!busy) throw new Error("offline");
			return new Promise(() => {});
		}
		if (action === "cancel") busy = false;
		return { state: busy ? "installing" : "missing", percent: 12 };
	});
	vi.stubGlobal("pi", { readSpeech });
	await render();
	const click = async () => act(async () => host.querySelector("button")?.click());
	await click();
	expect(host.textContent).toContain("重试");
	busy = true;
	await click();
	const request = readSpeech.mock.calls.findLast(([req]) => req.action === "install")?.[0];
	await click();
	expect(readSpeech).toHaveBeenCalledWith({ action: "cancel", id: request.id });
	expect(host.textContent).toContain("未下载安装");
});
