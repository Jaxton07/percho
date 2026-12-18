import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test, vi } from "vitest";
import { callReply, lastUser, lastUserIndex, latch, textReply, workflow } from "./helpers/subagent-workflow";

test.each([
	{ label: "default thirty minutes", args: {}, beforeTimeoutMs: 1_799_000 },
	{ label: "fractional minutes", args: { timeoutMinutes: 2.5 }, beforeTimeoutMs: 149_000 },
	{ label: "maximum thirty minutes", args: { timeoutMinutes: 30 }, beforeTimeoutMs: 1_799_000 },
])("$label: waiting times out without cancelling pending children", async ({ args, beforeTimeoutMs }) => {
	const release = latch(),
		childrenStarted = latch(),
		waitStarted = latch();
	let childRequests = 0;
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("CHILD_MINUTE_WAIT")) {
			if (++childRequests === 2) childrenStarted.resolve();
			await release.promise;
			return textReply("Child completed after the wait timeout");
		}
		const result = context.messages.slice(lastUserIndex(context) + 1).find((m) => m.role === "toolResult") as
			| ToolResultMessage
			| undefined;
		if (result) {
			if (result.toolName === "subagent_wait") receipt = result;
			return textReply("Parent can choose how to handle pending children");
		}
		return lastUser(context).includes("WAIT_MINUTES")
			? callReply("subagent_wait", { ids: ["A1", "A2"], mode: "all", ...args })
			: callReply("subagent", {
					tasks: [
						{ title: "First minute wait", task: "CHILD_MINUTE_WAIT first" },
						{ title: "Second minute wait", task: "CHILD_MINUTE_WAIT second" },
					],
				});
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create two held children");
		await childrenStarted.promise;
		app.backend.onEvent((id, event) => {
			if (
				id === parent.sessionId &&
				event.type === "tool_execution_start" &&
				event.toolName === "subagent_wait"
			)
				waitStarted.resolve();
		});
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		await app.backend.prompt(parent.sessionId, "WAIT_MINUTES");
		await waitStarted.promise;
		await vi.advanceTimersByTimeAsync(0);
		await vi.advanceTimersByTimeAsync(60_000);
		expect(receipt).toBeUndefined();
		await vi.advanceTimersByTimeAsync(beforeTimeoutMs - 60_000);
		expect(receipt).toBeUndefined();
		await vi.advanceTimersByTimeAsync(1000);
		await vi.waitFor(() =>
			expect(receipt?.details).toMatchObject({
				completed: [],
				pending: [
					{ shortId: "A1", status: "running" },
					{ shortId: "A2", status: "running" },
				],
				timedOut: true,
			}),
		);
		expect(childRequests).toBe(2);
	} finally {
		vi.useRealTimers();
		release.resolve();
		await app.close();
	}
});

test.each([-0.1, 31])("the SDK rejects a wait outside zero to thirty minutes: %s", async (timeoutMinutes) => {
	let receipt: ToolResultMessage | undefined;
	const app = await workflow(async (context) => {
		const result = context.messages.find((message) => message.role === "toolResult") as
			| ToolResultMessage
			| undefined;
		if (result) {
			receipt = result;
			return textReply("Parent handles invalid wait arguments");
		}
		return callReply("subagent_wait", { ids: ["A1"], timeoutMinutes });
	});
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Reject invalid wait duration before looking up children");
		expect(receipt?.isError).toBe(true);
		expect(JSON.stringify(receipt?.content)).toContain("timeoutMinutes");
		expect(JSON.stringify(receipt?.content)).not.toContain("Unknown subagent");
	} finally {
		await app.close();
	}
});
