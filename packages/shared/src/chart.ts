export const CHART_PALETTE_IDS = ["sky", "berry", "lagoon", "sunny"] as const;
export type ChartPalette = (typeof CHART_PALETTE_IDS)[number];
export type ChartAxis =
	| { type: "category"; data: string[]; name?: string }
	| { type: "value"; name?: string; min?: number; max?: number };
export interface ChartItemStyle {
	color?: string;
	opacity?: number;
	borderColor?: string;
	borderWidth?: number;
}
export interface ChartLineStyle {
	color?: string;
	width?: number;
	opacity?: number;
	type?: "solid" | "dashed" | "dotted";
}
type SeriesBase = { name: string; color?: string; itemStyle?: ChartItemStyle };
export type ChartSeries =
	| (SeriesBase & { type: "line"; data: (number | null)[]; smooth?: boolean; lineStyle?: ChartLineStyle })
	| (SeriesBase & { type: "bar"; data: (number | null)[]; barWidth?: number | string })
	| (SeriesBase & {
			type: "pie";
			data: { name: string; value: number; itemStyle?: ChartItemStyle }[];
			radius?: number | string | [number | string, number | string];
			dimensions?: [string, string];
	  })
	| (SeriesBase & {
			type: "scatter";
			data: [number, number][];
			dimensions?: [string, string];
			symbolSize?: number;
	  });
export interface ChartOption {
	title?: { text?: string; subtext?: string };
	xAxis?: ChartAxis;
	yAxis?: ChartAxis;
	legend?: { selected?: Record<string, boolean> };
	color?: string[];
	series: ChartSeries[];
}
export interface ChartRequest {
	option: ChartOption;
	palette?: ChartPalette;
}
export interface ChartResult {
	version: 1;
	option: ChartOption;
	palette: ChartPalette;
}
export const CHART_LIMITS = {
	maxBytes: 128 * 1024,
	maxPoints: 10000,
	maxSeries: 20,
	maxDepth: 10,
	maxNodes: 50000,
} as const;
const { maxBytes: MAX_BYTES, maxPoints: MAX_POINTS, maxSeries: MAX_SERIES } = CHART_LIMITS;
const CHART_FIELDS = {
	request: ["option", "palette"],
	result: ["version", "option", "palette"],
	option: ["title", "xAxis", "yAxis", "legend", "color", "series"],
	title: ["text", "subtext"],
	axis: ["type", "data", "name", "min", "max"],
	itemStyle: ["color", "opacity", "borderColor", "borderWidth"],
	lineStyle: ["color", "width", "opacity", "type"],
	series: [
		"type",
		"name",
		"data",
		"smooth",
		"color",
		"itemStyle",
		"lineStyle",
		"barWidth",
		"radius",
		"dimensions",
		"symbolSize",
	],
	pieItem: ["name", "value", "itemStyle"],
	legend: ["selected"],
} as const;

