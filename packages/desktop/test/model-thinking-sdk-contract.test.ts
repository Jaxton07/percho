import { getSupportedThinkingLevels, type Model } from "@earendil-works/pi-ai";
import type { ModelThinkingLevelMap } from "@percho/shared";
import { expect, it } from "vitest";
import { supportedThinkingLevels } from "../src/renderer/src/components/settings/providers/model-rows";

const cases: { name: string; reasoning: boolean; thinkingLevelMap?: ModelThinkingLevelMap }[] = [
	{ name: "关闭思考", reasoning: false, thinkingLevelMap: { off: null, max: "max" } },
	{ name: "缺省映射", reasoning: true },
	{
		name: "非连续档位、别名以及扩展档须显式启用",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: "low", medium: null, xhigh: null, max: "max" },
	},
	{
		name: "全部档位显式禁用",
		reasoning: true,
		thinkingLevelMap: { off: null, minimal: null, low: null, medium: null, high: null },
	},
];

it.each(cases)("模型档位编辑器遵循 SDK 的支持规则：$name", ({ reasoning, thinkingLevelMap }) => {
	const model: Model<"openai-completions"> = {
		id: "fixture",
		name: "Fixture",
		api: "openai-completions",
		provider: "fixture",
		baseUrl: "https://example.invalid/v1",
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128000,
		maxTokens: 16384,
		reasoning,
		thinkingLevelMap,
	};
	expect(supportedThinkingLevels(model)).toEqual(getSupportedThinkingLevels(model));
});
