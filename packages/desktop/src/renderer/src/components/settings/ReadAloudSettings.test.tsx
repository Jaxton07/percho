// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { setDictating } from "../../lib/read-aloud";
import { openAudioDownload, useAudioPacks } from "../../stores/audio-packs";
import { useLocalSettingsStore } from "../../stores/settings";
import { ReadAloudButton } from "../chat/ReadAloudButton";
import { ReadAloudSettings } from "./ReadAloudSettings";

vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ getPermissionConfig: async () => ({ enabled: true }) }),
}));
let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
	vi.clearAllMocks();
	useLocalSettingsStore.setState({ open: false, category: "general", audioOrigin: null });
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
	setDictating(false);
	useLocalSettingsStore.getState().setOpen(false);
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
		expect(useLocalSettingsStore.getState()).toMatchObject({
			open: true,
			category: "audio",
			audioOrigin: "tts",
		});
		await render();
	};
	await clickSpeaker();
	expect(host.textContent).toContain("下载中 42%");
	expect(host.querySelector("progress")?.value).toBe(42);
	await act(async () => useLocalSettingsStore.getState().setOpen(false));
	await clickSpeaker();
	expect(readSpeech.mock.calls.filter(([req]) => req.action === "install")).toHaveLength(1);
	expect(readSpeech.mock.calls.some(([req]) => req.action === "cancel")).toBe(false);
	phase = "ready";
	await act(async () => finish({ state: phase }));
	expect(host.textContent).toContain("可使用语音朗读");
	expect(host.querySelector("progress")).toBeNull();
	expect(host.querySelector('button[aria-label="试听中文声音"]')).toBeTruthy();
	const back = Array.from(host.querySelectorAll("button")).find((b) => b.textContent === "返回会话");
	expect(back).toBeTruthy();
	await act(async () => back?.click());
	expect(useLocalSettingsStore.getState()).toMatchObject({ open: false, audioOrigin: null });
	expect(readSpeech.mock.calls.some(([req]) => req.action === "synthesize")).toBe(false);
	await act(async () => useLocalSettingsStore.getState().openWith("audio"));
	expect(host.textContent).not.toContain("返回会话");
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

it("从话筒进入后只有输入一栏显示返回会话，手动进入不保留来源", async () => {
	const dictate = vi.fn(async ({ action }) => ({ state: action === "install" ? "installed" : "ready" }));
	vi.stubGlobal("pi", { dictate, readSpeech: async () => ({ state: "ready" }) });
	await act(async () => openAudioDownload("asr"));
	await render();
	const sections = host.querySelectorAll("section");
	expect(sections[0]?.textContent).not.toContain("返回会话");
	expect(sections[1]?.textContent).toContain("可使用语音输入");
	expect(sections[1]?.textContent).toContain("返回会话");
	expect(dictate.mock.calls.some(([r]) => r.action === "start")).toBe(false);
	await act(async () => useLocalSettingsStore.getState().setCategory("appearance"));
	await act(async () => useLocalSettingsStore.getState().setCategory("audio"));
	expect(host.textContent).not.toContain("返回会话");
});

