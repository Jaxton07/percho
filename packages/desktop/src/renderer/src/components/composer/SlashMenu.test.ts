import type { SlashCommandInfo } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { filterCommands, SOURCE_ORDER } from "./slash-filter";

function cmd(name: string, source: SlashCommandInfo["source"]): SlashCommandInfo {
	return { name, description: "", source, supported: true };
}

describe("filterCommands", () => {
	const commands: SlashCommandInfo[] = [
		cmd("compact", "builtin"),
		cmd("rename", "builtin"),
		cmd("summary", "template"),
		cmd("skill:mindmap", "skill"),
		cmd("skill:research", "skill"),
		cmd("help", "extension"),
	];

	it("空 query 返回全部且顺序不变", () => {
		expect(filterCommands(commands, "")).toEqual(commands);
	});
	it("空查询也按菜单分组排序，键盘选择与可见顺序一致", () => {
		expect(filterCommands([...commands].reverse(), "")).toEqual([
			cmd("rename", "builtin"),
			cmd("compact", "builtin"),
			cmd("summary", "template"),
			cmd("skill:research", "skill"),
			cmd("skill:mindmap", "skill"),
			cmd("help", "extension"),
		]);
	});
	it("非 skill 命令维持前缀匹配，不误伤 skill", () => {
		expect(filterCommands(commands, "comp")).toEqual([cmd("compact", "builtin")]);
		expect(filterCommands(commands, "hel")).toEqual([cmd("help", "extension")]);
		expect(filterCommands(commands, "compact")).toEqual([cmd("compact", "builtin")]);
	});
	it("skill: 前缀可命中", () => {
		expect(filterCommands(commands, "skill:m")).toEqual([cmd("skill:mindmap", "skill")]);
	});
	it("去前缀后前缀命中 skill", () => {
		expect(filterCommands(commands, "mind")).toEqual([cmd("skill:mindmap", "skill")]);
		expect(filterCommands(commands, "mindmap")).toEqual([cmd("skill:mindmap", "skill")]);
	});
	it("去前缀后子串命中（前缀命中在前，子串在后）", () => {
		expect(filterCommands(commands, "indmap")).toEqual([cmd("skill:mindmap", "skill")]);
		const more: SlashCommandInfo[] = [cmd("skill:game-map", "skill"), cmd("skill:mindmap", "skill")];
		expect(filterCommands(more, "map")).toEqual([
			cmd("skill:game-map", "skill"),
			cmd("skill:mindmap", "skill"),
		]);
		expect(filterCommands(more, "m")).toEqual([
			cmd("skill:mindmap", "skill"),
			cmd("skill:game-map", "skill"),
		]);
	});
	it("无匹配返回空", () => {
		expect(filterCommands(commands, "zzzz")).toEqual([]);
	});
	it("顺序与菜单分组一致：Enter/Tab 按下标取到的就是高亮的那条", () => {
		const mixed: SlashCommandInfo[] = [
			cmd("skill:sync-docs", "skill"),
			cmd("skill:easy", "skill"),
			cmd("sync", "extension"),
		];
		const result = filterCommands(mixed, "sy");
		expect(result).toEqual([
			cmd("skill:sync-docs", "skill"),
			cmd("skill:easy", "skill"),
			cmd("sync", "extension"),
		]);
		// SlashMenu 按 SOURCE_ORDER 分组渲染，use-slash-menu 直接按下标取 filterCommands 的结果
		expect(result).toEqual(SOURCE_ORDER.flatMap((source) => result.filter((c) => c.source === source)));
	});
});
