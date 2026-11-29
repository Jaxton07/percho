import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import {
	callReply,
	isParentReport,
	lastUserIndex,
	latch,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

test("a child finishing during manual compaction reaches its idle parent without a second event", async () => {
	const childStarted = latch(),
		releaseChild = latch(),
		summaryStarted = latch(),
		releaseSummary = latch();
	let received = 0;
	const app = await workflow(async (context) => {
		if (
			context.messages.some(
				(message) =>
					message.role === "system" &&
					JSON.stringify(message.content).includes("context summarization assistant"),
			)
		) {
			summaryStarted.resolve();
			await releaseSummary.promise;
			return textReply("The parent delegated one task and is waiting for its independent report.");
		}
		if (
			context.messages.some(
				(message) =>
					message.role === "user" &&
					!isParentReport(message) &&
					JSON.stringify(message.content).includes("CHILD_MAINTENANCE"),
			)
		) {
			if (!context.messages.some((message) => message.role === "toolResult"))
				return callReply("read", { path: "maintenance.txt" });
			childStarted.resolve();
			await releaseChild.promise;
			return textReply("REPORT_AFTER_MAINTENANCE");
		}
		if (context.messages.some(isParentReport)) {
			received++;
			return textReply("Parent handled the saved result after maintenance.");
		}
		return context.messages.slice(lastUserIndex(context) + 1).some((message) => message.role === "toolResult")
			? textReply("Independent parent history to compact. ".repeat(300))
			: callReply("subagent", { title: "Maintenance return", task: "CHILD_MAINTENANCE" });
	});
	try {
		await writeFile(
			join(app.agentDir, "settings.json"),
			JSON.stringify({
				cacheWarming: "off",
				retry: { enabled: false },
				channelWatchEnabled: false,
				compaction: { enabled: false, keepRecentTokens: 128, reserveTokens: 1024 },
			}),
		);
		await writeFile(join(app.cwd, "maintenance.txt"), "Actual child context");
		const parent = await app.create();
		await app.run(parent.sessionId, "Delegate independent work before compaction");
		await childStarted.promise;
		const compacting = app.backend.compact(parent.sessionId);
		await summaryStarted.promise;
		releaseChild.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		expect(received).toBe(0);
		releaseSummary.resolve();
		await compacting;
		await expect.poll(() => received).toBe(1);
	} finally {
		releaseChild.resolve();
		releaseSummary.resolve();
		await app.close();
	}
});
