// @vitest-environment happy-dom
import { type MetaItem, summarizeCategories, type UIToolCall } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { summaryLabel } from "../../../chat-presentation/labels";
import {
	activityStatus,
	translateActivityStatus,
} from "../../../renderer/src/components/chat/activity-status";
import { translate } from "../../../renderer/src/i18n";
import { MetaGroup } from "./MetaGroup";

vi.mock("thinking-orbs", () => ({
	ThinkingOrb: ({
		paused,
		state,
		size,
		theme,
	}: {
		paused: boolean;
		state: string;
		size: number;
		theme: string;
	}) => <canvas data-paused={paused} data-preset={state} data-size={size} data-theme={theme} />,
}));

let host: HTMLDivElement;
let root: Root;
let hidden: boolean;

beforeEach(() => {
	hidden = false;
	vi.spyOn(document, "hidden", "get").mockImplementation(() => hidden);
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});

afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

async function render(items: MetaItem[], working = true) {
	await act(() =>
		root.render(
			<MetaGroup
				items={items}
				working={working}
				endImmediately={!working}
				subagentCount={0}
				subagentActive={false}
				isDark
			/>,
		),
	);
}

const tool = (name: string, state: UIToolCall["state"], args = '{"path":"allowed detail"}'): UIToolCall => ({
	id: name,
	key: name,
	name,
	state,
	args,
	output: "some tool output",
});

it("publishes only the structured activity label and uses generic work when the kind is unknown", async () => {
	await render([]);
	expect(host.textContent).toBe("Working");
	await render([
		{ thinking: "", tools: [], activity: [{ id: "c0", kind: "thinking", text: "private thinking preview" }] },
	]);
	expect(host.textContent).toBe("Thinking");
	await render([
		{
			thinking: "",
			tools: [],
			activity: [{ id: "c1", kind: "tool", name: "unknown private name", args: "private tool preview" }],
		},
	]);
	expect(host.textContent).toBe("Working");
	await render([{ thinking: "", tools: [tool("read", "running")] }]);
	expect(host.textContent).toBe("Reviewing relevant content");
});

const activityCases = [
	["read", "{}", "正在查看相关内容", "Reviewing relevant content"],
	["write", "{}", "正在编辑相关文件", "Editing relevant files"],
	["bash", '{"command":"npm test"}', "正在运行项目测试", "Running project tests"],
	["bash", '{"command":"git diff"}', "正在查看项目改动", "Reviewing project changes"],
	["bash", "{}", "正在执行命令", "Running a command"],
	["web_search", "{}", "正在联网查询", "Searching online"],
	["subagent_send", "{}", "正在向子代理发送消息", "Messaging subagent"],
	["channel_post", "{}", "发送频道消息", "Sending channel messages"],
	["schedule", '{"action":"create"}', "正在拟定定时任务草案", "Drafting a scheduled task"],
	["schedule", "{}", "正在处理定时任务", "Managing scheduled tasks"],
] as const;

it.each(["zh", "en"] as const)(
	"uses desktop activity copy for the same structured calls (%s)",
	async (language) => {
		vi.spyOn(navigator, "language", "get").mockReturnValue(language === "zh" ? "zh-CN" : "en-US");
		for (const [name, args, zh, en] of activityCases) {
			const expected = language === "zh" ? zh : en;
			const desktop = activityStatus(name, args);
			expect(desktop).not.toBeNull();
			if (desktop)
				expect(translateActivityStatus(desktop, (key, params) => translate(language, key, params))).toBe(
					expected,
				);
			await render([{ thinking: "", tools: [tool(name, "running", args)] }]);
			expect(host.querySelector("button")?.textContent).toBe(expected);
		}
	},
);

it("does not classify commands from the streaming preview, thinking or output", async () => {
	await render([
		{
			thinking: '{"command":"npm test"}',
			tools: [
				{ ...tool("bash", "running", '{"command":"npm test"}'), id: "", output: '{"command":"npm test"}' },
			],
			activity: [{ id: "c0", kind: "tool", name: "bash", args: '{"command":"npm test"}' }],
		},
	]);
	expect(host.querySelector("button")?.textContent).toBe("Running a command");
});

