import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { expect, it } from "vitest";

it("upgrades a partial tool slot from the authoritative assistant end without duplicating it", () => {
	let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as SessionEvent);
	const send = (event: unknown) => {
		state = reduceEvent(state, event as SessionEvent);
	};
	send({
		type: "message_update",
		assistantMessageEvent: {
			type: "toolcall_start",
			contentIndex: 0,
			partial: { content: [{ type: "toolCall", name: "codemode" }] },
		},
	});
	const key = state.streaming?.tools[0]?.key;
	const message = {
		role: "assistant",
		content: [
			{ type: "toolCall", id: "root", name: "codemode", arguments: { code: "run" } },
			{ type: "text", text: "answer" },
		],
	};
	send({ type: "message_end", message });
	expect(state.streaming?.tools).toHaveLength(1);
	expect(state.streaming?.tools[0]).toMatchObject({ key, id: "root", name: "codemode", blockIndex: 0 });
	expect(state.streaming).toMatchObject({ text: "answer", textBlockIndex: 1 });
	send({ type: "message_end", message });
	expect(state.streaming?.tools).toHaveLength(1);
});

it("does not reintroduce a removed direct subagent tool when its assistant end is replayed", () => {
	let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as SessionEvent);
	const send = (event: unknown) => {
		state = reduceEvent(state, event as SessionEvent);
	};
	const message = {
		role: "assistant",
		content: [{ type: "toolCall", id: "direct", name: "subagent", arguments: { task: "work" } }],
	};
	send({ type: "message_end", message });
	send({ type: "tool_execution_start", toolName: "subagent", toolCallId: "direct", args: { task: "work" } });
	send({
		type: "tool_execution_end",
		toolName: "subagent",
		toolCallId: "direct",
		isError: false,
		result: { details: { results: [{ agent: "worker", status: "done" }] } },
	});
	send({
		type: "tool_execution_update",
		toolName: "subagent",
		toolCallId: "direct",
		partialResult: { details: { results: [{ agent: "worker", status: "running" }] } },
	});
	send({ type: "message_end", message });
	expect(state.streaming?.subagentRuns[0]?.status).toBe("done");
	expect(state.streaming?.tools).toEqual([]);
	expect(state.streaming?.subagentRuns).toHaveLength(1);
});
