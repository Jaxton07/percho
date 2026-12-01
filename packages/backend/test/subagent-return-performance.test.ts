import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { UI_RESULT_CUSTOM_TYPE, type UiResult } from "@percho/shared";
import { expect, test, vi } from "vitest";
import {
	callReply,
	isParentReport,
	lastUserIndex,
	latch,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

test("returning a current delegated report does not reinterpret old UI snapshots", async () => {
	const release = latch(),
		started = latch(),
		returned = latch();
	const app = await workflow(async (context) => {
		if (context.messages.some(isParentReport)) {
			returned.resolve();
			return textReply("Current report received");
		}
		if (
			context.messages.some(
				(message) =>
					message.role === "user" && JSON.stringify(message.content).includes("CHILD_FAST_CURRENT"),
			)
		) {
			started.resolve();
			await release.promise;
			return textReply("Actual current child report");
		}
		return context.messages.slice(lastUserIndex(context) + 1).some((message) => message.role === "toolResult")
			? textReply("Parent idle")
			: callReply("subagent", { title: "Current task", task: "CHILD_FAST_CURRENT" });
	});
	try {
		const parent = await app.create();
		await app.backend.closeSession(parent.sessionId);
		const file = parent.sessionFile as string;
		const manager = SessionManager.open(file);
		manager.appendMessage({ role: "user", content: "Historical task", timestamp: 1 });
		const source = manager.appendMessage({
			role: "assistant",
			content: [{ type: "toolCall", id: "old-root", name: "subagent", arguments: {} }],
			timestamp: 2,
		} as AssistantMessage);
		const oldId = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "old-root",
			toolCallId: "old-root",
			order: 0,
			timestamp: 3,
			payload: {
				kind: "subagent",
				runs: [
					{
						agent: "worker",
						shortId: "A1",
						parentSessionId: manager.getSessionId(),
						round: 1,
						status: "done",
						report: "Old report",
					},
				],
			},
		} satisfies UiResult);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "old-root",
			toolName: "subagent",
			content: [{ type: "text", text: "Old completed task" }],
			isError: false,
			timestamp: 4,
		});
		let reads = 0;
		const observed = new WeakSet<object>();
		const getBranch = SessionManager.prototype.getBranch;
		vi.spyOn(SessionManager.prototype, "getBranch").mockImplementation(function (
			this: SessionManager,
			...args
		) {
			const branch = getBranch.apply(this, args);
			const old = branch.find((entry) => entry.id === oldId);
			if (old?.type === "custom" && !observed.has(old)) {
				observed.add(old);
				const data = old.data;
				Object.defineProperty(old, "data", {
					enumerable: true,
					configurable: true,
					get: () => {
						reads++;
						return data;
					},
				});
			}
			return branch;
		});
		const reopened = await app.backend.openSession(file);
		await app.run(reopened.sessionId, "CURRENT_PARENT: start another task");
		await started.promise;
		reads = 0;
		release.resolve();
		await returned.promise;
		expect(reads).toBe(0);
	} finally {
		release.resolve();
		await app.close();
	}
});
