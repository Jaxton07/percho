import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { UI_RESULT_CUSTOM_TYPE } from "@percho/shared";
import { expect, it } from "vitest";
import { toBranchSessionMessages } from "../src/session/messages";

it("restores charts by dispatch order, not reversed completion order", () => {
	const manager = SessionManager.inMemory();
	const source = manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
		timestamp: 1,
	} as AssistantMessage);
	for (const order of [1, 0])
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: `root/${order}`,
			order,
			timestamp: 3 - order,
			payload: {
				kind: "chart",
				chart: {
					version: 1,
					option: { series: [{ type: "pie", name: "s", data: [{ name: "a", value: order }] }] },
					palette: "sky",
				},
			},
		});
	const charts = toBranchSessionMessages(manager.getBranch()).flatMap((m) =>
		m.role === "assistant" ? m.tools.filter((t) => t.chart).map((t) => t.id) : [],
	);
	expect(charts).toEqual(["root/0", "root/1"]);
});
