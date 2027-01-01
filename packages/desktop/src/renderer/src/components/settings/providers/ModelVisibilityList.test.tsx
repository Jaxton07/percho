// @vitest-environment happy-dom
import type { ModelPrefs, ProviderInfo } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
	modelPrefs: { hiddenModels: {}, subagentModels: {}, hiddenProviders: ["p"] } as ModelPrefs,
	setModelHidden: vi.fn(async () => {}),
}));
vi.mock("../../../stores/settings", () => ({
	useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
}));
vi.mock("../../../i18n", () => ({ useT: () => (key: string) => key }));

import { ModelVisibilityList } from "./ModelVisibilityList";

const provider: ProviderInfo = {
	id: "p",
	name: "P",
	custom: true,
	configured: true,
	models: [
		{ id: "gpt-5", name: "GPT-5" },
		{ id: "claude-sonnet", name: "Claude Sonnet" },
		{ id: "o3-mini", name: "o3 mini" },
	],
};

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function render() {
	await act(async () => root.render(<ModelVisibilityList provider={provider} />));
}

describe("弹窗模型可见性列表", () => {
	it("默认全隐藏的新源按隐藏策略显示关闭；可按名称/ID 搜索过滤并切换", async () => {
		await render();
		const switches = () => [...host.querySelectorAll<HTMLButtonElement>('[role="switch"]')];
		expect(switches()).toHaveLength(3);
		expect(switches().every((s) => s.getAttribute("aria-checked") === "false")).toBe(true);

		const search = host.querySelector<HTMLInputElement>('input[type="text"]');
		if (!search) throw new Error("Missing model search input");
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "sonnet");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(switches().map((s) => s.getAttribute("aria-label"))).toEqual(["Claude Sonnet"]);
		expect(host.textContent).toContain("settings.providers.searchModelsCount");
		await act(async () => switches()[0]?.click());
		expect(settings.setModelHidden).toHaveBeenCalledExactlyOnceWith("p", "claude-sonnet", false);

		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "o3mini");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(switches().map((s) => s.getAttribute("aria-label"))).toEqual(["o3 mini"]);

		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "zzz");
			search.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(host.textContent).toContain("settings.providers.searchModelsEmpty");
	});
});
