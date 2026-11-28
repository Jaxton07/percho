import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { expect, it } from "vitest";

it("keeps nested charts and images at their original tool positions even when completions reverse", () => {
	let state = reduceEvent(emptyTranscript(), { type: "agent_start" } as SessionEvent);
	const send = (event: unknown) => {
		state = reduceEvent(state, event as SessionEvent);
	};
	const roots = ["a", "b"].map((id) => ({ type: "toolCall", id, name: "codemode", arguments: {} }));
	for (const [contentIndex, root] of roots.entries()) {
		send({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_start", contentIndex, partial: { content: roots } },
		});
		send({
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_end", contentIndex, toolCall: root },
		});
	}
	send({ type: "tool_execution_start", toolCallId: "a/1", toolName: "show_chart", args: {} });
	expect(state.streaming?.tools.map((t) => t.id)).toEqual(["a", "a/1", "b"]);
	for (const id of ["b/1", "a/3", "a/2"])
		send({
			type: "tool_execution_end",
			toolName: "show_image",
			toolCallId: id,
			isError: false,
			result: { details: { images: [{ data: "AQID", mimeType: "image/png" }], paths: [id] } },
		});
	expect(state.streaming?.pendingImages.map((i) => i.paths[0])).toEqual(["a/2", "a/3", "b/1"]);
	send({ type: "turn_end", message: { role: "assistant", content: [], timestamp: 1 }, toolResults: [] });
	expect(state.messages.flatMap((m) => (m.kind === "image" ? m.paths : []))).toEqual(["a/2", "a/3", "b/1"]);
});
