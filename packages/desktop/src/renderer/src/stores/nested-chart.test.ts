import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { expect, it } from "vitest";

const chart = {
	version: 1,
	palette: "sky",
	option: {
		xAxis: { type: "category", data: ["A"] },
		yAxis: { type: "value" },
		series: [{ type: "line", name: "Series", data: [1] }],
	},
};
const event = (type: string, fields: object = {}) => ({ type, ...fields }) as SessionEvent;

it("projects nested chart calls in their original assistant turn without changing the root", () => {
	let state = reduceEvent(emptyTranscript(), event("agent_start"));
	const send = (type: string, fields: object = {}) => {
		state = reduceEvent(state, event(type, fields));
	};
	const root = { id: "root", name: "codemode", arguments: { code: "draw" } };
	send("message_update", {
		assistantMessageEvent: {
			type: "toolcall_start",
			contentIndex: 2,
			partial: { content: [null, null, root] },
		},
	});
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: root },
	});
	send("tool_execution_start", { toolCallId: "root", toolName: "codemode", args: root.arguments });
	for (const id of ["root/1", "root/2", "root/3"])
		send("tool_execution_start", { toolCallId: id, toolName: "show_chart", args: {} });
	send("tool_execution_start", { toolCallId: "other/1", toolName: "show_chart", args: {} });
	send("tool_execution_update", { toolCallId: "root", partialResult: { output: "root output" } });
	send("tool_execution_update", {
		toolCallId: "root/1",
		toolName: "show_chart",
		partialResult: { output: "partial", details: { chart } },
	});
	expect(state.streaming?.tools.map((t) => t.id)).toEqual(["root", "root/1", "root/2", "root/3"]);
	expect(state.streaming?.tools[1]).toMatchObject({ state: "running", output: "partial", blockIndex: 2 });
	expect(state.streaming?.tools[1]?.chart).toBeUndefined();
	expect(state.streaming?.tools[0]).toMatchObject({
		name: "codemode",
		output: "root output",
		args: '{"code":"draw"}',
	});
	const end = (id: string, isError = false) =>
		send("tool_execution_end", {
			toolCallId: id,
			toolName: "show_chart",
			result: { details: { chart } },
			isError,
		});
	end("root/2");
	end("root/1");
	end("root/1");
	end("root/3", true);
	send("tool_execution_end", { toolCallId: "root", toolName: "codemode", result: {}, isError: true });
	expect(state.streaming?.tools.map((t) => [t.id, t.state, !!t.chart])).toEqual([
		["root", "error", false],
		["root/1", "done", true],
		["root/2", "done", true],
		["root/3", "error", false],
	]);
	send("turn_end", { message: { role: "assistant", content: [], timestamp: 1 }, toolResults: [] });
	const assistant = state.messages.find((m) => m.kind === "assistant");
	expect(assistant?.kind === "assistant" && assistant.tools.map((t) => t.id)).toEqual([
		"root",
		"root/1",
		"root/2",
		"root/3",
	]);
	if (assistant?.kind === "assistant") expect(assistant.tools.filter((t) => t.chart)).toHaveLength(2);
});

it("keeps direct chart results and deduplicates repeated image ends", () => {
	let state = reduceEvent(emptyTranscript(), event("agent_start"));
	const send = (type: string, fields: object = {}) => {
		state = reduceEvent(state, event(type, fields));
	};
	const call = { id: "direct", name: "show_chart", arguments: {} };
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 0, partial: { content: [call] } },
	});
	send("message_update", {
		assistantMessageEvent: { type: "toolcall_end", contentIndex: 0, toolCall: call },
	});
	send("tool_execution_start", { toolCallId: "direct", toolName: "show_chart", args: {} });
	send("tool_execution_end", {
		toolCallId: "direct",
		toolName: "show_chart",
		isError: false,
		result: { details: { chart } },
	});
	const imageEnd = {
		toolCallId: "direct/image",
		toolName: "show_image",
		isError: false,
		result: { details: { paths: ["a.png"], images: [{ mimeType: "image/png", data: "YWJj" }] } },
	};
	send("tool_execution_end", imageEnd);
	send("tool_execution_end", imageEnd);
	expect(state.streaming?.pendingImages).toHaveLength(1);
	send("turn_end", { message: { role: "assistant", content: [], timestamp: 1 }, toolResults: [] });
	const assistant = state.messages.find((m) => m.kind === "assistant");
	if (assistant?.kind !== "assistant") throw new Error("missing assistant");
	expect(assistant.tools[0]?.chart).toEqual(chart);
	expect(state.messages.filter((m) => m.kind === "image")).toHaveLength(1);
});
