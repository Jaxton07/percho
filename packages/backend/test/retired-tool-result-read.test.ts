import { getCurrentTools, type ToolResultMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test } from "vitest";
import { sanitizeSessionMessage } from "../src/lan/sanitize";
import { callReply, lastUserIndex, textReply, workflow } from "./helpers/subagent-workflow";

test("saved-result reader is absent from the model catalog and cannot be executed", async () => {
	let listed = false;
	let receipt: ToolResultMessage | undefined;
	const app = await workflow((context) => {
		listed ||= getCurrentTools(context.messages).some((tool) => tool.name === "tool_result_read");
		const result = context.messages.slice(lastUserIndex(context) + 1).find((m) => m.role === "toolResult");
		if (result) {
			receipt = result;
			return textReply("Retired tool is unavailable");
		}
		return callReply("tool_result_read", {});
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Attempt the retired saved-result reader");
		expect(listed).toBe(false);
		expect(receipt).toMatchObject({ isError: true });
		expect(app.requests).toHaveLength(2);
	} finally {
		await app.close();
	}
});

test.each(["tool_result_read", "codemode"])(
	"saved %s reader history stays local after reopening",
	async (name) => {
		const app = await workflow(() => textReply("Seed conversation"));
		try {
			const parent = await app.create();
			await app.run(parent.sessionId, "Seed a saved session for legacy history");
			await app.backend.closeSession(parent.sessionId);
			const manager = SessionManager.open(parent.sessionFile as string);
			manager.appendMessage(callReply(name, { entryId: "PRIVATE_LEGACY_SOURCE" }, "legacy-call"));
			manager.appendMessage({
				role: "toolResult",
				toolName: name,
				toolCallId: "legacy-call",
				isError: false,
				timestamp: Date.now(),
				content: [{ type: "text", text: "PRIVATE_LEGACY_OUTPUT" }],
				details: name === "codemode" ? { calls: [{ name: "tool_result_read" }] } : {},
			});
			await app.backend.openSession(parent.sessionFile as string);
			const history = await app.backend.getSessionMessages(parent.sessionId);
			expect(JSON.stringify(history)).toContain("PRIVATE_LEGACY_OUTPUT");
			const remote = JSON.stringify(history.map(sanitizeSessionMessage));
			expect(remote).not.toContain("PRIVATE_LEGACY_OUTPUT");
			expect(remote).not.toContain("PRIVATE_LEGACY_SOURCE");
		} finally {
			await app.close();
		}
	},
);
