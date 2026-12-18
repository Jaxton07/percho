import { parseSessionEntries } from "@earendil-works/pi-coding-agent";
import { todosFromBranch, UI_RESULT_CUSTOM_TYPE } from "@percho/shared";
import { expect, it } from "vitest";
import { readSessionMessagesFromContent } from "../src/session/messages";

it("ignores results referring to an assistant that only appears later in imported history", () => {
	const timestamp = new Date(1).toISOString();
	const data = {
		version: 1,
		sourceEntryId: "future",
		rootToolCallId: "root",
		toolCallId: "root/0",
		order: 0,
		timestamp: 3,
	};
	const entries = [
		{ type: "session", version: 3, id: "session", cwd: "/fixture", timestamp },
		{
			type: "message",
			id: "user",
			parentId: null,
			timestamp,
			message: { role: "user", content: "start", timestamp: 1 },
		},
		{
			type: "custom",
			id: "early-image",
			parentId: "user",
			timestamp,
			customType: UI_RESULT_CUSTOM_TYPE,
			data: {
				...data,
				payload: {
					kind: "image",
					images: [{ data: "AQID", mimeType: "image/png" }],
					paths: ["premature.png"],
				},
			},
		},
		{
			type: "custom",
			id: "early-todo",
			parentId: "early-image",
			timestamp,
			customType: UI_RESULT_CUSTOM_TYPE,
			data: {
				...data,
				toolCallId: "root/1",
				payload: { kind: "todo", todos: [{ content: "premature", status: "pending" }] },
			},
		},
		{
			type: "message",
			id: "future",
			parentId: "early-todo",
			timestamp,
			message: {
				role: "assistant",
				timestamp: 4,
				content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
			},
		},
	];
	const file = entries.map((e) => JSON.stringify(e)).join("\n");
	expect(readSessionMessagesFromContent(file).filter((m) => m.role === "image")).toEqual([]);
	expect(todosFromBranch(parseSessionEntries(file))).toEqual([]);
});
