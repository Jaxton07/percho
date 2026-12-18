import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { expect, it } from "vitest";

const event = (type: string, fields: object = {}) => ({ type, ...fields }) as SessionEvent;
const todo = (id: string, content: string, isError = false) =>
	event("tool_execution_end", {
		toolCallId: id,
		toolName: "todo",
		isError,
		result: { details: { todos: [{ content, status: "pending" }] } },
	});

it("ignores repeated terminal events without confusing distinct ids or turns", () => {
	let state = reduceEvent(emptyTranscript(), event("agent_start"));
	state = reduceEvent(state, todo("a", "A"));
	state = reduceEvent(state, todo("b", "B"));
	state = reduceEvent(state, todo("a", "A"));
	expect(state.todos[0]?.content).toBe("B");
	state = reduceEvent(state, todo("c", "A"));
	expect(state.todos[0]?.content).toBe("A");
	state = reduceEvent(state, todo("error", "ignored", true));
	state = reduceEvent(state, todo("error", "ignored"));
	expect(state.todos[0]?.content).toBe("A");
	state = reduceEvent(state, event("turn_start"));
	state = reduceEvent(state, todo("b", "new turn"));
	expect(state.todos[0]?.content).toBe("new turn");
});

it("does not recreate or append finished subagent runs, but accepts another id", () => {
	let state = reduceEvent(emptyTranscript(), event("agent_start"));
	const start = (id: string) =>
		event("tool_execution_start", { toolCallId: id, toolName: "subagent", args: { task: "work" } });
	const end = (id: string) =>
		event("tool_execution_end", {
			toolCallId: id,
			toolName: "subagent",
			isError: false,
			result: { details: { results: [{ agent: "worker", task: "work", exitCode: 0 }] } },
		});
	state = reduceEvent(state, start("a"));
	state = reduceEvent(state, end("a"));
	state = reduceEvent(state, end("a"));
	state = reduceEvent(state, start("a"));
	expect(state.streaming?.subagentRuns).toHaveLength(1);
	state = reduceEvent(state, start("b"));
	state = reduceEvent(state, end("b"));
	expect(state.streaming?.subagentRuns).toHaveLength(2);
});

it("keeps terminal chart and image events idempotent while authoritative results clear charts", () => {
	let state = reduceEvent(emptyTranscript(), event("agent_start"));
	const send = (type: string, fields: object) => {
		state = reduceEvent(state, event(type, fields));
	};
	const call = { id: "chart", name: "show_chart", arguments: {} };
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } },
	});
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call },
	});
	const chart = {
		version: 1,
		palette: "sky",
		option: {
			xAxis: { type: "category", data: ["A"] },
			yAxis: { type: "value" },
			series: [{ type: "line", name: "S", data: [1] }],
		},
	};
	const end = { toolCallId: "chart", toolName: "show_chart", isError: false, result: { details: { chart } } };
	send("tool_execution_end", end);
	send("tool_execution_end", end);
	send("tool_execution_start", { toolCallId: "chart", toolName: "show_chart", args: {} });
	expect(state.streaming?.tools[0]).toMatchObject({ state: "done", chart });
	const image = (id: string) => ({
		toolCallId: id,
		toolName: "show_image",
		isError: false,
		result: { details: { paths: ["a.png"], images: [{ mimeType: "image/png", data: "YWJj" }] } },
	});
	send("tool_execution_end", image("i1"));
	send("tool_execution_end", image("i1"));
	send("tool_execution_end", image("i2"));
	expect(state.streaming?.pendingImages).toHaveLength(2);
	send("message_start", {
		message: { role: "toolResult", toolCallId: "chart", isError: false, details: {} },
	});
	expect(state.streaming?.tools[0]?.chart).toBeUndefined();
});
