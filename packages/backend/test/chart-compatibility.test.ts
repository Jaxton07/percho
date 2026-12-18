import { type AgentSessionEvent, emptyTranscript, reduceEvent, validateChartRequest } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { slimBulkyEvent } from "../src/session/event-slim";
import { toBranchSessionMessages, toSessionMessages } from "../src/session/messages";

const chart = validateChartRequest({
	option: {
		xAxis: { type: "category", data: ["a"] },
		yAxis: { type: "value" },
		series: [{ type: "line", name: "series", data: [0] }],
	},
});
const event = (type: string, fields: Record<string, unknown> = {}) =>
	({ type, ...fields }) as AgentSessionEvent;
function started() {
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
	return reduceEvent(
		state,
		event("message_update", {
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "c", name: "show_chart", arguments: {} },
			},
		}),
	);
}
describe("chart compatibility", () => {
	it("瘦身截断正文但保留各终态的完整结果", () => {
		const result = {
			role: "toolResult",
			toolCallId: "c",
			toolName: "show_chart",
			isError: false,
			content: [{ type: "text", text: "x".repeat(20000) }],
			details: { chart },
		};
		for (const input of [
			event("tool_execution_end", { result }),
			event("message_start", { message: result }),
			event("message_end", { message: result }),
			event("turn_end", { message: { role: "assistant" }, toolResults: [result] }),
		]) {
			const slim = slimBulkyEvent(input) as unknown as {
				result?: typeof result;
				toolResults?: (typeof result)[];
				message?: typeof result;
			};
			const actual = slim.result ?? slim.toolResults?.[0] ?? slim.message;
			expect(actual?.details.chart).toEqual(chart);
			expect(actual?.content[0]?.text).toContain("truncated");
		}
	});
	it("终态结果可补齐丢失的工具结束事件，失败不能伪装成功", () => {
		for (const isError of [false, true]) {
			const result = {
				role: "toolResult",
				toolCallId: "c",
				toolName: "show_chart",
				isError,
				details: { chart },
				content: [],
			};
			const state = reduceEvent(
				started(),
				event("turn_end", { message: { role: "assistant" }, toolResults: [result] }),
			);
			const assistant = state.messages.find((m) => m.kind === "assistant" && m.tools.length);
			expect(assistant?.kind === "assistant" && assistant.tools[0]?.chart).toEqual(
				isError ? undefined : chart,
			);
		}
	});
	it("后续失败或无效终态不能保留同次调用的旧成功图表", () => {
		for (const type of ["message_start", "tool_execution_end"]) {
			for (const isError of [false, true]) {
				const current = reduceEvent(
					started(),
					event("tool_execution_end", {
						toolCallId: "c",
						toolName: "show_chart",
						isError: false,
						result: { content: [], details: { chart } },
					}),
				);
				const bad = {
					role: "toolResult",
					toolCallId: "c",
					toolName: "show_chart",
					isError,
					content: [],
					details: { chart: { ...chart, version: 9 } },
				};
				const next = reduceEvent(
					current,
					type === "message_start"
						? event(type, { message: bad })
						: event(type, { toolCallId: "c", toolName: "show_chart", isError, result: bad }),
				);
				expect(next.streaming?.tools[0]?.chart).toBeUndefined();
			}
		}
	});
	it("完整分支后续无效或失败结果清除旧图，合法结果可恢复", () => {
		const invalid = [
			{ details: { chart: { ...chart, version: 9 } }, isError: false },
			{ details: {}, isError: false },
			{
				details: { chart: { ...chart, option: { ...chart.option, tooltip: { formatter: "unsafe" } } } },
				isError: false,
			},
			{ details: { chart }, isError: true },
		];
		for (const bad of invalid) {
			const good = { role: "toolResult", toolCallId: "c", isError: false, details: { chart }, content: [] };
			const raw = [
				{ role: "assistant", content: [{ type: "toolCall", id: "c", name: "show_chart", arguments: {} }] },
				good,
				{ role: "toolResult", toolCallId: "c", content: [], ...bad },
			];
			const branch = (messages: typeof raw) =>
				messages.map((message, index) => ({
					type: "message",
					id: `${index}`,
					parentId: index ? `${index - 1}` : null,
					timestamp: new Date(0).toISOString(),
					message,
				})) as unknown as Parameters<typeof toBranchSessionMessages>[0];
			const tools = (messages: typeof raw) =>
				toBranchSessionMessages(branch(messages)).flatMap((m) => (m.role === "assistant" ? m.tools : []));
			expect(tools(raw)[0]?.chart).toBeUndefined();
			expect(tools([...raw, good])[0]?.chart).toEqual(chart);
		}
	});
	it("相同成功终态复用图表和工具引用，变化或失败不复用", () => {
		const result = {
			role: "toolResult",
			toolCallId: "c",
			toolName: "show_chart",
			isError: false,
			content: [],
			details: { chart },
		};
		const end = event("tool_execution_end", {
			toolCallId: "c",
			toolName: "show_chart",
			isError: false,
			result,
		});
		for (const hasEnd of [true, false]) {
			let state = hasEnd ? reduceEvent(started(), end) : started();
			const endedTool = state.streaming?.tools[0];
			state = reduceEvent(state, event("message_start", { message: result }));
			if (hasEnd) expect(state.streaming?.tools[0]).toBe(endedTool);
			const tool = state.streaming?.tools[0];
			if (!hasEnd) {
				const lateEnd = reduceEvent(state, end);
				expect(lateEnd.streaming?.tools[0]?.chart).toBe(tool?.chart);
			}
			const repeated = reduceEvent(state, event("message_start", { message: structuredClone(result) }));
			expect(repeated.streaming?.tools[0]).toBe(tool);
			const final = reduceEvent(
				repeated,
				event("turn_end", { message: { role: "assistant" }, toolResults: [structuredClone(result)] }),
			);
			const assistant = final.messages.find((m) => m.kind === "assistant" && m.tools.length);
			expect(assistant?.kind === "assistant" && assistant.tools[0]).toBe(tool);
			const changedChart = validateChartRequest({
				option: { ...chart.option, series: [{ type: "line", name: "series", data: [1] }] },
			});
			const changed = reduceEvent(
				state,
				event("message_start", { message: { ...result, details: { chart: changedChart } } }),
			);
			expect(changed.streaming?.tools[0]?.chart).not.toBe(tool?.chart);
			expect(changed.streaming?.tools[0]?.chart).toEqual(changedChart);
			const failed = reduceEvent(state, event("message_start", { message: { ...result, isError: true } }));
			expect(failed.streaming?.tools[0]?.chart).toBeUndefined();
			expect(failed.streaming?.tools[0]).not.toBe(tool);
		}
	});
	it("未知与损坏历史仅降级图表，邻接正文保留", () => {
		for (const bad of [
			{ ...chart, version: 2 },
			{ version: 1 },
			{ ...chart, option: "bad" },
			{ ...chart, option: { ...chart.option, xAxis: { type: "category", data: ["x".repeat(140000)] } } },
		]) {
			const messages = toSessionMessages([
				{
					role: "assistant",
					content: [
						{ type: "text", text: "before" },
						{ type: "toolCall", id: "c", name: "show_chart", arguments: {} },
					],
				},
				{ role: "toolResult", toolCallId: "c", isError: false, content: [], details: { chart: bad } },
				{ role: "assistant", content: [{ type: "text", text: "after" }] },
			]);
			const text = messages.flatMap((m) => (m.role === "assistant" ? [m.text] : [])).join(" ");
			expect(text).toContain("before");
			expect(text).toContain("after");
			expect(messages.flatMap((m) => (m.role === "assistant" ? m.tools : [])).every((t) => !t.chart)).toBe(
				true,
			);
		}
	});
});
