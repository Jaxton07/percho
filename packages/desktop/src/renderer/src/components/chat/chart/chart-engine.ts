import { assertRenderablePieTotal, type ChartResult } from "@percho/shared";
import { BarChart, LineChart, PieChart, ScatterChart } from "echarts/charts";
import { AriaComponent, GridComponent, TooltipComponent } from "echarts/components";
import { init, use } from "echarts/core";
import { CanvasRenderer } from "echarts/renderers";
import { chartPalettes } from "./palettes";

use([
	LineChart,
	BarChart,
	PieChart,
	ScatterChart,
	GridComponent,
	TooltipComponent,
	AriaComponent,
	CanvasRenderer,
]);

interface MountOptions {
	selected?: Record<string, boolean>;
	visiblePercentLabel: string;
}

interface TooltipPoint {
	seriesType: string;
	seriesName: string;
	name?: string;
	axisValueLabel?: string;
	value: number | null | [number, number];
	percent?: number;
	marker?: string;
}

// ZRender parses rich text once; protect literal braces without changing their displayed character.
const literal = (text: string) => text.replaceAll("{", "{__percho_literal|{}");

export function mountChart(element: HTMLElement, result: ChartResult, options: MountOptions) {
	const color = (name: string) => getComputedStyle(element).getPropertyValue(name).trim();
	const fontSize = () => Number.parseFloat(getComputedStyle(element).fontSize);
	const palette = () =>
		result.option.color ??
		chartPalettes[result.palette][document.documentElement.dataset.theme === "dark" ? "dark" : "light"];
	const chart = init(element, undefined, { renderer: "canvas" });
	const style = () => ({
		font: fontSize(),
		faint: color("--color-ink-faint"),
		text: color("--color-ink-2"),
		rule: color("--color-rule"),
		surface: color("--color-surface"),
	});
	const theme = () => {
		const s = style();
		return {
			color: palette(),
			textStyle: { fontSize: s.font, color: s.text },
			xAxis: result.option.xAxis
				? {
						axisLabel: { color: s.faint, fontSize: s.font },
						nameTextStyle: { color: s.faint, fontSize: s.font },
						splitLine: { lineStyle: { color: s.rule } },
					}
				: undefined,
			yAxis: result.option.yAxis
				? {
						axisLabel: { color: s.faint, fontSize: s.font },
						nameTextStyle: { color: s.faint, fontSize: s.font },
						splitLine: { lineStyle: { color: s.rule } },
					}
				: undefined,
			tooltip: { backgroundColor: s.surface, textStyle: { color: s.text, fontSize: s.font } },
		};
	};
	const format = (input: unknown) => {
		const points = (Array.isArray(input) ? input : [input]) as TooltipPoint[];
		const first = points[0];
		if (!first) return "";
		if (first.seriesType === "pie") {
			const series = result.option.series.find((item) => item.name === first.seriesName);
			const unit = series?.type === "pie" ? series.dimensions?.[1] : undefined;
			return [
				first.name ? literal(first.name) : "",
				`${first.marker ?? ""}${literal(first.seriesName)}: ${first.value}${unit ? ` ${literal(unit)}` : ""}`,
				first.percent === undefined ? "" : `${literal(options.visiblePercentLabel)}: ${first.percent}%`,
			]
				.filter(Boolean)
				.join("\n");
		}
		if (first.seriesType === "scatter" && Array.isArray(first.value)) {
			const series = result.option.series.find((item) => item.name === first.seriesName);
			const dimensions = series?.type === "scatter" ? series.dimensions : undefined;
			const values = first.value;
			const dimension = (index: 0 | 1, axisName: string | undefined) => {
				const name = dimensions?.[index] || axisName || (index === 0 ? "X" : "Y");
				return `${literal(name)}: ${values[index]}${dimensions?.[index] && axisName && axisName !== name ? ` ${literal(axisName)}` : ""}`;
			};
			return [
				literal(first.seriesName),
				dimension(0, result.option.xAxis?.name),
				dimension(1, result.option.yAxis?.name),
			].join("\n");
		}
		const unit = result.option.xAxis?.type === "value" ? result.option.xAxis.name : result.option.yAxis?.name;
		return [
			literal(first.axisValueLabel ?? first.name ?? ""),
			...points
				.filter((point) => point.value !== null)
				.map(
					(point) =>
						`${point.marker ?? ""}${literal(point.seriesName)}: ${point.value}${unit ? ` ${literal(unit)}` : ""}`,
				),
		]
			.filter(Boolean)
			.join("\n");
	};
	let selected = { ...result.option.legend?.selected, ...options.selected };
	const visible = (name: string) => !Object.hasOwn(selected, name) || selected[name] !== false;
	const seriesOptions = () => {
		const colors = palette();
		return result.option.series.map(({ color: seriesColor, ...series }, index) => {
			const baseColor = series.itemStyle?.color ?? seriesColor ?? colors[index % colors.length];
			if (series.type === "pie") {
				assertRenderablePieTotal(
					series.data.reduce((sum, item) => (visible(item.name) ? sum + item.value : sum), 0),
				);
			}
			const data =
				series.type === "pie"
					? series.data
							.map((item, i) => ({
								...item,
								itemStyle: {
									...item.itemStyle,
									color:
										item.itemStyle?.color ??
										series.itemStyle?.color ??
										seriesColor ??
										colors[i % colors.length],
								},
							}))
							.filter((item) => visible(item.name))
					: visible(series.name)
						? series.data
						: [];
			return {
				...series,
				data,
				itemStyle: { ...series.itemStyle, color: baseColor },
				...(series.type === "line"
					? {
							showSymbol: false,
							connectNulls: false,
							lineStyle: { color: series.lineStyle?.color ?? baseColor, ...series.lineStyle },
						}
					: {}),
				...(series.type === "pie"
					? { stillShowZeroSum: false, label: { show: false }, labelLine: { show: false } }
					: {}),
			};
		});
	};
	const axis = { axisLine: { show: false }, axisTick: { show: false }, axisLabel: { hideOverlap: true } };
	try {
		chart.setOption({
			animation: false,
			...theme(),
			aria: { enabled: true },
			grid: { left: 12, right: 18, top: 30, bottom: 45, outerBoundsMode: "same" },
			...(result.option.xAxis
				? {
						xAxis: {
							...axis,
							...result.option.xAxis,
							...theme().xAxis,
							splitLine: { ...theme().xAxis?.splitLine, show: result.option.xAxis.type === "value" },
						},
					}
				: {}),
			...(result.option.yAxis
				? {
						yAxis: {
							...axis,
							...result.option.yAxis,
							...theme().yAxis,
							splitLine: { ...theme().yAxis?.splitLine, show: result.option.yAxis.type === "value" },
						},
					}
				: {}),
			series: seriesOptions(),
			tooltip: {
				...theme().tooltip,
				trigger:
					result.option.series[0]?.type === "line" || result.option.series[0]?.type === "bar"
						? "axis"
						: "item",
				renderMode: "richText",
				borderWidth: 0,
				formatter: format,
			},
		});
	} catch (error) {
		chart.dispose();
		throw error;
	}
	return {
		resize: () => chart.resize(),
		dispose: () => chart.dispose(),
		updateTheme: () => chart.setOption({ ...theme(), series: seriesOptions() }),
		setSelection: (next: Record<string, boolean>) => {
			selected = { ...next };
			chart.setOption({ series: seriesOptions() });
		},
	};
}
