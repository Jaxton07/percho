// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
	codemodeEnabled: true as boolean | null,
	codemodeOnly: false as boolean | null,
	codemodeSaving: false,
	channelWatchEnabled: true,
	setCodemodeEnabled: vi.fn(),
	setCodemodeOnly: vi.fn(),
	setChannelWatchEnabled: vi.fn(),
}));
vi.mock("../../stores/settings", () => ({
	useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
}));
const saveUiState = vi.hoisted(() => vi.fn(async () => {}));
vi.mock("../../api", () => ({ getPi: () => ({ saveUiState }) }));
vi.mock("./TaskNotificationSettings", () => ({ TaskNotificationSettings: () => null }));
vi.mock("./CacheWarmingSettings", () => ({ CacheWarmingSettings: () => null }));
vi.mock("./UsageStatsSettings", () => ({ UsageStatsSettings: () => null }));

import { useI18nStore } from "../../i18n";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { GeneralPanel } from "./GeneralPanel";

let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
	vi.clearAllMocks();
	Object.assign(settings, { codemodeEnabled: true, codemodeOnly: false, codemodeSaving: false });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	useUiPreferencesStore.setState({ preventIdleSleep: false });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});
async function render() {
	await act(async () => root.render(<GeneralPanel />));
	const main = getSwitch("Code Mode");
	const only = getSwitch("Code Mode 独占模式");
	if (!main || !only) throw new Error("Missing Code Mode switches");
	return { main, only };
}
function getSwitch(label: string): HTMLButtonElement | null {
	return host.querySelector(`[role="switch"][aria-label="${label}"]`);
}
it("阻止闲置睡眠默认关闭，用户可切换并保存", async () => {
	await render();
	const title = "Percho 运行时阻止闲置睡眠";
	const toggle = getSwitch(title);
	expect(toggle?.getAttribute("aria-checked")).toBe("false");
	await act(async () => toggle?.click());
	expect(saveUiState).toHaveBeenCalledExactlyOnceWith({ state: { preventIdleSleep: true } });
	expect(getSwitch(title)?.getAttribute("aria-checked")).toBe("true");
});
it("独占模式默认关闭，可以保存；中英文名称一致", async () => {
	const switches = await render();
	expect(host.textContent).toContain("Code Mode 独占模式");
	expect(switches.only.getAttribute("aria-checked")).toBe("false");
	expect(switches.only.disabled).toBe(false);
	await act(async () => switches.only.click());
	expect(settings.setCodemodeOnly).toHaveBeenCalledWith(true);
	await act(async () => useI18nStore.setState({ language: "en" }));
	expect(host.textContent).toContain("Code Mode only");
});
it.each([false, null])("总开关关闭或未加载时不能操作独占模式：%s", async (enabled) => {
	settings.codemodeEnabled = enabled;
	settings.codemodeOnly = true;
	const switches = await render();
	expect(switches.only.disabled).toBe(true);
	expect(switches.only.getAttribute("aria-checked")).toBe("true");
	await act(async () => switches.only.click());
	expect(settings.setCodemodeOnly).not.toHaveBeenCalled();
});
it("保存期间两个开关都禁用，避免交错写入", async () => {
	settings.codemodeSaving = true;
	const switches = await render();
	expect(switches.main.disabled).toBe(true);
	expect(switches.only.disabled).toBe(true);
});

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

it("安装本地语音包后可分别选择神经音色并切回系统声音", async () => {
	const readSpeech = vi
		.fn()
		.mockResolvedValueOnce({ state: "missing" })
		.mockResolvedValue({ state: "ready" });
	vi.stubGlobal("pi", { readSpeech });
	const { readingPreferences } = await import("../../lib/reading-voices");
	await render();
	const button = (name: string) => host.querySelector<HTMLButtonElement>(`button[aria-label="${name}"]`);
	const install = [...host.querySelectorAll("button")].find((el) => el.textContent?.includes("147 MB"));
	expect(install).toBeDefined();
	expect(readSpeech).toHaveBeenCalledExactlyOnceWith({ action: "status" });
	await act(async () => install?.click());
	expect(readSpeech).toHaveBeenCalledWith({ action: "install", id: expect.any(String) });
	expect(button("朗读引擎")?.textContent).toContain("Kokoro");
	expect(button("中文声音")?.textContent).toContain("19");
	expect(button("英文声音")?.textContent).toContain("Maple");
	const select = async (name: string, label: string) => {
		await act(async () => button(name)?.click());
		const option = Array.from(document.querySelectorAll<HTMLButtonElement>("[role=option]")).find((el) =>
			el.textContent?.includes(label),
		);
		await act(async () => option?.click());
	};
	await select("中文声音", "58");
	await select("英文声音", "Sol");
	expect(readingPreferences()).toMatchObject({ engine: "kokoro", neuralZh: 58, neuralEn: 1 });
	await select("朗读引擎", "系统声音");
	expect(readingPreferences().engine).toBe("system");
	localStorage.removeItem("percho.read-aloud.v1");
});
