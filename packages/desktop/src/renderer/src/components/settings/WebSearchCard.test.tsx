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
import { WebSearchCard } from "./WebSearchCard";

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
	await act(async () => root.render(<WebSearchCard />));
}

function keyInput(): HTMLInputElement {
	const input = host.querySelectorAll<HTMLInputElement>("input")[1];
	if (!input) throw new Error("Missing key input");
	return input;
}

function saveButton(): HTMLButtonElement {
	const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
		(candidate) => candidate.textContent === "保存",
	);
	if (!button) throw new Error("Missing save button");
	return button;
}

/** 模拟用户点进输入框（进入编辑态）后输入 */
async function typeKey(value: string) {
	await act(async () => keyInput().focus());
	await act(async () => {
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(keyInput(), value);
		keyInput().dispatchEvent(new Event("input", { bubbles: true }));
	});
}

it("已保存 key 时输入框显示大圆点掩码，不额外显示「已保存」文字", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" });
	await render();
	expect(keyInput().value).toBe("●●●●●●●●●●●●");
	expect(keyInput().readOnly).toBe(true);
	expect(host.textContent).not.toContain("已保存");
});

it("眼睛按钮切换：掩码 → 末 4 位，再点回掩码", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "", hasKey: true, keyHint: "4620" });
	await render();
	const eye = host.querySelector<HTMLButtonElement>('[aria-label="显示 Key"]');
	if (!eye) throw new Error("Missing eye button");
	await act(async () => eye.click());
	expect(keyInput().value).toBe("…4620");
	const eyeOff = host.querySelector<HTMLButtonElement>('[aria-label="隐藏 Key"]');
	if (!eyeOff) throw new Error("Missing eye-off button");
	await act(async () => eyeOff.click());
	expect(keyInput().value).toBe("●●●●●●●●●●●●");
});

it("只点一下输入框又没输入，保存不会清掉已存 key", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" });
	await render();
	await act(async () => keyInput().focus());
	await act(async () => saveButton().click());
	expect(api.setWebSearch).toHaveBeenCalledWith({ baseUrl: "https://api.deepseek.com" });
});

it("没有 key 时输入框为空，提示输入新 key；不再有单独的移除按钮", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "", hasKey: false });
	await render();
	expect(keyInput().value).toBe("");
	await act(async () => keyInput().focus());
	expect(keyInput().placeholder).toBe("输入新的 API Key");
	expect(host.querySelector('[aria-label="移除已保存的 Key"]')).toBeNull();
});

it("保存新 key 后提交端点与 key，并回到掩码态", async () => {
	api.getWebSearch
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: false })
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "9999" });
	await render();
	await typeKey("sk-new-key");
	await act(async () => saveButton().click());
	expect(api.setWebSearch).toHaveBeenCalledWith({
		baseUrl: "https://api.deepseek.com",
		apiKey: "sk-new-key",
	});
	expect(keyInput().value).toBe("●●●●●●●●●●●●");
});

it("没动过输入框时保存只提交端点，不清掉已保存的 key", async () => {
	api.getWebSearch.mockResolvedValue({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" });
	await render();
	await act(async () => saveButton().click());
	expect(api.setWebSearch).toHaveBeenCalledWith({ baseUrl: "https://api.deepseek.com" });
});

it("输入后清空输入框再保存 = 删除已保存的 key", async () => {
	api.getWebSearch
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: true, keyHint: "4620" })
		.mockResolvedValueOnce({ baseUrl: "https://api.deepseek.com", hasKey: false });
	await render();
	await typeKey("sk-typing");
	await typeKey("");
	await act(async () => saveButton().click());
	expect(api.setWebSearch).toHaveBeenCalledWith({ baseUrl: "https://api.deepseek.com", apiKey: "" });
	expect(keyInput().value).toBe("");
});