it("classifies an already projected Code Mode child, not the Code Mode script", async () => {
	const root = tool("codemode", "running", '{"code":"unavailable as a classification input"}');
	await render([{ thinking: "", tools: [root] }]);
	expect(host.querySelector("button")?.textContent).toBe("Running a command");
	await render([
		{
			thinking: "",
			tools: [root],
			nestedActivities: [
				{ id: "child", rootId: root.id, name: "bash", args: '{"command":"npm test"}', startedAt: 1 },
			],
		},
	]);
	expect(host.querySelector("button")?.textContent).toBe("Running project tests");
});

it("localizes expanded tool names and counts completed categories without remounting", async () => {
	vi.spyOn(navigator, "language", "get").mockReturnValue("zh-CN");
	const tools = [
		tool("read", "done", "{}"),
		tool("find", "done", "{}"),
		tool("ls", "done", "{}"),
		tool("edit", "done", "{}"),
		tool("write", "done", "{}"),
		tool("bash", "done", '{"command":"npm test"}'),
		tool("web_search", "done", "{}"),
		tool("channel_post", "done", "{}"),
		tool("mcp__read__lookup", "done", "{}"),
		tool("mcp__read__inspect", "done", "{}"),
		tool("custom_TOOL", "done", "{}"),
		{
			...tool("schedule", "running", '{"action":"create"}'),
			scheduleStatus: "pending_confirmation" as const,
		},
	];
	await render([{ thinking: "", tools }]);
	const disclosure = host.querySelector("button");
	await act(() => disclosure?.click());
	expect(Array.from(host.querySelectorAll("summary .tool-name"), (name) => name.textContent)).toEqual([
		"读取",
		"查找文件",
		"列出文件",
		"编辑",
		"写入",
		"执行命令",
		"搜索网页",
		"发送频道消息",
		"read › lookup",
		"read › inspect",
		"custom_TOOL",
		"正在拟定定时任务草案",
	]);
	const completed = [
		{ thinking: "", tools: tools.map((entry): UIToolCall => ({ ...entry, state: "done" })) },
	];
	await render(completed, false);
	expect(host.querySelector("button")).toBe(disclosure);
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
	const desktop = summarizeCategories(completed)
		.map((segment) => summaryLabel((key, params) => translate("zh", key, params), segment))
		.join(" · ");
	expect(desktop).toBe(
		"读取 1 个文件 · 探索 2 次 · 编辑 2 个文件 · 执行 1 条命令 · 搜索网页 ×1 · 发送频道消息 ×1 · read ×2 · custom_TOOL ×1 · 拟定定时任务草案 · 待确认 ×1",
	);
	expect(disclosure?.textContent).toBe(desktop);
	expect(Array.from(host.querySelectorAll("summary .tool-name")).at(-1)?.textContent).toBe(
		"拟定定时任务草案 · 待确认",
	);
});

it("keeps the same status line when opening details and when a single tool reaches its terminal state", async () => {
	await render([{ thinking: "", tools: [tool("read", "running")] }]);
	const disclosure = host.querySelector("button");
	const dots = host.querySelector(".lan-meta-dots");
	const canvas = host.querySelector("canvas");
	expect(canvas?.dataset).toMatchObject({ preset: "connecting", size: "20", theme: "dark", paused: "false" });
	await act(() => disclosure?.click());
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
	expect(host.textContent).toContain("allowed detail");
	expect(host.querySelector(".lan-meta-dots")).toBe(dots);
	expect(host.querySelector("canvas")).toBe(canvas);
	hidden = true;
	await act(() => {
		document.dispatchEvent(new Event("visibilitychange"));
	});
	expect(canvas?.dataset.paused).toBe("true");
	await render([{ thinking: "", tools: [tool("read", "done")] }], false);
	expect(host.querySelector("button")).toBe(disclosure);
	expect(host.querySelector("canvas")).toBeNull();
	expect(disclosure?.textContent).toBe("Read 1 file");
	expect(disclosure?.getAttribute("aria-expanded")).toBe("true");
});