it("朗读和停止在同一按钮切换，听写开始会中断朗读并禁用喇叭", async () => {
	const synth = Object.assign(new EventTarget(), {
		getVoices: () => [{ lang: "zh-CN", name: "婷婷", voiceURI: "ting", localService: true }],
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
	await act(async () => root.render(<ReadAloudButton text="你好。" />));
	const button = host.querySelector("button");
	if (!button) throw new Error("Missing read-aloud button");
	expect(button.getAttribute("aria-label")).toBe("朗读");
	expect(button.getAttribute("title")).toBeNull();
	expect(button.getAttribute("aria-pressed")).toBe("false");
	await act(async () => button.click());
	expect(button.getAttribute("aria-label")).toBe("停止朗读");
	expect(button.getAttribute("aria-pressed")).toBe("true");
	await act(async () => setDictating(true));
	expect(synth.cancel).toHaveBeenCalledOnce();
	expect(button.disabled).toBe(true);
	expect(button.getAttribute("aria-pressed")).toBe("false");
	await act(async () => button.click());
	expect(synth.speak).toHaveBeenCalledOnce();
	await act(async () => setDictating(false));
	expect(button.disabled).toBe(false);
});

it("听写开始后丢弃喇叭发起的旧状态检查，不弹出下载页", async () => {
	let complete!: (value: unknown) => void;
	const readSpeech = vi.fn(
		() =>
			new Promise((resolve) => {
				complete = resolve;
			}),
	);
	vi.stubGlobal("pi", { readSpeech });
	await act(async () => root.render(<ReadAloudButton text="你好。" />));
	await act(async () => host.querySelector("button")?.click());
	await act(async () => setDictating(true));
	await act(async () => setDictating(false));
	await act(async () => complete({ state: "missing" }));
	expect(useLocalSettingsStore.getState().open).toBe(false);
	expect(readSpeech).toHaveBeenCalledOnce();
});

it("悬停朗读显示短提示，离开后移除，键盘也能收起", async () => {
	vi.stubGlobal("pi", { readSpeech: vi.fn() });
	await act(async () => root.render(<ReadAloudButton text="你好。" />));
	const button = host.querySelector("button");
	if (!button) throw new Error("Missing read-aloud button");
	const hint = () => document.body.querySelector<HTMLElement>('[role="tooltip"]');
	vi.useFakeTimers();
	try {
		await act(async () => {
			button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
		});
		expect(hint()?.style.visibility).toBe("hidden");
		await act(async () => vi.advanceTimersByTimeAsync(320));
		expect(hint()?.innerText).toBe("朗读");
		expect(hint()?.style.visibility).toBe("visible");
		await act(async () => {
			button.dispatchEvent(new PointerEvent("pointerout", { bubbles: true }));
		});
		expect(hint()).toBeNull();
		await act(async () => {
			button.dispatchEvent(new PointerEvent("pointerover", { bubbles: true }));
		});
		await act(async () => {
			window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
		});
		expect(hint()).toBeNull();
	} finally {
		vi.useRealTimers();
	}
});

const current = { version: "v0.9.0", model: "matcha-calibrated8", modelBytes: 30_100_000 };
const latest = { ...current, version: "v0.10.0", modelBytes: 28_300_000 };

it("音频设置提示新版，点击更新才下载，更新完显示新版并保留试听", async () => {
	let pack = current;
	let finish!: () => void;
	let busy = false;
	const readSpeech = vi.fn(async ({ action }) => {
		if (action === "checkUpdate") return { state: "release", pack: latest };
		if (action === "install") {
			busy = true;
			await new Promise<void>((resolve) => {
				finish = resolve;
			});
			pack = latest;
			busy = false;
		}
		return busy ? { state: "installing", percent: 36 } : { state: "ready", pack };
	});
	const dictate = vi.fn(async ({ action }) => ({
		state: action === "checkUpdate" ? "release" : "installed",
		pack: { ...latest, model: "x-asr-480" },
	}));
	vi.stubGlobal("pi", { readSpeech, dictate });
	await render();
	const reader = host.querySelector("section");
	if (!reader) throw new Error("Missing reader");
	expect(reader.textContent).toContain("v0.9.0 · 可更新至 v0.10.0");
	expect(host.querySelectorAll("section")[1]?.textContent).toContain("可使用语音输入 · v0.10.0");
	expect(readSpeech.mock.calls.map(([req]) => req.action)).toEqual(["status", "checkUpdate"]);
	expect(reader.querySelector("button")?.textContent).toBe("更新");
	await act(async () => reader.querySelector("button")?.click());
	expect(reader.textContent).toContain("更新中 36%");
	expect(reader.querySelector("progress")?.value).toBe(36);
	await act(async () => finish());
	expect(reader.textContent).toContain("可使用语音朗读 · v0.10.0");
	expect(reader.textContent).toContain("模型约 28 MB");
	expect(reader.textContent).not.toContain("更新");
	expect(reader.querySelector('button[aria-label="试听中文声音"]')).toBeTruthy();
	expect(dictate.mock.calls.some(([req]) => req.action === "install")).toBe(false);
});

it("听写更新失败或取消后仍显示已安装的版本，可以重试", async () => {
	let attempts = 0;
	let busy = false;
	const dictate = vi.fn(async ({ action }) => {
		if (action === "checkUpdate") return { state: "release", pack: { ...latest, model: "x-asr-480" } };
		if (action === "install") {
			if (!attempts++) throw new Error("offline");
			busy = true;
			return new Promise(() => {});
		}
		if (action === "cancel") busy = false;
		return busy
			? { state: "installing", percent: 68 }
			: { state: "installed", pack: { ...current, model: "x-asr-480" } };
	});
	vi.stubGlobal("pi", { dictate });
	await render();
	const click = async () =>
		act(async () => host.querySelector<HTMLButtonElement>("section:last-of-type button")?.click());
	await click();
	expect(host.textContent).toContain("更新失败，仍可使用 v0.9.0");
	expect(host.textContent).toContain("重试");
	expect(useAudioPacks.getState().asr.phase).toBe("ready");
	await click();
	expect(host.textContent).toContain("更新中 68%");
	await click();
	expect(host.textContent).toContain("v0.9.0 · 可更新至 v0.10.0");
	expect(useAudioPacks.getState().asr.phase).toBe("ready");
	expect(dictate.mock.calls.some(([req]) => req.action === "start")).toBe(false);
});

it("离线检查失败或远端版本较低不打断可用状态，也不提示降级", async () => {
	const readSpeech = vi.fn(async ({ action }) => {
		if (action === "checkUpdate") throw new Error("offline");
		return { state: "ready", pack: current };
	});
	const dictate = vi.fn(async ({ action }) =>
		action === "checkUpdate" ? { state: "release", pack: current } : { state: "installed", pack: latest },
	);
	vi.stubGlobal("pi", { readSpeech, dictate });
	await render();
	expect(host.textContent).toContain("可使用语音朗读 · v0.9.0");
	expect(host.textContent).toContain("可使用语音输入 · v0.10.0");
	expect(host.textContent).not.toMatch(/更新|失败|重试|未下载安装/);
});
