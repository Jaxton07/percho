import type { MetaItem, SlashCommandInfo, UIToolCall } from "@percho/shared";
import * as React from "react";
import { type ComponentType, createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { beforeEach, describe, expect, it, vi } from "vitest";

vi.hoisted(() => {
	vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} });
	vi.stubGlobal("navigator", { language: "en" });
});
// SSR 固定读取 Zustand 初始快照；展示测试用真实字典和当前 store 语言替代订阅 hook。
vi.mock("./index", async (importOriginal) => {
	const actual = await importOriginal<typeof import("./index")>();
	return {
		...actual,
		useT: () => (key: Parameters<Translate>[0], params?: Parameters<Translate>[1]) =>
			actual.translate(actual.useI18nStore.getState().language, key, params),
	};
});
vi.mock("thinking-orbs", () => ({ ThinkingOrb: () => null }));
vi.mock("../plugins/Slot", () => ({
	Slot: ({
		fallback,
		props,
	}: {
		fallback: ComponentType<{ tool: UIToolCall }>;
		props: { tool: UIToolCall };
	}) => createElement(fallback, props),
}));

import { summaryLabel } from "../../../chat-presentation/labels";
import { MetaGroup } from "../components/chat/MetaGroup";
import { ToolCallCard } from "../components/chat/ToolCallCard";
import { displayName } from "../components/chat/tool-label";
import { SlashMenu } from "../components/composer/SlashMenu";
import { filterCommands } from "../components/composer/slash-filter";
import { slashPresentation } from "../components/composer/slash-label";
import { type Language, type Translate, translate, useI18nStore } from ".";
import { zh } from "./zh";

const translator =
	(language: Language): Translate =>
	(key, params) =>
		translate(language, key, params);
const t = translator("zh");
const tool: UIToolCall = {
	key: "image",
	id: "image",
	name: "show_image",
	args: "{}",
	output: "",
	state: "done",
};
const compact: SlashCommandInfo = {
	name: "compact",
	description: "Compress session context",
	argumentHint: "[focus]",
	source: "builtin",
	supported: true,
};

beforeEach(() => {
	// Vitest 默认 classic JSX；生产构建由 React 插件使用 automatic JSX。
	vi.stubGlobal("React", React);
	useI18nStore.setState({ language: "zh" });
});

describe("工具名称中文投影", () => {
	it("所有已知内置工具都有中英文名称，未知名称不改写", () => {
		for (const [name, label] of Object.entries(zh.tool.names)) {
			expect(displayName(name, t)).toBe(label);
			expect(displayName(name, translator("en"))).not.toContain("tool.names.");
		}
		for (const name of ["mcp", "custom_tool", "toString"]) {
			expect(displayName(name, t)).toBe(name);
		}
		// MCP 工具是唯一的例外：保留 server 命名空间（`mcp__<server>__<tool>` → `server › tool`）
		expect(displayName("mcp__server__search", t)).toBe("server › search");
	});
	it.each([
		["subagent_send", "向子代理发送消息", "Message subagent"],
		["subagent_wait", "等待子代理", "Wait for subagents"],
		["subagent_status", "查看子代理状态", "Inspect subagents"],
		["subagent_cancel", "中断子代理", "Interrupt subagent"],
		["tool_result_read", "重读工具结果", "Reread tool result"],
		["channel_manage", "管理频道", "Manage channels"],
		["channel_read", "读取频道消息", "Read channel messages"],
		["tool_search", "搜索工具", "Search tools"],
		["show_chart", "显示图表", "Show chart"],
		["web_search", "搜索网页", "Web search"],
		["search_pi_packages", "搜索扩展包", "Search packages"],
		["propose_schedule", "拟定定时任务草案", "Draft a scheduled task"],
		["end_schedule", "查看或停止定时任务", "Look up or stop a scheduled task"],
		["report_schedule_failure", "报告本次定时运行失败", "Report a scheduled run failure"],
	])("%s 在卡片、摘要和插件 API 中均有翻译", (name, chinese, english) => {
		for (const [language, label] of [
			["zh", chinese],
			["en", english],
		] as const) {
			useI18nStore.setState({ language });
			const translate = translator(language);
			expect(displayName(name)).toBe(label);
			expect(summaryLabel(translate, { key: name, category: "other", name, count: 1 })).toBe(`${label} ×1`);
			expect(renderToStaticMarkup(createElement(ToolCallCard, { tool: { ...tool, name } }))).toContain(label);
		}
	});
	it.each([
		["zh", "running", "正在准备图表…"],
		["zh", "done", "图表已就绪"],
		["zh", "error", "图表准备失败"],
		["en", "running", "Preparing chart…"],
		["en", "done", "Chart ready"],
		["en", "error", "Chart preparation failed"],
	] as const)("图表工具详情呈现真实状态 %s %s", (language, state, expected) => {
		useI18nStore.setState({ language });
		const html = renderToStaticMarkup(
			createElement(ToolCallCard, { tool: { ...tool, name: "show_chart", state } }),
		);
		expect(html).toContain(expected);
	});
	it("插件 API 单参数调用跟随当前语言", () => {
		expect(displayName("show_image")).toBe("展示图片");
		useI18nStore.setState({ language: "en" });
		expect(displayName("show_image")).toBe("Show image");
	});
	it("卡片与摘要统一翻译，切到英文恢复英文", () => {
		expect(renderToStaticMarkup(createElement(ToolCallCard, { tool }))).toContain("展示图片");
		expect(summaryLabel(t, { key: "webfetch", category: "other", name: "webfetch", count: 2 })).toBe(
			"读取网页 ×2",
		);
		useI18nStore.setState({ language: "en" });
		expect(renderToStaticMarkup(createElement(ToolCallCard, { tool }))).toContain("Show image");
	});
	it("单独 show_image 也包在外层折叠中，摘要无工具名，关闭时不挂明细", () => {
		const items: MetaItem[] = [{ thinking: "", tools: [tool] }];
		const html = renderToStaticMarkup(createElement(MetaGroup, { items, working: false }));
		expect(html).toContain("group/outer");
		const outerSummary = html.slice(html.indexOf("<summary"), html.indexOf("</summary>"));
		expect(outerSummary).toContain("已完成");
		expect(outerSummary).not.toContain("展示图片");
		expect(html.slice(html.indexOf("</summary>"))).not.toContain("展示图片");
	});
});

