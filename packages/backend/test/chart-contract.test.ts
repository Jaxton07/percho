import {
	type AgentSessionEvent,
	chartHasData,
	emptyTranscript,
	readChartDetails,
	readChartResult,
	reduceEvent,
	validateChartRequest,
} from "@percho/shared";
import { describe, expect, it } from "vitest";
import { toSessionMessages } from "../src/session/messages";

const option = () => ({
	xAxis: { type: "category", data: ["a", "b"] },
	yAxis: { type: "value", name: "USD" },
	series: [{ type: "line", name: "sales", data: [0, -2] }],
});
describe("chart contract", () => {
	it("实时结束事件按调用身份保留成功载荷", () => {
		const event = (type: string, fields: Record<string, unknown> = {}) =>
			({ type, ...fields }) as AgentSessionEvent;
		let state = reduceEvent(emptyTranscript(), event("agent_start"));
		state = reduceEvent(
			state,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_start",
					contentIndex: 0,
					partial: { content: [{ type: "toolCall", name: "show_chart" }] },
				},
			}),
		);
		state = reduceEvent(
			state,
			event("message_update", {
				assistantMessageEvent: {
					type: "toolcall_end",
					contentIndex: 0,
					toolCall: { id: "a", name: "show_chart", arguments: {} },
				},
			}),
		);
		const chart = validateChartRequest({ option: option() });
		state = reduceEvent(
			state,
			event("tool_execution_end", {
				toolCallId: "a",
				toolName: "show_chart",
				isError: false,
				result: { details: { chart } },
			}),
		);
		expect(state.streaming?.tools[0]?.chart).toEqual(chart);
	});
	it("保留零、负数、缺失与默认配色，空值不伪造数据", () => {
		const result = validateChartRequest({ option: option() });
		expect(result).toMatchObject({ version: 1, palette: "sky", option: option() });
		expect(chartHasData(result)).toBe(true);
		expect(
			chartHasData(
				validateChartRequest({
					option: { ...option(), series: [{ type: "line", name: "x", data: [null, null] }] },
				}),
			),
		).toBe(false);
		expect(readChartDetails({ chart: result })).toEqual(result);
		expect(readChartResult({ ...result, version: 2 })).toBeNull();
	});
	it("受理额度内的默认配置在补全配色后仍能从持久化结果恢复", () => {
		const input = { option: { ...option(), title: { text: "" } } };
		const bytes = new TextEncoder().encode(JSON.stringify(input)).length;
		input.option.title.text = "a".repeat(131072 - bytes);
		const chart = validateChartRequest(input);
		expect(readChartResult(chart)).toEqual(chart);
	});
	it("拒绝不安全字段、错误值、重复名称和不对齐数据", () => {
		for (const bad of [
			{ ...option(), tooltip: { formatter: "<script>" } },
			{ ...option(), series: [{ type: "line", name: "x", data: [1] }] },
			{ ...option(), series: [{ type: "line", name: "x", data: [1, "2"] }] },
			{ ...option(), series: [{ type: "line", name: "x", data: [1, Infinity] }] },
			{ ...option(), series: [option().series[0], option().series[0]] },
		])
			expect(() => validateChartRequest({ option: bad })).toThrow();
		expect(
			validateChartRequest({ option: { ...option(), title: { text: "https://example.com <script>" } } })
				.option.title?.text,
		).toContain("https://");
	});
	it("历史仅匹配真实成功结果，按调用身份回填", () => {
		const chart = validateChartRequest({ option: option() });
		const messages = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "a", name: "show_chart", arguments: {} },
					{ type: "toolCall", id: "b", name: "show_chart", arguments: {} },
				],
			},
			{ role: "toolResult", toolCallId: "b", isError: true, details: { chart }, content: [] },
			{ role: "toolResult", toolCallId: "a", isError: false, details: { chart }, content: [] },
		]);
		const first = messages[0];
		if (first?.role !== "assistant") throw new Error("missing assistant");
		expect(first.tools[0]?.chart).toEqual(chart);
		expect(first.tools[1]?.chart).toBeUndefined();
	});
});