// This guide and validation share their field names; nested SDK schemas must not coerce chart values.
export const CHART_OPTION_GUIDE = [
	"Only the following pure-JSON fields are accepted; unlisted fields are rejected.",
	`option fields: ${CHART_FIELDS.option.join(", ")}. series is a nonempty array of one type: line, bar, pie, or scatter.`,
	`title fields: ${CHART_FIELDS.title.join(", ")}; both are optional text.`,
	`xAxis/yAxis fields: ${CHART_FIELDS.axis.join(", ")}. type is category (data: text array, no min/max) or value (optional finite min/max, min < max). name is optional text supplying the unit/axis description.`,
	`series fields: ${CHART_FIELDS.series.join(", ")}. name is nonblank unique text. line/bar data are finite numbers or null gaps, aligned with one category and one value axis; scatter data are finite [x,y] pairs with two value axes; pie data are named nonnegative values, one series and no axes. Numeric strings are not converted.`,
	`pie item fields: ${CHART_FIELDS.pieItem.join(", ")}. name is nonblank unique text, value is a finite nonnegative number; both the total and the initially visible total must be finite and, when positive, large enough for finite drawing angles; unrenderable totals are rejected without rescaling the original values.`,
	"Only line supports smooth:boolean and lineStyle; only bar supports barWidth: nonnegative pixels or 0-100% text; only pie supports radius: nonnegative pixels, 0-100% text, or an inner/outer pair. pie/scatter dimensions are exactly two text labels; only scatter supports nonnegative symbolSize.",
	`itemStyle fields: ${CHART_FIELDS.itemStyle.join(", ")}; lineStyle fields: ${CHART_FIELDS.lineStyle.join(", ")}. Colors use #rgb/#rgba/#rrggbb/#rrggbbaa, basic CSS names, or comma-separated rgb/rgba/hsl/hsla with exactly 3/4 finite decimal components (RGB components are decimal numbers with a leading digit or percentages, alpha may be a percentage; HSL hue is a number and saturation/lightness are percentages). Widths are nonnegative finite numbers, opacity is 0-1, line type is solid/dashed/dotted. option.color is a nonempty color array, at most ${CHART_LIMITS.maxSeries} entries. Explicit colors override the preset.`,
	`legend fields: ${CHART_FIELDS.legend.join(", ")}. selected maps existing series names (pie: category names) to booleans; it sets initial visibility.`,
	"No tooltip, grid, graphic, toolbox, dataset, callback, function, HTML renderer, link or external-resource fields. The app supplies tooltip presentation. Empty/all-missing data and zero-total pie are successful no-data results.",
].join(" ");

