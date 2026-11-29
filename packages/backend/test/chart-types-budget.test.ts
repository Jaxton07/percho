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
	it("rejects pie totals that overflow without changing accepted values", () => {
		for (const values of [[0, 0], [1, 2], [Number.MAX_VALUE]]) {
			const data = values.map((value, i) => ({ name: String(i), value }));
			const option = { series: [{ type: "pie", name: "P", data }] };
			expect(validateChartRequest({ option }).option).toEqual(option);
		}
		const data = [1e308, 1e308].map((value, i) => ({ name: String(i), value }));
		expect(() => validateChartRequest({ option: { series: [{ type: "pie", name: "P", data }] } })).toThrow(
			/pie.*total/i,
		);
	});
	it("rejects positive pie totals too small for a finite drawing angle", () => {
		for (const values of [
			[Number.MIN_VALUE, Number.MIN_VALUE],
			[1e-308, 1e-308],
		]) {
			const data = values.map((value, i) => ({ name: String(i), value }));
			expect(() => validateChartRequest({ option: { series: [{ type: "pie", name: "P", data }] } })).toThrow(
				/pie.*total/i,
			);
		}
		const data = [1e-307, 1e-307].map((value, i) => ({ name: String(i), value }));
		const option = { series: [{ type: "pie", name: "P", data }] };
		expect(validateChartRequest({ option }).option).toEqual(option);
	});
	it("rejects an unrenderable initially visible pie total but accepts hiding all categories", () => {
		const data = [
			{ name: "Big", value: 1 },
			{ name: "Tiny A", value: Number.MIN_VALUE },
			{ name: "Tiny B", value: Number.MIN_VALUE },
		];
		const series = [{ type: "pie", name: "P", data }];
		expect(() => validateChartRequest({ option: { series, legend: { selected: { Big: false } } } })).toThrow(
			/pie.*total/i,
		);
		const option = { series, legend: { selected: { Big: false, "Tiny A": false, "Tiny B": false } } };
		expect(validateChartRequest({ option }).option).toEqual(option);
	});
	it("validates supported color components and preserves valid literals", () => {
		for (const color of [
			"rgb(1)",
			"hsl(20)",
			"rgb(,,)",
			"rgba(1,2,3)",
			"hsl(2,3%,)",
			"rgb(1e999,2,3)",
			"rgb(1,2,3,4)",
			"rgb(.5,2,3)",
		]) {
			expect(() => validateChartRequest({ option: { ...bar, color: [color] } }), color).toThrow(/color/);
		}
		for (const color of [
			"#abcd",
			"red",
			"rgb(1, 2, 3)",
			"rgb(10%,20%,30%)",
			"rgba(1,2,3,.5)",
			"hsl(20,50%,30%)",
			"hsla(-20,50%,30%,0.5)",
		]) {
			expect(validateChartRequest({ option: { ...bar, color: [color] } }).option.color).toEqual([color]);
		}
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
	it("counts JSON UTF-8 bytes exactly for escaped text and surrogate pairs", () => {
		for (const sample of ["中😀", "\ud800", "\udc00", '"\\\n\t\u0000', "é"]) {
			const name = `key${sample}`;
			const option = {
				...bar,
				title: { text: sample },
				legend: { selected: { [name]: true } },
				series: [{ ...bar.series[0], name }],
			};
			const base = new TextEncoder().encode(JSON.stringify(option)).length;
			option.title.text += "a".repeat(131072 - base);
			expect(() => validateChartRequest({ option }), sample).not.toThrow();
			option.title.text += "a";
			expect(() => validateChartRequest({ option }), sample).toThrow(/131072/);
		}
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
