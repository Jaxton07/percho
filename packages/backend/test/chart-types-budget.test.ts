import { chartHasData, readChartResult, validateChartRequest } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { makeShowChartTool } from "../src/tools/show-chart";

const axes = { xAxis: { type: "category", data: ["a", "b"] }, yAxis: { type: "value" } };
const bar = { ...axes, series: [{ type: "bar", name: "B", data: [0, -2] }] };
const pie = { series: [{ type: "pie", name: "P", radius: ["40%", "70%"], data: [{ name: "a", value: 0 }] }] };
const scatter = {
	xAxis: { type: "value" },
	yAxis: { type: "value" },
	series: [{ type: "scatter", name: "S", dimensions: ["x", "y"], data: [[-1, 0]] }],
};

describe("chart types and budgets", () => {
	it("accepts production tool examples and preserves semantics", async () => {
		const tool = makeShowChartTool();
		expect((tool.parameters.properties.option as { type?: string }).type).toBe("object");
		for (const option of [
			bar,
			pie,
			scatter,
			{ ...axes, series: [{ type: "line", name: "L", data: [null, 0] }] },
		]) {
			const result = await tool.execute("id", { option } as never, undefined as never, undefined as never);
			expect(readChartResult(result.details.chart)?.option).toEqual(option);
		}
		expect(chartHasData(validateChartRequest({ option: bar }))).toBe(true);
		expect(chartHasData(validateChartRequest({ option: pie }))).toBe(false);
	});
	it("rejects invalid data and unsafe fields", () => {
		for (const option of [
			{ ...bar, color: [] },
			{ ...bar, yAxis: { type: "value", min: 20, max: 5 } },
			{ ...bar, series: [{ ...bar.series[0], data: [1] }] },
			{ ...pie, series: [{ ...pie.series[0], data: [{ name: "a", value: -1 }] }] },
			{ ...scatter, series: [{ ...scatter.series[0], data: [[1, null]] }] },
			{ ...bar, series: [{ ...bar.series[0], itemStyle: { color: "url(https://evil)" } }] },
		])
			expect(() => validateChartRequest({ option })).toThrow();
	});
	it("supports styles and legends without weakening the whitelist", () => {
		const option = {
			...bar,
			title: { text: "Title", subtext: "Sub" },
			color: ["#abc", "rgba(1, 2, 3, 0.5)", "blue"],
			legend: { selected: { B: false } },
			series: [{ ...bar.series[0], itemStyle: { color: "#123456", opacity: 0.5 } }],
		};
		expect(validateChartRequest({ option }).option).toEqual(option);
		expect(() =>
			validateChartRequest({ option: { ...option, tooltip: { formatter: "<script>" } } }),
		).toThrow();
		expect(() =>
			validateChartRequest({ option: { ...bar, series: [bar.series[0], bar.series[0]] } }),
		).toThrow(/name/);
		expect(() =>
			validateChartRequest({
				option: {
					...pie,
					series: [
						{
							...pie.series[0],
							data: [
								{ name: "a", value: 1 },
								{ name: "a", value: 2 },
							],
						},
					],
				},
			}),
		).toThrow(/name/);
		expect(
			chartHasData(
				validateChartRequest({ option: { ...bar, series: [{ ...bar.series[0], data: [null, null] }] } }),
			),
		).toBe(false);
	});
	it("enforces cumulative point and UTF-8 budgets, and safely rejects historical oversized data", () => {
		const make = (n: number) => ({
			xAxis: { type: "category", data: Array(n).fill("") },
			yAxis: { type: "value" },
			series: [{ type: "bar", name: "x", data: Array(n).fill(null) }],
		});
		expect(() => validateChartRequest({ option: make(10000) })).not.toThrow();
		expect(() => validateChartRequest({ option: make(10001) })).toThrow();
		expect(
			readChartResult({
				version: 1,
				palette: "sky",
				option: { ...bar, title: { text: "中".repeat(44000) } },
			}),
		).toBeNull();
		const input = { option: { ...bar, title: { text: "" } } };
		const base = new TextEncoder().encode(JSON.stringify(input.option)).length;
		input.option.title.text = "a".repeat(131072 - base);
		expect(() => validateChartRequest(input)).not.toThrow();
		input.option.title.text += "a";
		expect(() => validateChartRequest(input)).toThrow(/131072/);
		const many = (count: number) => ({
			...axes,
			series: Array.from({ length: count }, (_, i) => ({ type: "bar", name: String(i), data: [null, null] })),
		});
		expect(() => validateChartRequest({ option: many(20) })).not.toThrow();
		expect(() => validateChartRequest({ option: many(21) })).toThrow();
		const deep: Record<string, unknown> = {};
		let cursor = deep;
		for (let i = 0; i < 20; i++) {
			const next = {};
			cursor.child = next;
			cursor = next;
		}
		expect(readChartResult({ version: 1, palette: "sky", option: deep })).toBeNull();
	});
});
