// @vitest-environment happy-dom
import type { CustomProviderModelInput, ProviderInfo } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const settings = vi.hoisted(() => ({
	listUpstreamModels: vi.fn(),
	updateCustom: vi.fn(async () => {}),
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
	const provider: ProviderInfo = {
		id: "fixture",
		name: "fixture",
		baseUrl: "https://example.invalid/v1",
		custom: true,
		configured: true,
		models: [],
		customModels,
	};
	await act(async () => root.render(<CustomProviderEditForm provider={provider} onDone={() => {}} />));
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
const save = () => act(async () => byText(host, "button", "common.save").click());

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
		const values = thinkingValues();
		expect(values).toHaveLength(5);
		// off 置灰只提示「关闭思考」，其余档位默认填好档位名
		expect(values[0]?.disabled).toBe(true);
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

	it("删除档位表示不支持，保存为显式 null", async () => {
		await render({ id: "m", reasoning: true });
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
});
