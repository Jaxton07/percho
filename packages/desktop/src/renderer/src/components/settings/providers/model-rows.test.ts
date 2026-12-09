import type { ModelThinkingLevelMap, ThinkingLevel } from "@percho/shared";
import { describe, expect, it } from "vitest";
import {
	EMPTY_MODEL_ROW,
	formatTokenCount,
	modelsToRows,
	modelThinkingLimitPatch,
	parseTokenCount,
	rowFromUpstreamModel,
	rowsToModelInputs,
	rowsValid,
	rowThinkingLimit,
	splitPastedModelIds,
} from "./model-rows";

describe("parseTokenCount", () => {
	it("解析裸数字与 k 后缀", () => {
		expect(parseTokenCount("256000")).toBe(256000);
		expect(parseTokenCount("256k")).toBe(256000);
		expect(parseTokenCount("128K")).toBe(128000);
		expect(parseTokenCount(" 16k ")).toBe(16000);
		expect(parseTokenCount("1.5k")).toBe(1500);
	});

	it("拒绝非法输入", () => {
		expect(parseTokenCount("abc")).toBeNull();
		expect(parseTokenCount("0")).toBeNull();
		expect(parseTokenCount("-5")).toBeNull();
		expect(parseTokenCount("1.5")).toBeNull(); // 非整数
		expect(parseTokenCount("0.0001k")).toBeNull(); // 0.1 token 非整数
		expect(parseTokenCount("")).toBeNull();
	});
});

describe("formatTokenCount", () => {
	it("整千折叠为 k，其余原样", () => {
		expect(formatTokenCount(256000)).toBe("256k");
		expect(formatTokenCount(128000)).toBe("128k");
		expect(formatTokenCount(999)).toBe("999");
		expect(formatTokenCount(65536)).toBe("65536");
	});
});

describe("rowsValid / rowsToModelInputs", () => {
	it("全空行合法：模型列表留空 = 沿用内置模型列表（仅覆写 baseUrl）", () => {
		expect(
			rowsValid([{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false }]),
		).toBe(true);
		expect(
			rowsValid([
				{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false },
				{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false },
			]),
		).toBe(true);
		expect(
			rowsValid([{ id: "gpt-5", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false }]),
		).toBe(true);
	});

	it("全空行转换为空数组（不落盘 models 键）", () => {
		expect(
			rowsToModelInputs([{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false }]),
		).toEqual([]);
	});

	it("ctx/out 留空合法，非法值不合法", () => {
		const base = { id: "m1", reasoning: false, imageInput: false };
		expect(rowsValid([{ ...base, contextWindow: "abc", maxTokens: "" }])).toBe(false);
		expect(rowsValid([{ ...base, contextWindow: "256k", maxTokens: "64k" }])).toBe(true);
	});

	it("转换时丢弃空行、留空字段不落盘", () => {
		const inputs = rowsToModelInputs([
			{ id: " gpt-5.6-terra ", contextWindow: "256k", maxTokens: "", reasoning: true, imageInput: true },
			{ id: "", contextWindow: "", maxTokens: "", reasoning: false, imageInput: false },
			{ id: "gpt-5-mini", contextWindow: "", maxTokens: "16k", imageInput: false },
		]);
		expect(inputs).toEqual([
			{ id: "gpt-5.6-terra", reasoning: true, contextWindow: 256000, maxTokens: undefined, imageInput: true },
			{
				id: "gpt-5-mini",
				reasoning: undefined,
				contextWindow: undefined,
				maxTokens: 16000,
				imageInput: undefined,
			},
		]);
	});
});

describe("modelsToRows", () => {
	it("从 ProviderInfo.models 预填，保留未设置状态", () => {
		expect(
			modelsToRows([
				{ id: "a", name: "a", reasoning: true, contextWindow: 256000 },
				{ id: "b", name: "b" },
			]),
		).toEqual([
			{ id: "a", contextWindow: "256k", maxTokens: "", reasoning: true, imageInput: false },
			{ id: "b", contextWindow: "", maxTokens: "", imageInput: false },
		]);
	});

	it("空列表兜底一个空行", () => {
		expect(modelsToRows([])).toEqual([{ id: "", contextWindow: "", maxTokens: "", imageInput: false }]);
	});
});

