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
		'[role="combobox"][aria-label="settings.providers.customModelReasoning"]',
	);
	if (!trigger) throw new Error("Missing thinking limit dropdown");
	return trigger;
}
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
		expect(thinking().textContent).toBe("thinkingLevels.off");
	});

	it("修改图像后保存，保留已有自定义映射和显式的 reasoning:false", async () => {
		await render(customModel, { id: "off", reasoning: false, thinkingLevelMap: { max: "max" } });
		expect(thinking().textContent).toBe("settings.providers.customModelReasoningCustom");
		expect(host.textContent).toContain("settings.providers.customModelReasoningCustomHint");
		await act(async () => image().click());
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [
					{ ...customModel, imageInput: true },
					{ id: "off", reasoning: false, thinkingLevelMap: { max: "max" } },
				],
			}),
		);
	});

	it("选择标准上限后才替换自定义映射", async () => {
		await render(customModel);
		await act(async () => thinking().click());
		expect([...document.querySelectorAll('[role="option"]')].map((option) => option.textContent)).toEqual([
			"settings.providers.customModelReasoningCustom",
			"thinkingLevels.off",
			"thinkingLevels.minimal",
			"thinkingLevels.low",
			"thinkingLevels.medium",
			"thinkingLevels.high",
			"thinkingLevels.xhigh",
			"thinkingLevels.max",
		]);
		await act(async () => byText(document, '[role="option"]', "thinkingLevels.low").click());
		expect(thinking().textContent).toBe("thinkingLevels.low");
		await save();
		expect(settings.updateCustom).toHaveBeenCalledExactlyOnceWith(
			expect.objectContaining({
				models: [
					{
						id: "m",
						reasoning: true,
						thinkingLevelMap: { medium: null, high: null, xhigh: null, max: null },
					},
				],
			}),
		);
	});
});
