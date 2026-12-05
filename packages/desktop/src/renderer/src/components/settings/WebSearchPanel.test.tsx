// @vitest-environment happy-dom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getWebSearch: vi.fn(),
	setWebSearch: vi.fn(),
}));
// 环境引用必须稳定：返回新对象会让面板的加载 effect 反复重跑
const environment = { kind: "local" } as const;
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../environment-context", () => ({ useEnvironment: () => environment }));

import { useI18nStore } from "../../i18n";
import { WebSearchPanel } from "./WebSearchPanel";

let host: HTMLDivElement;
let root: Root;

beforeEach(() => {
	vi.resetAllMocks();
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	api.getWebSearch.mockResolvedValue({ baseUrl: "", hasKey: false });
	api.setWebSearch.mockResolvedValue(undefined);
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
	await act(async () => root.render(<WebSearchPanel />));
}

function keyInput(): HTMLInputElement {
	const input = host.querySelectorAll<HTMLInputElement>("input")[1];
	if (!input) throw new Error("Missing key input");
	return input;
}

it("已保存 key 时输入框显示掩码，不额外显示「已保存」文字", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" });
	await render();
	expect(keyInput().placeholder).toBe("••••••••••••");
	expect(keyInput().value).toBe("");
	expect(host.textContent).not.toContain("已保存");
	expect(host.querySelector('[aria-label="移除已保存的 Key"]')).not.toBeNull();
});

it("眼睛按钮切换：掩码 → 末 4 位，再点回掩码", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "", hasKey: true, keyHint: "4620" });
	await render();
	const eye = host.querySelector<HTMLButtonElement>('[aria-label="显示 Key"]');
	if (!eye) throw new Error("Missing eye button");
	await act(async () => eye.click());
	expect(keyInput().placeholder).toBe("…4620");
	const eyeOff = host.querySelector<HTMLButtonElement>('[aria-label="隐藏 Key"]');
	if (!eyeOff) throw new Error("Missing eye-off button");
	await act(async () => eyeOff.click());
	expect(keyInput().placeholder).toBe("••••••••••••");
});

it("没有保存过 key 时没有掩码与移除按钮，占位是字段名", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "", hasKey: false });
	await render();
	expect(keyInput().placeholder).toBe("");
	expect(host.querySelector('[aria-label="移除已保存的 Key"]')).toBeNull();
	// 没有 key 也没输入时保存不可用：联网搜索以 key 为准，单存端点没有意义
	const save = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent === "保存",
	);
	expect(save?.disabled).toBe(true);
});

it("保存时提交端点与新 key，并用返回状态刷新掩码", async () => {
	api.getWebSearch
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: false })
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "9999" });
	await render();
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(keyInput(), "sk-new-key");
		keyInput().dispatchEvent(new Event("input", { bubbles: true }));
	});
	const save = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(button) => button.textContent === "保存",
	);
	if (!save) throw new Error("Missing save button");
	await act(async () => save.click());
	expect(api.setWebSearch).toHaveBeenCalledWith({
		baseUrl: "https://api.deepseek.com",
		apiKey: "sk-new-key",
	});
	expect(keyInput().value).toBe("");
	expect(keyInput().placeholder).toBe("••••••••••••");
});

it("移除按钮清空已保存的 key", async () => {
	api.getWebSearch
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" })
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: false });
	await render();
	const remove = host.querySelector<HTMLButtonElement>('[aria-label="移除已保存的 Key"]');
	if (!remove) throw new Error("Missing remove button");
	await act(async () => remove.click());
	expect(api.setWebSearch).toHaveBeenCalledWith({ baseUrl: "https://api.deepseek.com", clearKey: true });
	expect(keyInput().placeholder).toBe("");
});
