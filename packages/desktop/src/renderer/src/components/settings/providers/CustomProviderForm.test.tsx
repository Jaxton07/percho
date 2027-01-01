// @vitest-environment happy-dom
import type { CustomProviderModelInput, ModelPrefs, ProviderInfo } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
	listUpstreamModels: vi.fn(),
	updateCustom: vi.fn(async () => {}),
	setModelDisplayOrder: vi.fn(async () => {}),
	modelPrefs: null as ModelPrefs | null,
	setModelHidden: vi.fn(async () => {}),
}));
vi.mock("../../../stores/settings", () => ({
	useSettingsStore: (select: (state: typeof settings) => unknown) => select(settings),
}));
vi.mock("../../../i18n", () => ({ useT: () => (key: string) => key }));

import { CustomProviderEditForm } from "./CustomProviderForm";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	settings.modelPrefs = null;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	vi.unstubAllGlobals();
});

async function render(...customModels: CustomProviderModelInput[]) {
	await renderProvider({ customModels });
}

async function renderProvider(overrides: Partial<ProviderInfo>, onDone = vi.fn()) {
	const provider: ProviderInfo = {
		id: "fixture",
		name: "fixture",
		baseUrl: "https://example.invalid/v1",
		custom: true,
		configured: true,
		models: [],
		...overrides,
	};
	await act(async () => root.render(<CustomProviderEditForm provider={provider} onDone={onDone} />));
}

function byText(scope: ParentNode, selector: string, text: string): HTMLButtonElement {
	const match = [...scope.querySelectorAll<HTMLButtonElement>(selector)].find(
		(button) => button.textContent === text,
	);
	if (!match) throw new Error(`Missing ${selector} with text ${text}`);
	return match;
}

function thinking() {
	const trigger = host.querySelector<HTMLButtonElement>(
		'[role="switch"][aria-label="settings.providers.customModelReasoning"]',
	);
	if (!trigger) throw new Error("Missing thinking switch");
	return trigger;
}
const thinkingValues = () => [
	...host.querySelectorAll<HTMLInputElement>(
		'[aria-label^="settings.providers.customModelThinkingApiValue"]',
	),
];
const image = () => {
	const toggle = host.querySelector<HTMLButtonElement>(
		'[role="switch"][aria-label="settings.providers.customModelImage"]',
	);
	if (!toggle) throw new Error("Missing multimodal switch");
	return toggle;
};
const thinkingToggle = () => {
	const toggle = host.querySelector<HTMLButtonElement>(
		'button[aria-label="settings.providers.customModelThinkingSettings"]',
	);
	if (!toggle) throw new Error("Missing thinking levels toggle");
	return toggle;
};
const expandThinking = () => act(async () => thinkingToggle().click());
const saveButton = () => byText(host, "button", "common.save");
const save = () => act(async () => saveButton().click());

const modelIds = () => [
	...host.querySelectorAll<HTMLInputElement>('input[placeholder="settings.providers.customModelId"]'),
];
const sort = () => act(() => byText(host, "button", "settings.providers.sortModelRows").click());
const enter = (input: HTMLInputElement | undefined, value: string) =>
	act(() => {
		if (!input) throw new Error("Missing model input");
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, value);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});

