// @vitest-environment happy-dom
import { type AskUserQuestion, emptyTranscript } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useTranscriptStore } from "../../stores/transcript";
import { InteractionDock } from "./InteractionDock";

const api = vi.hoisted(() => ({ respondExtensionDialog: vi.fn() }));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));

const AUTH: AskUserQuestion = {
	header: "认证方式",
	question: "登录用哪种认证方式？",
	options: [
		{ label: "OAuth (Recommended)", description: "接入现有账号体系" },
		{ label: "API Key", description: "实现简单" },
		{ label: "邮箱验证码" },
	],
};
const FEATURES: AskUserQuestion = {
	header: "功能",
	question: "第一版需要哪些功能？",
	multiSelect: true,
	options: [{ label: "记住登录" }, { label: "多账号切换" }, { label: "退出所有设备" }],
};
const STORAGE: AskUserQuestion = {
	header: "凭据存储",
	question: "凭据存在哪里？",
	options: [{ label: "系统钥匙串" }, { label: "本地加密文件" }],
};

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	api.respondExtensionDialog.mockReset().mockResolvedValue(undefined);
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	vi.unstubAllGlobals();
});

let seq = 0;
async function ask(questions: AskUserQuestion[]) {
	const id = `dialog-${++seq}`;
	useTranscriptStore.setState({
		bySession: {
			fixture: {
				...emptyTranscript(),
				pendingPermissions: [],
				pendingDialogs: [
					{ id, sessionId: "fixture", title: "", kind: "questions", questions, requestedAt: 0 },
				],
			},
		},
	});
	await act(() => root.render(<InteractionDock sessionId="fixture" />));
}

const button = (text: string) => {
	const buttons = [...container.querySelectorAll("button")];
	const found =
		buttons.find((b) => b.textContent === text) ??
		buttons.find((b) => b.getAttribute("aria-label") === text) ??
		buttons.find((b) => b.textContent?.includes(text));
	if (!found) throw new Error(`button not found: ${text}`);
	return found as HTMLButtonElement;
};
const click = (text: string) => act(async () => button(text).click());
const press = (key: string, target: Element = document.activeElement ?? container) =>
	act(async () => {
		target.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
	});
const type = (text: string) =>
	act(async () => {
		const input = container.querySelector("input") as HTMLInputElement;
		Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(input, text);
		input.dispatchEvent(new Event("input", { bubbles: true }));
	});
const lastAnswer = () => api.respondExtensionDialog.mock.lastCall?.[0];
const questionText = () => container.querySelector("p")?.textContent;

it("单题单选：点选项直接提交", async () => {
	await ask([AUTH]);
	expect(container.textContent).toContain("登录用哪种认证方式？");
	await click("API Key");
	expect(lastAnswer()).toEqual({
		requestId: `dialog-${seq}`,
		answer: { answers: [{ selected: ["API Key"] }] },
	});
});

it("单题单选：数字键直选，方向键 + 回车选高亮项", async () => {
	await ask([AUTH]);
	await press("3");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: ["邮箱验证码"] }] });
	api.respondExtensionDialog.mockClear();
	await ask([AUTH]);
	await press("ArrowDown");
	await press("Enter");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: ["API Key"] }] });
});

/** happy-dom 不排版：直接给元素指定「内容尺寸 / 显示尺寸」，模拟是否被省略 */
function sized(el: Element, content: number, shown: number, axis: "Width" | "Height") {
	Object.defineProperty(el, `scroll${axis}`, { configurable: true, value: content });
	Object.defineProperty(el, `client${axis}`, { configurable: true, value: shown });
}
const hover = (el: Element) =>
	act(async () => {
		el.dispatchEvent(new MouseEvent("mouseover", { bubbles: true }));
	});
const tooltipText = () => document.querySelector('[role="tooltip"]')?.textContent ?? null;

it("短标签与选项说明只有被省略时，悬停才显示全文", async () => {
	await ask([{ ...AUTH, header: "很长很长的认证方式短标签" }]);
	const header = [...container.querySelectorAll("span.truncate")].find((el) =>
		el.textContent?.includes("很长"),
	);
	const description = [...container.querySelectorAll("span.line-clamp-2")][0];
	if (!header || !description) throw new Error("missing clipped text");
	sized(header, 120, 120, "Width");
	sized(header, 20, 20, "Height");
	await hover(header);
	expect(tooltipText()).toBeNull();
	sized(header, 300, 120, "Width");
	await hover(header);
	expect(tooltipText()).toBe("很长很长的认证方式短标签");
	await act(async () => header.dispatchEvent(new MouseEvent("mouseout", { bubbles: true })));
	expect(tooltipText()).toBeNull();
	sized(description, 300, 300, "Width");
	sized(description, 60, 40, "Height");
	await hover(description);
	expect(tooltipText()).toBe("接入现有账号体系");
});

