// @vitest-environment happy-dom

import type { ChartResult } from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Text } from "zrender";

vi.mock("echarts/core", async (importOriginal) => {
	const core = await importOriginal<typeof import("echarts/core")>();
	const { SVGRenderer } = await import("echarts/renderers");
	core.use([SVGRenderer]);
	return {
		...core,
		init: () => core.init(null, undefined, { renderer: "svg", ssr: true, width: 640, height: 320 }),
	};
});

import { mountChart } from "./chart-engine";

beforeEach(() => {
	vi.spyOn(window, "getComputedStyle").mockImplementation(
		() =>
			({
				fontSize: "11px",
				getPropertyValue: () => "#777777",
			}) as unknown as CSSStyleDeclaration,
	);
});

const result: ChartResult = {
	version: 1,
	palette: "berry",
	option: {
		xAxis: { type: "category", data: ["A", "B"] },
		yAxis: { type: "value", name: "kg" },
		series: [
			{ type: "line", name: "one", data: [0, null] },
			{ type: "line", name: "two", data: [-1, 2] },
		],
	},
};

describe("chart engine", () => {
	it("keeps the approved pie presentation uncluttered without changing its data", async () => {
		const core = await import("echarts/core");
		let instance: ReturnType<typeof core.init> | undefined;
		const original = core.init;
		vi.spyOn(core, "init").mockImplementation((...args) => {
			instance = original(...args);
			return instance;
		});
		const data = [
			{ name: "Direct", value: 40 },
			{ name: "Search", value: 60 },
		];
		const handle = mountChart(
			document.createElement("div"),
			{
				version: 1,
				palette: "sky",
				option: { series: [{ type: "pie", name: "Source", data }] },
			},
			{ visiblePercentLabel: "Visible share" },
		);
		if (!instance) throw new Error("Missing ECharts instance");
		const series = (
			instance.getOption().series as {
				label: { show: boolean };
				labelLine: { show: boolean };
				data: unknown;
			}[]
		)[0];
		if (!series) throw new Error("Missing pie series");
		expect(series.label.show).toBe(false);
		expect(series.labelLine.show).toBe(false);
		expect(series.data).toEqual(data);
		expect(instance?.renderToSVGString()).not.toContain(">Direct<");
		handle.dispose();
		vi.restoreAllMocks();
	});
	it.each([
		["sky", "#518EFF", "#83ACFF"],
		["berry", "#F777AD", "#FF9BC5"],
		["lagoon", "#20C5AC", "#57DFC8"],
		["sunny", "#FFAA53", "#FFC37D"],
	] as const)("uses the %s palette in both themes", async (palette, light, dark) => {
		const core = await import("echarts/core");
		let instance: ReturnType<typeof core.init> | undefined;
		const original = core.init;
		vi.spyOn(core, "init").mockImplementation((...args) => {
			instance = original(...args);
			return instance;
		});
		document.documentElement.dataset.theme = "light";
		const handle = mountChart(
			document.createElement("div"),
			{ ...result, palette },
			{ visiblePercentLabel: "Visible share" },
		);
		expect((instance?.getOption().color as string[] | undefined)?.[0]).toBe(light);
		expect(instance?.renderToSVGString().toLowerCase()).toContain(light.toLowerCase());
		document.documentElement.dataset.theme = "dark";
		handle.updateTheme();
		expect((instance?.getOption().color as string[] | undefined)?.[0]).toBe(dark);
		expect(instance?.renderToSVGString().toLowerCase()).toContain(dark.toLowerCase());
		handle.dispose();
		vi.restoreAllMocks();
	});
	it("applies actual palette and preserves selection across theme changes", async () => {
		const core = await import("echarts/core");
		let instance: ReturnType<typeof core.init> | undefined;
		const original = core.init;
		vi.spyOn(core, "init").mockImplementation((...args) => {
			instance = original(...args);
			return instance;
		});
		document.documentElement.dataset.theme = "light";
		const handle = mountChart(document.createElement("div"), result, {
			selected: { one: false },
			visiblePercentLabel: "Visible share",
		});
		expect((instance?.getOption().legend as { show: boolean }[] | undefined)?.[0]?.show).toBe(false);
		expect(instance?.getOption().color).toEqual([
			"#F777AD",
			"#A18AFF",
			"#5AB7F5",
			"#FFC46D",
			"#43CDB3",
			"#FF9A7F",
		]);
		handle.setSelection({ one: false, two: true });
		document.documentElement.dataset.theme = "dark";
		handle.updateTheme();
		expect(instance?.getOption().color).toEqual([
			"#FF9BC5",
			"#BDA7FF",
			"#86CCFF",
			"#FFD58F",
			"#70DFCA",
			"#FFB39D",
		]);
		expect(
			(instance?.getOption().legend as { selected: Record<string, boolean> }[] | undefined)?.[0]?.selected
				.one,
		).toBe(false);
		handle.setSelection({ one: true, two: false });
		expect(
			(instance?.getOption().legend as { selected: Record<string, boolean> }[] | undefined)?.[0]?.selected
				.two,
		).toBe(false);
		expect(result.option.legend).toBeUndefined();
		handle.dispose();
		vi.restoreAllMocks();
	});
	it("renders tooltip fields literally with public ZRender SVG text, preserving native markers", async () => {
		const core = await import("echarts/core");
		let instance: ReturnType<typeof core.init> | undefined;
		const original = core.init;
		vi.spyOn(core, "init").mockImplementation((...args) => {
			instance = original(...args);
			return instance;
		});
		const hostile = "{a|b} {{x|y}} <script>alert(1)</script>";
		const cases: { chart: ChartResult; point: unknown; expected: string[] }[] = [
			{
				chart: {
					...result,
					option: {
						...result.option,
						yAxis: { type: "value", name: hostile },
						series: [{ type: "line", name: hostile, data: [1, 2] }],
					},
				},
				point: [
					{
						seriesType: "line",
						seriesName: hostile,
						axisValueLabel: hostile,
						value: 1,
						marker: "{marker|●} ",
					},
				],
				expected: [hostile, `● ${hostile}: 1 ${hostile}`],
			},
			{
				chart: {
					...result,
					option: {
						series: [
							{
								type: "pie",
								name: hostile,
								dimensions: ["label", hostile],
								data: [{ name: hostile, value: 3 }],
							},
						],
					},
				},
				point: {
					seriesType: "pie",
					seriesName: hostile,
					name: hostile,
					value: 3,
					percent: 100,
					marker: "{marker|●} ",
				},
				expected: [hostile, `● ${hostile}: 3 ${hostile}`, "Visible share: 100%"],
			},
			{
				chart: {
					...result,
					option: {
						xAxis: { type: "value", name: hostile },
						yAxis: { type: "value", name: hostile },
						series: [{ type: "scatter", name: hostile, dimensions: [hostile, hostile], data: [[2, 4]] }],
					},
				},
				point: { seriesType: "scatter", seriesName: hostile, value: [2, 4] },
				expected: [hostile, `${hostile}: 2`, `${hostile}: 4`],
			},
		];
		for (const { chart, point, expected } of cases) {
			const handle = mountChart(document.createElement("div"), chart, {
				visiblePercentLabel: "Visible share",
			});
			const formatter = (
				instance?.getOption().tooltip as { formatter: (point: unknown) => string }[] | undefined
			)?.[0]?.formatter;
			expect(formatter).toBeDefined();
			const text = new Text({ style: { text: formatter?.(point), rich: { marker: { fill: "#123456" } } } });
			const zr = instance?.getZr();
			zr?.clear();
			// ECharts bundles its own declarations for the same ZRender element type.
			zr?.add(text as unknown as Parameters<NonNullable<typeof zr>["add"]>[0]);
			const svg = instance?.renderToSVGString() ?? "";
			const svgDocument = new DOMParser().parseFromString(svg, "image/svg+xml");
			expect([...svgDocument.querySelectorAll("text")].map((node) => node.textContent).join("")).toBe(
				expected.join(""),
			);
			expect(svgDocument.querySelector("script")).toBeNull();
			if (expected.some((line) => line.includes("●"))) expect(svg).toContain("#123456");
			handle.dispose();
		}
		vi.restoreAllMocks();
	});
	it("preserves explicit colors and builds pie and scatter tooltips from event data", async () => {
		const core = await import("echarts/core");
		let instance: ReturnType<typeof core.init> | undefined;
		const original = core.init;
		vi.spyOn(core, "init").mockImplementation((...args) => {
			instance = original(...args);
			return instance;
		});
		const pie: ChartResult = {
			version: 1,
			palette: "sky",
			option: {
				color: ["#123456"],
				series: [
					{
						type: "pie",
						name: "total",
						color: "#abcdef",
						itemStyle: { color: "#aabbcc" },
						data: [
							{ name: "A", value: 3 },
							{ name: "B", value: 7 },
						],
					},
				],
			},
		};
		const handle = mountChart(document.createElement("div"), pie, { visiblePercentLabel: "Visible share" });
		const option = instance?.getOption();
		expect(option?.color).toEqual(["#123456"]);
		expect(
			(option?.series as { itemStyle: { color: string }; stillShowZeroSum: boolean }[] | undefined)?.[0],
		).toMatchObject({ itemStyle: { color: "#aabbcc" }, stillShowZeroSum: false });
		const formatter = (option?.tooltip as { formatter: (point: unknown) => string }[] | undefined)?.[0]
			?.formatter;
		expect(
			formatter?.({ seriesType: "pie", seriesName: "total", name: "A", value: 3, percent: 30 }),
		).toContain("Visible share: 30%");
		handle.updateTheme();
		expect(instance?.getOption().color).toEqual(["#123456"]);
		handle.dispose();
		const scatter: ChartResult = {
			version: 1,
			palette: "sky",
			option: {
				xAxis: { type: "value", name: "ms" },
				yAxis: { type: "value", name: "kg" },
				series: [{ type: "scatter", name: "points", dimensions: ["time", "weight"], data: [[2, 4]] }],
			},
		};
		const scatterHandle = mountChart(document.createElement("div"), scatter, {
			visiblePercentLabel: "Visible share",
		});
		const scatterFormatter = (
			instance?.getOption().tooltip as { formatter: (point: unknown) => string }[] | undefined
		)?.[0]?.formatter;
		expect(scatterFormatter?.({ seriesType: "scatter", seriesName: "points", value: [2, 4] })).toBe(
			"points\ntime: 2 ms\nweight: 4 kg",
		);
		scatterHandle.dispose();
		vi.restoreAllMocks();
	});
});
