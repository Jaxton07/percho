import {
	buildChatRows,
	emptyTranscript,
	reduceEvent,
	type SessionEvent,
	type UIMessage,
} from "@percho/shared";
import { expect, it } from "vitest";

function scenario(before: boolean, mixed = false) {
	let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as SessionEvent);
	const send = (event: unknown) => {
		state = reduceEvent(state, event as SessionEvent);
	};
	const root = { type: "toolCall", id: "root", name: "codemode", arguments: {} };
	const text = { type: "text", text: "answer" };
	const direct = { type: "toolCall", id: "direct", name: "subagent", arguments: { task: "work" } };
	const tools = mixed ? [root, direct] : [root];
	const blocks = before ? [...tools, text] : [text, ...tools];
	for (const [contentIndex, block] of blocks.entries()) {
		if (block.type === "toolCall") {
			send({
				type: "message_update",
				assistantMessageEvent: { type: "toolcall_start", contentIndex, partial: { content: blocks } },
			});
			send({
				type: "message_update",
				assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall: block },
			});
		} else
			send({
				type: "message_update",
				assistantMessageEvent: { type: "text_delta", contentIndex, delta: "answer" },
			});
	}
	if (mixed)
		send({
			type: "tool_execution_start",
			toolCallId: "direct",
			toolName: "subagent",
			args: { task: "work" },
		});
	send({ type: "tool_execution_start", toolCallId: "root/0", toolName: "subagent", args: { task: "work" } });
	const rows = () =>
		buildChatRows(state, "session").flatMap((r) =>
			r.kind === "streamingSubagents" ? ["subagent"] : r.kind === "message" ? [r.message.kind] : [],
		);
	return { send, rows, state: () => state, blocks };
}

it.each([true, false])("keeps running and committed results on the same body side, before=%s", (before) => {
	const { send, rows, state, blocks } = scenario(before);
	expect(rows()).toEqual(before ? ["subagent", "assistant"] : ["assistant", "subagent"]);
	send({
		type: "tool_execution_end",
		toolCallId: "root/0",
		toolName: "subagent",
		isError: true,
		result: { details: { results: [{ agent: "worker", status: "failed" }] } },
	});
	send({
		type: "tool_execution_end",
		toolCallId: "root/1",
		toolName: "show_image",
		isError: false,
		result: { details: { images: [{ data: "AQID", mimeType: "image/png" }], paths: ["a"] } },
	});
	send({ type: "turn_end", message: { role: "assistant", content: blocks, timestamp: 1 }, toolResults: [] });
	expect(rows()).toEqual(before ? ["subagent", "image", "assistant"] : ["assistant", "subagent", "image"]);
	const body = state().messages.filter(
		(m): m is Extract<UIMessage, { kind: "assistant" }> => m.kind === "assistant",
	);
	expect(body.filter((m) => m.generation !== null)).toHaveLength(1);
});

it("retains dispatch order across reversed completion, later starts and changing result counts", () => {
	const { send, state } = scenario(true);
	const start = (id: string) =>
		send({ type: "tool_execution_start", toolCallId: id, toolName: "subagent", args: { task: "work" } });
	const end = (id: string, agents: string[]) =>
		send({
			type: "tool_execution_end",
			toolCallId: id,
			toolName: "subagent",
			isError: false,
			result: { details: { results: agents.map((agent) => ({ agent, status: "done" })) } },
		});
	start("root/1");
	end("root/1", ["B"]);
	start("root/2");
	end("root/0", ["A1", "A2"]);
	end("root/2", ["C"]);
	const groups = buildChatRows(state(), "session").filter((row) => row.kind === "streamingSubagents");
	expect(groups.map((group) => group.runs.map((run) => run.agent))).toEqual([["A1", "A2", "B", "C"]]);
});

it("orders direct and nested subagents by root position even when the later root starts first", () => {
	const { send, state } = scenario(true, true);
	send({
		type: "tool_execution_end",
		toolCallId: "direct",
		toolName: "subagent",
		isError: false,
		result: { details: { results: [{ agent: "direct", status: "done" }] } },
	});
	send({
		type: "tool_execution_end",
		toolCallId: "root/0",
		toolName: "subagent",
		isError: false,
		result: { details: { results: [{ agent: "nested", status: "done" }] } },
	});
	const groups = buildChatRows(state(), "session").filter((r) => r.kind === "streamingSubagents");
	expect(groups.map((g) => g.runs.map((r) => r.agent))).toEqual([["nested", "direct"]]);
});