describe("模型展示顺序", () => {
	it("纯排序只写展示偏好，重开时跳过已删除项并追加新模型", async () => {
		await render({ id: "b" }, { id: "a" });
		await sort();
		await save();
		expect(settings.updateCustom).not.toHaveBeenCalled();
		expect(settings.setModelDisplayOrder).toHaveBeenCalledExactlyOnceWith("fixture", ["a", "b"]);

		await act(() => root.render(null));
		settings.modelPrefs = {
			hiddenModels: {},
			subagentModels: {},
			modelDisplayOrder: { fixture: ["a", "deleted", "b"] },
		};
		await render({ id: "b" }, { id: "c" }, { id: "a" });
		expect(modelIds().map((input) => input.value)).toEqual(["a", "b", "c"]);
	});

	it("编辑参数并排序时按原顺序保存定义，偏好写入失败只重试偏好", async () => {
		const done = vi.fn();
		await renderProvider({ customModels: [{ id: "b" }, { id: "a" }] }, done);
		await sort();
		await enter(host.querySelectorAll<HTMLInputElement>('input[placeholder="ctx 128k"]')[0], "32k");
		settings.setModelDisplayOrder.mockRejectedValueOnce(new Error("preferences unavailable"));
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [
					expect.objectContaining({ id: "b" }),
					expect.objectContaining({ id: "a", contextWindow: 32000 }),
				],
			}),
		);
		expect(host.querySelector('[role="alert"]')?.textContent).toBe("preferences unavailable");
		expect(done).not.toHaveBeenCalled();
		await save();
		expect(settings.updateCustom).toHaveBeenCalledTimes(1);
		expect(settings.setModelDisplayOrder).toHaveBeenLastCalledWith("fixture", ["a", "b"]);
		expect(done).toHaveBeenCalledOnce();
	});

	it("重复 ID 阻止保存，内置覆写不显示排序操作", async () => {
		await renderProvider({ overridesBuiltin: true, customModels: [{ id: "a" }, { id: "b" }] });
		expect(host.querySelector('[aria-label="settings.providers.moveModelRowDown"]')).toBeNull();
		await enter(modelIds()[1], " a ");
		expect(host.querySelector('[role="alert"]')?.textContent).toBe("settings.providers.duplicateModelIds");
		expect(saveButton().disabled).toBe(true);
		await save();
		expect(settings.updateCustom).not.toHaveBeenCalled();
		expect(settings.setModelDisplayOrder).not.toHaveBeenCalled();
	});
});

const customModel = {
	id: "m",
	reasoning: true,
	thinkingLevelMap: { off: null, medium: null, minimal: "low" },
};