describe("splitPastedModelIds", () => {
	it("逗号/换行拆分，普通文本返回 null", () => {
		expect(splitPastedModelIds("gpt-5, gpt-5-mini\ngpt-5-nano")).toEqual([
			"gpt-5",
			"gpt-5-mini",
			"gpt-5-nano",
		]);
		expect(splitPastedModelIds("gpt-5")).toBeNull();
		expect(splitPastedModelIds(",,\n")).toBeNull();
	});
});

describe("模型思考上限", () => {
	it.each<[ThinkingLevel, ModelThinkingLevelMap | undefined]>([
		["off", undefined],
		["minimal", { low: null, medium: null, high: null, xhigh: null, max: null }],
		["low", { medium: null, high: null, xhigh: null, max: null }],
		["medium", { high: null, xhigh: null, max: null }],
		["high", { xhigh: null, max: null }],
		["xhigh", { xhigh: "xhigh", max: null }],
		["max", { xhigh: "xhigh", max: "max" }],
	])("%s 保存为连续档位并正确回填", (limit, thinkingLevelMap) => {
		const original = rowFromUpstreamModel({
			id: "m",
			reasoning: true,
			thinkingLevelMap: { off: null, max: "max" },
		});
		const inputs = rowsToModelInputs([{ ...original, ...modelThinkingLimitPatch(limit) }]);
		expect(inputs).toEqual([{ id: "m", reasoning: limit !== "off", thinkingLevelMap }]);
		expect(modelsToRows(inputs).map(rowThinkingLimit)).toEqual([limit]);
	});

	it("旧的 reasoning:false 与无映射 reasoning:true 原样提交", () => {
		const original = [
			{ id: "off", reasoning: false, thinkingLevelMap: { max: "max" } },
			{ id: "default", reasoning: true },
			{ id: "unset" },
		];
		const rows = modelsToRows(original);
		expect(rows.map(rowThinkingLimit)).toEqual(["off", "high", "off"]);
		expect(rowsToModelInputs(rows)).toEqual(original);
		expect(rowThinkingLimit(EMPTY_MODEL_ROW)).toBe("off");
	});

	it.each<ModelThinkingLevelMap>([
		{ medium: null, high: "high" },
		{ minimal: "low" },
		{ off: null },
		{ max: "max" },
		{ minimal: null, low: null, medium: null, high: null },
	])("既有自定义映射 %j 不能误显示为连续上限", (thinkingLevelMap) => {
		const row = rowFromUpstreamModel({ id: "m", reasoning: true, thinkingLevelMap });
		expect(rowThinkingLimit(row)).toBe("custom");
		expect(rowsToModelInputs([{ ...row, imageInput: true }])).toEqual([
			{ id: "m", reasoning: true, thinkingLevelMap, imageInput: true },
		]);
	});
});

describe("rowFromUpstreamModel", () => {
	it("选中上游模型后把 ID 与上下文/输出/思考/图像一起填好", () => {
		expect(
			rowFromUpstreamModel({
				id: "m",
				contextWindow: 200000,
				maxTokens: 32000,
				reasoning: true,
				imageInput: true,
			}),
		).toEqual({ id: "m", contextWindow: "200k", maxTokens: "32k", reasoning: true, imageInput: true });
	});

	it("目录里查不到能力时留空，落盘时不写、跟随 SDK 默认", () => {
		expect(rowFromUpstreamModel({ id: "m" })).toEqual({
			id: "m",
			contextWindow: "",
			maxTokens: "",
			imageInput: false,
		});
	});

	it("带出 SDK 目录的思考档位映射，并在行 → 提交之间原样保住", () => {
		const thinkingLevelMap = { minimal: "minimal", low: "low", medium: null, high: "high", xhigh: "xhigh" };
		const row = rowFromUpstreamModel({ id: "m", reasoning: true, thinkingLevelMap });

		expect(row).toMatchObject({ id: "m", reasoning: true, thinkingLevelMap });
		expect(rowsToModelInputs([row])).toEqual([{ id: "m", reasoning: true, thinkingLevelMap }]);
	});

	it("已落盘的 thinkingLevelMap 编辑回填再提交不丢", () => {
		const thinkingLevelMap = { low: "low", high: "high", max: null as null | string };
		expect(modelsToRows([{ id: "m", reasoning: true, thinkingLevelMap }])).toEqual([
			{ id: "m", contextWindow: "", maxTokens: "", reasoning: true, imageInput: false, thinkingLevelMap },
		]);
		expect(rowsToModelInputs(modelsToRows([{ id: "m", reasoning: true, thinkingLevelMap }]))).toEqual([
			{ id: "m", reasoning: true, thinkingLevelMap },
		]);
	});
});