// Bound traversal before serialization, including malformed historical payloads.
function budget(value: unknown): void {
	let bytes = 0,
		nodes = 0;
	const add = (count: number) => {
		bytes += count;
		if (bytes > MAX_BYTES) throw new Error(`chart exceeds ${MAX_BYTES} UTF-8 bytes`);
	};
	const addString = (value: string) => {
		if (value.length > MAX_BYTES) throw new Error(`chart exceeds ${MAX_BYTES} UTF-8 bytes`);
		const json = JSON.stringify(value);
		let count = json.length;
		for (let i = 0; i < json.length; i++) {
			const code = json.charCodeAt(i);
			if (code >= 0xd800 && code <= 0xdbff) {
				count += 2;
				i++;
			} else if (code >= 0x800) count += 2;
			else if (code >= 0x80) count++;
		}
		add(count);
	};
	function visit(v: unknown, depth: number): void {
		if (++nodes > CHART_LIMITS.maxNodes || depth > CHART_LIMITS.maxDepth)
			throw new Error("chart exceeds structure budget");
		if (v === null || typeof v === "boolean" || typeof v === "number") {
			if (typeof v === "number" && !Number.isFinite(v)) throw new Error("numbers must be finite");
			add(JSON.stringify(v).length);
			return;
		}
		if (typeof v === "string") {
			addString(v);
			return;
		}
		if (!v || typeof v !== "object") throw new Error("chart must contain only JSON values");
		if (Array.isArray(v)) {
			if (v.length > MAX_POINTS) throw new Error(`chart array exceeds ${MAX_POINTS} items`);
			add(1);
			for (let i = 0; i < v.length; i++) {
				if (i) add(1);
				visit(v[i], depth + 1);
			}
			add(1);
			return;
		}
		if (Object.getPrototypeOf(v) !== Object.prototype) throw new Error("chart must contain plain objects");
		const keys = Object.keys(v);
		if (keys.length > MAX_POINTS) throw new Error("chart object exceeds structure budget");
		add(1);
		for (const [i, key] of keys.entries()) {
			if (i) add(1);
			addString(key);
			add(1);
			visit((v as Record<string, unknown>)[key], depth + 1);
		}
		add(1);
	}
	visit(value, 0);
}
function object(value: unknown, path: string, keys: readonly string[]): Record<string, unknown> {
	if (
		!value ||
		typeof value !== "object" ||
		Array.isArray(value) ||
		Object.getPrototypeOf(value) !== Object.prototype
	)
		throw new Error(`${path} must be an object`);
	const record = value as Record<string, unknown>;
	const allowed = new Set(keys);
	for (const key of Object.keys(record))
		if (!allowed.has(key)) throw new Error(`${path}.${key} is not supported`);
	return record;
}
function text(value: unknown, path: string): string {
	if (typeof value !== "string") throw new Error(`${path} must be text`);
	return value;
}
function optionalText(value: unknown, path: string): void {
	if (value !== undefined) text(value, path);
}
function finite(value: unknown, path: string): void {
	if (typeof value !== "number" || !Number.isFinite(value))
		throw new Error(`${path} must be a finite number`);
}
function functionalColor(value: string): boolean {
	const match = /^(rgb|rgba|hsl|hsla)\((.*)\)$/i.exec(value);
	if (!match || match[1] === undefined || match[2] === undefined) return false;
	const kind = match[1].toLowerCase();
	const parts = match[2].split(",").map((part) => part.trim());
	if (parts.length !== (kind.endsWith("a") ? 4 : 3)) return false;
	return parts.every((part, i) => {
		if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(part)) return false;
		if (kind.startsWith("rgb") && i < 3 && !part.endsWith("%") && /^[+-]?\./.test(part)) return false;
		if (
			kind.startsWith("hsl") &&
			((i === 0 && part.endsWith("%")) || (i > 0 && i < 3 && !part.endsWith("%")))
		)
			return false;
		return Number.isFinite(Number.parseFloat(part));
	});
}
export function assertRenderablePieTotal(total: number): void {
	if (!Number.isFinite(total)) throw new Error("pie total cannot be calculated: sum exceeds finite range");
	// ECharts divides a full-circle angle by the total before multiplying each value.
	if (total > 0 && !Number.isFinite((2 * Math.PI) / total))
		throw new Error("pie total cannot be calculated: total is too small for finite drawing angles");
}
function color(value: unknown, path: string): void {
	if (
		typeof value !== "string" ||
		!(
			/^(#[\da-f]{3,4}|#[\da-f]{6}|#[\da-f]{8})$/i.test(value) ||
			functionalColor(value) ||
			/^(?:transparent|black|white|red|green|blue|yellow|orange|purple|pink|gray|grey|cyan|magenta|navy|teal|lime|maroon|olive|silver|aqua|fuchsia)$/i.test(
				value,
			)
		)
	)
		throw new Error(`${path} must be a safe color literal`);
}
function style(value: unknown, path: string, line = false): void {
	const s = object(value, path, line ? CHART_FIELDS.lineStyle : CHART_FIELDS.itemStyle);
	for (const [key, v] of Object.entries(s)) {
		if (key === "color" || key === "borderColor") color(v, `${path}.${key}`);
		else if (key === "type") {
			if (v !== "solid" && v !== "dashed" && v !== "dotted") throw new Error(`${path}.type is invalid`);
		} else {
			finite(v, `${path}.${key}`);
			if ((v as number) < 0 || (key === "opacity" && (v as number) > 1))
				throw new Error(`${path}.${key} is invalid`);
		}
	}
}
function axis(value: unknown, path: string): Record<string, unknown> {
	const a = object(value, path, CHART_FIELDS.axis);
	optionalText(a.name, `${path}.name`);
	if (a.type === "category") {
		if (!Array.isArray(a.data) || a.min !== undefined || a.max !== undefined)
			throw new Error(`${path} requires category data`);
		a.data.forEach((v, i) => {
			text(v, `${path}.data[${i}]`);
		});
	} else if (a.type === "value") {
		if (a.data !== undefined) throw new Error(`${path}.data is not supported for value axes`);
		if (a.min !== undefined) finite(a.min, `${path}.min`);
		if (a.max !== undefined) finite(a.max, `${path}.max`);
		if (typeof a.min === "number" && typeof a.max === "number" && a.min >= a.max)
			throw new Error(`${path}.min must be less than max`);
	} else throw new Error(`${path}.type must be category or value`);
	return a;
}
function size(value: unknown, path: string): void {
	if (typeof value === "number" && Number.isFinite(value) && value >= 0) return;
	if (
		typeof value === "string" &&
		/^(?:\d+(?:\.\d+)?|\.\d+)%$/.test(value) &&
		Number.parseFloat(value) <= 100
	)
		return;
	throw new Error(`${path} must be a nonnegative number or percentage`);
}
export function validateChartRequest(input: unknown): ChartResult {
	const request = object(input, "request", CHART_FIELDS.request);
	budget(request.option);
	const palette = request.palette ?? "sky";
	if (!CHART_PALETTE_IDS.includes(palette as ChartPalette)) throw new Error("palette is invalid");
	const option = object(request.option, "option", CHART_FIELDS.option);
	if (option.title !== undefined) {
		const t = object(option.title, "option.title", CHART_FIELDS.title);
		optionalText(t.text, "option.title.text");
		optionalText(t.subtext, "option.title.subtext");
	}
	if (option.color !== undefined) {
		if (!Array.isArray(option.color) || option.color.length === 0 || option.color.length > MAX_SERIES)
			throw new Error(`option.color must have 1 to ${MAX_SERIES} colors`);
		option.color.forEach((v, i) => {
			color(v, `option.color[${i}]`);
		});
	}
	const x = option.xAxis === undefined ? undefined : axis(option.xAxis, "option.xAxis");
	const y = option.yAxis === undefined ? undefined : axis(option.yAxis, "option.yAxis");
	if (!Array.isArray(option.series) || !option.series.length || option.series.length > MAX_SERIES)
		throw new Error(`option.series must contain 1-${MAX_SERIES} series`);
	let points = 0;
	const names = new Set<string>();
	const categories = new Set<string>();
	let type: unknown;
	for (const [i, raw] of option.series.entries()) {
		const path = `option.series[${i}]`;
		const s = object(raw, path, CHART_FIELDS.series);
		if (!["line", "bar", "pie", "scatter"].includes(s.type as string))
			throw new Error(`${path}.type is invalid`);
		if (type !== undefined && type !== s.type) throw new Error("mixed series types are not supported");
		type = s.type;
		const name = text(s.name, `${path}.name`);
		if (!name.trim() || names.has(name)) throw new Error(`${path}.name must be nonempty and unique`);
		names.add(name);
		if (!Array.isArray(s.data)) throw new Error(`${path}.data must be an array`);
		points += s.data.length;
		if (points > MAX_POINTS) throw new Error(`option.series exceeds ${MAX_POINTS} data points`);
		if (s.color !== undefined) color(s.color, `${path}.color`);
		if (s.itemStyle !== undefined) style(s.itemStyle, `${path}.itemStyle`);
		for (const key of ["smooth", "lineStyle", "barWidth", "radius", "dimensions", "symbolSize"]) {
			if (s[key] === undefined) continue;
			if (
				((key === "smooth" || key === "lineStyle") && s.type !== "line") ||
				(key === "barWidth" && s.type !== "bar") ||
				(key === "radius" && s.type !== "pie") ||
				(key === "dimensions" && s.type !== "pie" && s.type !== "scatter") ||
				(key === "symbolSize" && s.type !== "scatter")
			)
				throw new Error(`${path}.${key} is not supported`);
		}
		if (s.smooth !== undefined && typeof s.smooth !== "boolean")
			throw new Error(`${path}.smooth must be boolean`);
		if (s.lineStyle !== undefined) style(s.lineStyle, `${path}.lineStyle`, true);
		if (s.barWidth !== undefined) size(s.barWidth, `${path}.barWidth`);
		if (s.symbolSize !== undefined) {
			finite(s.symbolSize, `${path}.symbolSize`);
			if ((s.symbolSize as number) < 0) throw new Error(`${path}.symbolSize is invalid`);
		}
		if (s.radius !== undefined) {
			const r = Array.isArray(s.radius) ? s.radius : [s.radius];
			if (Array.isArray(s.radius) && r.length !== 2) throw new Error(`${path}.radius is invalid`);
			r.forEach((v) => {
				size(v, `${path}.radius`);
			});
		}
		if (s.dimensions !== undefined) {
			if (!Array.isArray(s.dimensions) || s.dimensions.length !== 2)
				throw new Error(`${path}.dimensions must contain two names`);
			s.dimensions.forEach((v, j) => {
				text(v, `${path}.dimensions[${j}]`);
			});
		}
		if (s.type === "pie") {
			if (option.series.length !== 1 || x || y) throw new Error("pie requires one series and no axes");
			let total = 0;
			for (const [j, v] of s.data.entries()) {
				const p = `${path}.data[${j}]`;
				const item = object(v, p, CHART_FIELDS.pieItem);
				const n = text(item.name, `${p}.name`);
				if (!n.trim() || categories.has(n)) throw new Error(`${p}.name must be nonempty and unique`);
				categories.add(n);
				finite(item.value, `${p}.value`);
				if ((item.value as number) < 0) throw new Error(`${p}.value must be nonnegative`);
				total += item.value as number;
				if (item.itemStyle !== undefined) style(item.itemStyle, `${p}.itemStyle`);
			}
			assertRenderablePieTotal(total);
		} else if (s.type === "scatter") {
			if (x?.type !== "value" || y?.type !== "value") throw new Error("scatter requires two value axes");
			for (const [j, v] of s.data.entries()) {
				if (!Array.isArray(v) || v.length !== 2) throw new Error(`${path}.data[${j}] must be a pair`);
				v.forEach((n, k) => {
					finite(n, `${path}.data[${j}][${k}]`);
				});
			}
		} else {
			if (
				!x ||
				!y ||
				!((x.type === "category" && y.type === "value") || (x.type === "value" && y.type === "category"))
			)
				throw new Error("line and bar require one category and one value axis");
			const category = x.type === "category" ? x : y;
			if (s.data.length !== (category.data as unknown[]).length)
				throw new Error(`${path}.data length must match category axis data`);
			s.data.forEach((v, j) => {
				if (v !== null) finite(v, `${path}.data[${j}]`);
			});
		}
	}
	if (option.legend !== undefined) {
		const legend = object(option.legend, "option.legend", CHART_FIELDS.legend);
		if (legend.selected !== undefined) {
			const selected = object(legend.selected, "option.legend.selected", [
				...(type === "pie" ? categories : names),
			]);
			for (const v of Object.values(selected))
				if (typeof v !== "boolean") throw new Error("legend.selected values must be boolean");
			if (type === "pie") {
				const { data } = option.series[0] as { data: { name: string; value: number }[] };
				assertRenderablePieTotal(
					data.reduce((sum, item) => (selected[item.name] === false ? sum : sum + item.value), 0),
				);
			}
		}
	}
	return {
		version: 1,
		option: JSON.parse(JSON.stringify(option)) as ChartOption,
		palette: palette as ChartPalette,
	};
}
export function readChartResult(input: unknown): ChartResult | null {
	try {
		const result = object(input, "chart", CHART_FIELDS.result);
		if (result.version !== 1 || result.palette === undefined) return null;
		return validateChartRequest({ option: result.option, palette: result.palette });
	} catch {
		return null;
	}
}
export function readChartDetails(details: unknown): ChartResult | null {
	if (!details || typeof details !== "object" || Array.isArray(details)) return null;
	return readChartResult((details as Record<string, unknown>).chart);
}
export function chartHasData(result: ChartResult): boolean {
	return result.option.series.some((s) =>
		s.type === "pie"
			? s.data.some((v) => v.value > 0)
			: s.type === "scatter"
				? s.data.length > 0
				: s.data.some((v) => v !== null),
	);
}