describe("自定义模型行", () => {
	it("ID 和删除在第一行，token、图像和思考在下一行", async () => {
		await render({ id: "m", reasoning: false });
		const firstLine = host.querySelector('input[placeholder="settings.providers.customModelId"]')
			?.parentElement?.parentElement;
		const secondLine = firstLine?.nextElementSibling;
		expect(secondLine?.querySelector('input[placeholder="ctx 128k"]')).toBeTruthy();
		expect(secondLine?.querySelector('input[placeholder="out 16k"]')).toBeTruthy();
		expect(firstLine?.querySelector('[aria-label="settings.providers.removeModelRow"]')).toBeTruthy();
		expect(secondLine?.contains(thinking())).toBe(true);
		expect(secondLine?.contains(image())).toBe(true);
		expect(image().compareDocumentPosition(thinking()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
		// 思考开关关闭时不展开映射表
		expect(thinking().getAttribute("aria-checked")).toBe("false");
		expect(thinkingValues()).toHaveLength(0);
	});

	it("关闭思考后保存，仍保留已有映射且不写 reasoning", async () => {
		await render(customModel, { id: "off", reasoning: false, thinkingLevelMap: { max: "max" } });
		expect(thinking().getAttribute("aria-checked")).toBe("true");
		// 默认折叠：不展开时不渲染档位映射表
		expect(thinkingToggle().getAttribute("aria-expanded")).toBe("false");
		expect(thinkingValues()).toHaveLength(0);
		await expandThinking();
		expect(thinkingToggle().getAttribute("aria-expanded")).toBe("true");
		// off/medium 被禁用，只剩 minimal（值 low）/low/high 三行；未自定义的档位回显档位名
		expect(thinkingValues().map((input) => input.value)).toEqual(["low", "low", "high"]);
		await act(async () => thinking().click());
		expect(thinking().getAttribute("aria-checked")).toBe("false");
		expect(thinkingValues()).toHaveLength(0);
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [
					{ ...customModel, reasoning: false },
					{ id: "off", reasoning: false, thinkingLevelMap: { max: "max" } },
				],
			}),
		);
	});

	it("添加档位后保存，扩展档写入同名值", async () => {
		await render({ id: "m", reasoning: true });
		await expandThinking();
		const values = thinkingValues();
		expect(values).toHaveLength(5);
		// off 可以编辑，只显示缺省提示；其余档位默认填好档位名
		expect(values[0]?.disabled).toBe(false);
		expect(values[0]?.value).toBe("");
		expect(values[0]?.placeholder).toBe("settings.providers.customModelThinkingOffDefault");
		expect(values.slice(1).map((input) => input.value)).toEqual(["minimal", "low", "medium", "high"]);
		await act(async () => byText(host, "button", "settings.providers.customModelThinkingAdd").click());
		expect(thinkingValues()).toHaveLength(6);
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [{ id: "m", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } }],
			}),
		);
	});

	it("重新添加 off 后仍可以填写关闭思考所需的 API 值", async () => {
		await render(customModel);
		await expandThinking();
		await act(async () => byText(host, "button", "settings.providers.customModelThinkingAdd").click());
		const off = thinkingValues().find((input) =>
			input.getAttribute("aria-label")?.endsWith("thinkingLevels.off"),
		);
		if (!off) throw new Error("Missing off value input");
		expect(off.disabled).toBe(false);
		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(off, "none");
			off.dispatchEvent(new Event("input", { bubbles: true }));
		});
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [{ ...customModel, thinkingLevelMap: { ...customModel.thinkingLevelMap, off: "none" } }],
			}),
		);
	});

	it("删除全部档位后阻止保存，关闭思考后即可保存", async () => {
		await render({ id: "m", reasoning: true });
		await expandThinking();
		const removeButtons = host.querySelectorAll<HTMLButtonElement>(
			'[aria-label="settings.providers.customModelThinkingRemove"]',
		);
		for (const button of removeButtons) await act(async () => button.click());
		expect(thinkingValues()).toHaveLength(0);
		expect(host.querySelector('[role="alert"]')?.textContent).toBe(
			"settings.providers.customModelThinkingEmpty",
		);
		expect(saveButton().disabled).toBe(true);
		await save();
		expect(settings.updateCustom).not.toHaveBeenCalled();
		await act(async () => thinking().click());
		expect(saveButton().disabled).toBe(false);
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({ models: [expect.objectContaining({ id: "m", reasoning: false })] }),
		);
	});

	it("删除档位表示不支持，保存为显式 null", async () => {
		await render({ id: "m", reasoning: true });
		await expandThinking();
		const remove = host.querySelectorAll<HTMLButtonElement>(
			'[aria-label="settings.providers.customModelThinkingRemove"]',
		)[1];
		await act(async () => remove?.click());
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [{ id: "m", reasoning: true, thinkingLevelMap: { minimal: null } }],
			}),
		);
	});

	it("自动获取后点击模型 ID 输入框打开候选列表，输入可过滤并选择回填", async () => {
		settings.listUpstreamModels.mockResolvedValue({
			baseUrl: "https://example.invalid/v1",
			models: [
				{ id: "gpt-5", name: "GPT-5", contextWindow: 128000, maxTokens: 16000 },
				{ id: "claude-sonnet", name: "Claude Sonnet" },
			],
		});
		await render({ id: "m", reasoning: false });
		const fetchButton = byText(host, "button", "settings.providers.fetchUpstream");
		await act(async () => fetchButton.click());
		await vi.waitFor(() => expect(host.textContent).toContain("settings.providers.upstreamFetched"));

		const idInput = host.querySelector<HTMLInputElement>(
			'input[placeholder="settings.providers.customModelId"]',
		);
		if (!idInput) throw new Error("Missing model id input");
		await act(async () => idInput.click());
		const options = () => [...document.body.querySelectorAll<HTMLButtonElement>('[role="option"]')];
		const optionLabels = () => options().map((option) => option.querySelector("span")?.textContent);
		expect(optionLabels()).toEqual(["gpt-5", "claude-sonnet"]);

		await act(async () => {
			Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(idInput, "claude");
			idInput.dispatchEvent(new Event("input", { bubbles: true }));
		});
		expect(optionLabels()).toEqual(["claude-sonnet"]);
		await act(async () => options()[0]?.click());
		expect(idInput.value).toBe("claude-sonnet");
		expect(options()).toHaveLength(0);
	});
});