describe("内置 slash 命令中文投影", () => {
	it("翻译名称、说明、参数提示，执行标识不变", () => {
		expect(slashPresentation(compact, t)).toEqual({
			label: "压缩",
			description: "压缩会话上下文",
			argumentHint: "[关注重点]",
		});
		expect(compact.name).toBe("compact");
		for (const name of ["name", "export", "settings"]) {
			expect(slashPresentation({ ...compact, name }, t).label).toBe(
				zh.slash.builtin[name as keyof typeof zh.slash.builtin].label,
			);
		}
		expect(slashPresentation({ ...compact, name: "settings" }, t).argumentHint).toBeUndefined();
		expect(slashPresentation(compact, translator("en"))).toEqual({
			label: "compact",
			description: compact.description,
			argumentHint: compact.argumentHint,
		});
	});
	it("skill、模板、扩展（包括与内置同名）及未知内置命令原样保留", () => {
		for (const source of ["skill", "template", "extension"] as const) {
			const command = { ...compact, source };
			expect(slashPresentation(command, t)).toEqual({
				label: "compact",
				description: command.description,
				argumentHint: command.argumentHint,
			});
		}
		const unknown = { ...compact, name: "future" };
		expect(slashPresentation(unknown, t).label).toBe("future");
	});
	it("中英文查询共用同一过滤函数，中文名不匹配同名扩展", () => {
		const extension = { ...compact, source: "extension" as const };
		const commands = [compact, extension];
		expect(filterCommands(commands, "压缩", t)).toEqual([compact]);
		expect(filterCommands(commands, "comp", t)).toEqual(commands);
		expect(filterCommands(commands, "压缩", translator("en"))).toEqual([]);
	});
	it("目标按中文名和 /goal 匹配，不改写同名扩展", () => {
		const goal: SlashCommandInfo = { name: "goal", source: "builtin", description: "Goal", supported: true };
		const commands = [goal, { ...goal, source: "extension" as const }];
		expect(filterCommands(commands, "目", t)).toEqual([goal]);
		expect(filterCommands(commands, "目标", t)).toEqual([goal]);
		expect(filterCommands(commands, "go", t)).toEqual(commands);
		expect(slashPresentation(goal, t)).toMatchObject({ label: "目标", description: "设置或查看会话目标" });
		expect(slashPresentation(goal, translator("en")).label).toBe("goal");
	});
	it("菜单显示中文和原执行标识，说明与参数不再显示英文", () => {
		const html = renderToStaticMarkup(
			createElement(SlashMenu, {
				commands: [compact],
				query: "压缩",
				selectedIndex: 0,
				onSelectedIndexChange: () => {},
				onPick: () => {},
			}),
		);
		expect(html).toContain("压缩");
		expect(html).toContain("/compact");
		expect(html).toContain("[关注重点]");
		expect(html).not.toContain("Compress session context");
		expect(html).not.toContain("[focus]");
	});
});
