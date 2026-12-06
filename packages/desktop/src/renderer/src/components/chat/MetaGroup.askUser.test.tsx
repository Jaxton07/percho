// @vitest-environment happy-dom
import { buildChatRows, emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { activityStatus } from "./activity-status";
import { MetaGroup } from "./MetaGroup";
import { summarizeAskUserArgs } from "./ToolCallCard";

vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => null }));
vi.mock("../../i18n", () => ({
	useT: () => (key: string, params?: Record<string, unknown>) =>
		params ? `${key}${JSON.stringify(params)}` : key,
	translate: (_language: string, key: string) => key,
	useI18nStore: { getState: () => ({ language: "en" }) },
}));

const QUESTIONS = [
	{
		header: "认证方式",
		question: "登录用哪种认证方式？",
		options: [{ label: "OAuth" }, { label: "API Key" }],
	},
	{
		header: "功能",
		question: "需要哪些功能？",
		multiSelect: true,
		options: [{ label: "搜索" }, { label: "导出" }],
	},
	{ header: "存储", question: "凭据存在哪里？", options: [{ label: "钥匙串" }, { label: "文件" }] },
];

let root: ReturnType<typeof createRoot>;
let element: HTMLDivElement;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	element = document.createElement("div");
	document.body.append(element);
	root = createRoot(element);
});
afterEach(async () => {
	await act(() => root.unmount());
	element.remove();
	vi.unstubAllGlobals();
});

/** 走真实 live 事件：模型调用 ask_user → 执行结束（成功 / 报错） */
async function renderAfterAsk(result: { isError: boolean; details?: unknown }) {
	let state = emptyTranscript();
	const send = (type: string, fields: object = {}) => {
		state = reduceEvent(state, { type, ...fields } as SessionEvent);
	};
	const call = { type: "toolCall", id: "ask", name: "ask_user", arguments: { questions: QUESTIONS } };
	send("agent_start");
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } },
	});
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call },
	});
	send("tool_execution_start", { toolCallId: "ask", toolName: "ask_user", args: { questions: QUESTIONS } });
	send("tool_execution_end", {
		toolCallId: "ask",
		toolName: "ask_user",
		...result,
		result: { details: result.details },
	});
	const row = buildChatRows(state, "session").find((item) => item.kind === "metaGroup");
	if (row?.kind !== "metaGroup") throw new Error("missing tool row");
	await act(async () => root.render(<MetaGroup items={row.items} working={false} />));
	return element;
}

it("回答后问答回执露在工具组折叠之外：选项、多选、自行撰写回复、跳过", async () => {
	await renderAfterAsk({
		isError: false,
		details: {
			questions: QUESTIONS,
			answers: [
				{ selected: ["OAuth"] },
				{ selected: ["搜索", "导出"], custom: "再加打印" },
				{ selected: [] },
			],
		},
	});
	const receipt = element.querySelector(".grid");
	expect(receipt?.closest("details")).toBeNull();
	expect(element.textContent).toContain('message.askUser.answered{"count":3}');
	expect(receipt?.textContent).toContain("认证方式");
	expect(receipt?.textContent).toContain("OAuth");
	expect(receipt?.textContent).toContain(
		"搜索message.askUser.separator导出message.askUser.separator“再加打印”",
	);
	expect(receipt?.textContent).toContain("message.askUser.skipped");
});

it("用户关闭提问：只显示一行说明", async () => {
	await renderAfterAsk({ isError: false, details: { questions: QUESTIONS, dismissed: true } });
	expect(element.textContent).toContain("message.askUser.dismissed");
	expect(element.querySelector(".grid")).toBeNull();
});

it("工具报错（停止 / 会话关闭）时不显示回执", async () => {
	await renderAfterAsk({ isError: true });
	expect(element.textContent).not.toContain("message.askUser");
});

it("提问工具行折叠摘要显示第一题短标签与题数，运行中显示等待回答", () => {
	const t = (key: string, params?: Record<string, unknown>) => `${key}${JSON.stringify(params)}`;
	expect(summarizeAskUserArgs(JSON.stringify({ questions: QUESTIONS }), t as never)).toBe(
		'tool.askUserSummary{"header":"认证方式","count":3}',
	);
	expect(summarizeAskUserArgs(JSON.stringify({ questions: QUESTIONS.slice(0, 1) }), t as never)).toBe(
		"认证方式",
	);
	expect(summarizeAskUserArgs('{"questions":[{"hea', t as never)).toBe("");
	expect(activityStatus("ask_user")).toEqual({ kind: "askUser" });
});
