import { defineTool } from "@earendil-works/pi-coding-agent";
import { CHART_LIMITS, CHART_PALETTE_IDS, validateChartRequest } from "@percho/shared";
import { Type } from "typebox";

// Nested values stay untyped here: pi-schema converts declared numeric fields before execute.
// The shared validator owns the exact chart schema and must see original JSON value types.
const parameters = Type.Object({
	option: Type.Object(
		{},
		{
			additionalProperties: true,
			description:
				"Nonempty series of one type, unique names. line/bar: numeric or null data aligned with one category and one value axis. scatter: [x,y] pairs, two value axes. pie: one series of {name,value} with unique names, nonnegative numbers, no axes. Only documented fields are accepted.",
		},
	),
	palette: Type.Optional(Type.Union(CHART_PALETTE_IDS.map((id) => Type.Literal(id)))),
});
export function makeShowChartTool() {
	return defineTool({
		name: "show_chart",
		label: "Show chart",
		annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
		description: `Show an interactive chart inline when visualizing data helps the user; use this instead of dumping an ECharts code block. Success means the chart data is ready, not a client-rendering or file-save acknowledgment. Prepare a chart using pure JSON only; no scripts, HTML rendering, resource loading, mixed types or datasets. Examples: line {"option":{"xAxis":{"type":"category","data":["A"]},"yAxis":{"type":"value"},"series":[{"type":"line","name":"L","data":[1]}]}}; bar {"option":{"xAxis":{"type":"value"},"yAxis":{"type":"category","data":["A"]},"series":[{"type":"bar","name":"B","data":[0]}]}}; pie {"option":{"series":[{"type":"pie","name":"P","data":[{"name":"A","value":1}]}]}}; scatter {"option":{"xAxis":{"type":"value"},"yAxis":{"type":"value"},"series":[{"type":"scatter","name":"S","data":[[1,2]]}]}}. For styling, advanced options or uncertain fields see Percho docs: tools/show-chart.md. At most ${CHART_LIMITS.maxSeries} series, ${CHART_LIMITS.maxPoints} total data items including nulls, ${CHART_LIMITS.maxBytes} UTF-8 bytes of option JSON, depth ${CHART_LIMITS.maxDepth} and ${CHART_LIMITS.maxNodes} structure nodes. Palette: sky (default), berry, lagoon, sunny.`,
		promptSnippet: "show_chart({option, palette?})",
		parameters,
		execute: async (_id, params, signal) => {
			if (signal?.aborted) throw new Error("Chart preparation cancelled");
			const chart = validateChartRequest(params);
			return { content: [{ type: "text" as const, text: "Chart ready." }], details: { chart } };
		},
	});
}