it("焦点在按钮上时 Enter 不会替用户选中高亮项", async () => {
	await ask([AUTH]);
	await press("Enter", button("interaction.askUser.skip"));
	expect(api.respondExtensionDialog).not.toHaveBeenCalled();
});

it("× 与 Esc 关闭整张卡", async () => {
	await ask([AUTH]);
	await click("interaction.askUser.close");
	expect(lastAnswer()?.answer).toEqual({ cancelled: true });
	api.respondExtensionDialog.mockClear();
	await ask([AUTH]);
	await press("Escape");
	expect(lastAnswer()?.answer).toEqual({ cancelled: true });
});

it("提交失败时卡片保留并显示错误，可再次提交", async () => {
	api.respondExtensionDialog.mockRejectedValueOnce(new Error("submit failed"));
	await ask([AUTH]);
	await click("API Key");
	expect(container.querySelector("details.error-note pre")?.textContent).toBe("submit failed");
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(1);
	await click("API Key");
	expect(api.respondExtensionDialog).toHaveBeenCalledTimes(2);
	expect(useTranscriptStore.getState().bySession.fixture?.pendingDialogs).toHaveLength(0);
});

it("多选：切换选中，主按钮在没选时置灰，选完点提交", async () => {
	await ask([FEATURES]);
	expect(container.textContent).toContain("interaction.askUser.multiSelect");
	expect(button("interaction.submit").disabled).toBe(true);
	await click("退出所有设备");
	await click("记住登录");
	await click("多账号切换");
	await click("多账号切换");
	expect(api.respondExtensionDialog).not.toHaveBeenCalled();
	await click("interaction.submit");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: ["记住登录", "退出所有设备"] }] });
});

it("自行撰写回复：单选题里与选项互斥，回车等同主按钮", async () => {
	await ask([AUTH, STORAGE]);
	await click("凭据存储");
	await click("系统钥匙串");
	expect(api.respondExtensionDialog).toHaveBeenCalledTimes(1);
	api.respondExtensionDialog.mockClear();
	await ask([AUTH]);
	await type("先用 GitHub 登录");
	expect(button("interaction.submit").disabled).toBe(false);
	await press("Enter", container.querySelector("input") as HTMLInputElement);
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: [], custom: "先用 GitHub 登录" }] });
});

it("多选题里自行撰写回复可与选项并存", async () => {
	await ask([FEATURES]);
	await click("记住登录");
	await type("  加一个设备管理页  ");
	await click("interaction.submit");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: ["记住登录"], custom: "加一个设备管理页" }] });
});

it("单题点跳过：直接提交为跳过", async () => {
	await ask([AUTH]);
	await click("interaction.askUser.skip");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: [] }] });
});

it("多题：单选自动翻页，跳过在中间题翻页、最后一题提交", async () => {
	await ask([AUTH, FEATURES, STORAGE]);
	expect(container.textContent).toContain("1 / 3");
	await click("OAuth (Recommended)");
	expect(questionText()).toBe(FEATURES.question);
	expect(button("interaction.askUser.next").textContent).toBe("interaction.askUser.next");
	await click("interaction.askUser.skip");
	expect(questionText()).toBe(STORAGE.question);
	expect(api.respondExtensionDialog).not.toHaveBeenCalled();
	await click("interaction.askUser.skip");
	expect(lastAnswer()?.answer).toEqual({
		answers: [{ selected: ["OAuth (Recommended)"] }, { selected: [] }, { selected: [] }],
	});
});

it("多题：点题目标签与箭头切题，已填答案保留，未答题提交为跳过", async () => {
	await ask([AUTH, FEATURES, STORAGE]);
	await click("凭据存储");
	expect(questionText()).toBe(STORAGE.question);
	await type("先存本地");
	await click("interaction.askUser.previous");
	expect(questionText()).toBe(FEATURES.question);
	await click("记住登录");
	await press("ArrowRight");
	expect((container.querySelector("input") as HTMLInputElement).value).toBe("先存本地");
	expect(button("功能").querySelector("svg")).not.toBeNull();
	expect(button("认证方式").querySelector("svg")).toBeNull();
	await click("interaction.submit");
	expect(lastAnswer()?.answer).toEqual({
		answers: [{ selected: [] }, { selected: ["记住登录"] }, { selected: [], custom: "先存本地" }],
	});
});

it("多题：主按钮在中间题是下一题，第一题时左箭头置灰", async () => {
	await ask([AUTH, FEATURES]);
	expect(button("interaction.askUser.previous").disabled).toBe(true);
	await click("功能");
	expect(button("interaction.askUser.next").disabled).toBe(true);
	await click("记住登录");
	await click("interaction.submit");
	expect(lastAnswer()?.answer).toEqual({ answers: [{ selected: [] }, { selected: ["记住登录"] }] });
});
