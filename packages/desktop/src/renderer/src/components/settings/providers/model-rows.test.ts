import type { ModelThinkingLevelMap } from "@percho/shared";
import { describe, expect, it } from "vitest";
import {
	disableThinkingLevel,
	EMPTY_MODEL_ROW,
	enableThinkingLevel,
	formatTokenCount,
	modelsToRows,
	moveThinkingLevel,
	parseTokenCount,
	rowFromUpstreamModel,
	rowsToModelInputs,
	rowsValid,
	setThinkingLevelValue,
	splitPastedModelIds,
	supportedThinkingLevels,
	thinkingLevelValue,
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

describe("思考档位映射", () => {
	it("按 SDK 规则计算可用档位：关闭只有 off，缺省支持 off~high", () => {
		expect(supportedThinkingLevels(EMPTY_MODEL_ROW)).toEqual(["off"]);
		expect(supportedThinkingLevels({ ...EMPTY_MODEL_ROW, reasoning: true })).toEqual([
			"off",
			"minimal",
			"low",
			"medium",
			"high",
		]);
		expect(
			supportedThinkingLevels({
				reasoning: true,
				thinkingLevelMap: { off: null, minimal: "low", medium: null, high: "high", xhigh: "xhigh" },
			}),
		).toEqual(["minimal", "low", "high", "xhigh"]);
	});

	it("启用档位：off~high 回到默认，扩展档必须显式写同名值", () => {
		expect(
			enableThinkingLevel(
				{ ...EMPTY_MODEL_ROW, reasoning: true, thinkingLevelMap: { medium: null } },
				"medium",
			),
		).toEqual({ ...EMPTY_MODEL_ROW, reasoning: true });

		const xhigh = enableThinkingLevel({ ...EMPTY_MODEL_ROW, id: "m", reasoning: true }, "xhigh");
		expect(xhigh.thinkingLevelMap).toEqual({ xhigh: "xhigh" });
		expect(rowsToModelInputs([xhigh])).toEqual([
			{ id: "m", reasoning: true, thinkingLevelMap: { xhigh: "xhigh" } },
		]);
	});

	it("禁用档位：off~high 写 null，扩展档删键", () => {
		const base = { ...EMPTY_MODEL_ROW, id: "m", reasoning: true };
		expect(disableThinkingLevel(base, "medium").thinkingLevelMap).toEqual({ medium: null });
		expect(
			disableThinkingLevel({ ...base, thinkingLevelMap: { xhigh: "xhigh", max: "max" } }, "xhigh")
				.thinkingLevelMap,
		).toEqual({ max: "max" });
	});

	it("参数值默认回显档位名；清空后提交回落默认，扩展档保持同名直传", () => {
		const base = { ...EMPTY_MODEL_ROW, id: "m", reasoning: true };
		expect(thinkingLevelValue(base, "off")).toBe("");
		expect(thinkingLevelValue(base, "low")).toBe("low");
		expect(thinkingLevelValue({ ...base, thinkingLevelMap: { high: "max" } }, "high")).toBe("max");

		// 行内清空保持空白（方便重新输入），提交时不写，跟随 SDK 默认
		const cleared = setThinkingLevelValue({ ...base, thinkingLevelMap: { high: "max" } }, "high", "");
		expect(cleared.thinkingLevelMap).toEqual({ high: "" });
		expect(rowsToModelInputs([cleared])).toEqual([{ id: "m", reasoning: true }]);

		// 编辑时必须能清空输入；只有保存时才回填同名值，确保扩展档仍然可用。
		const clearedMax = setThinkingLevelValue({ ...base, thinkingLevelMap: { max: "high" } }, "max", "");
		expect(thinkingLevelValue(clearedMax, "max")).toBe("");
		expect(supportedThinkingLevels(clearedMax)).toContain("max");
		expect(rowsToModelInputs([clearedMax])).toEqual([
			{ id: "m", reasoning: true, thinkingLevelMap: { max: "max" } },
		]);
	});

	it("切换档位：旧档禁用，新档只带显式自定义过的值", () => {
		const row = {
			...EMPTY_MODEL_ROW,
			id: "m",
			reasoning: true,
			thinkingLevelMap: { low: "medium" } as ModelThinkingLevelMap,
		};
		expect(moveThinkingLevel(row, "low", "high").thinkingLevelMap).toEqual({
			low: null,
			high: "medium",
		});
		// 未自定义的档位切换后，目标档按新档位名走默认
		const plain = { ...EMPTY_MODEL_ROW, id: "plain", reasoning: true };
		expect(moveThinkingLevel(plain, "low", "high").thinkingLevelMap).toEqual({ low: null });
		expect(moveThinkingLevel(enableThinkingLevel(plain, "xhigh"), "xhigh", "max").thinkingLevelMap).toEqual({
			max: "max",
		});
	});

	it("切换到或离开 off 时不把关闭思考参数与开启思考参数混用", () => {
		const row = { ...EMPTY_MODEL_ROW, id: "m", reasoning: true };
		expect(
			moveThinkingLevel({ ...row, thinkingLevelMap: { off: "none" } }, "off", "max").thinkingLevelMap,
		).toEqual({
			off: null,
			max: "max",
		});
		expect(
			moveThinkingLevel({ ...row, thinkingLevelMap: { off: null, high: "max" } }, "high", "off")
				.thinkingLevelMap,
		).toEqual({
			high: null,
		});
	});

	it("旧上限数据按新规则回显并原样提交", () => {
		const old = { id: "m", reasoning: true, thinkingLevelMap: { high: null, xhigh: null, max: null } };
		const rows = modelsToRows([old]);
		expect(supportedThinkingLevels(rows[0] ?? EMPTY_MODEL_ROW)).toEqual(["off", "minimal", "low", "medium"]);
		expect(rowsToModelInputs(rows)).toEqual([old]);
	});

	it("无映射模型只打开思考开关不会脏写", () => {
		const row = { ...EMPTY_MODEL_ROW, id: "m", reasoning: true };
		expect(rowsToModelInputs([row])).toEqual([{ id: "m", reasoning: true }]);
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
