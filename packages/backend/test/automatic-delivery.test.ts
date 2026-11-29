import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { automaticDeliveryWorkflow } from "./helpers/automatic-delivery-workflow";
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

test("both sources survive temporary SDK maintenance and resume without another notification", async () => {
	const app = await automaticDeliveryWorkflow();
	try {
		const compacting = app.backend.compact(app.parent.sessionId);
		await app.parentStarted.promise;
		await app.post(1);
		app.releaseChild.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await app.post(2);
		app.releaseParent.resolve();
		await compacting;
		await expect
			.poll(() =>
				app.parentRequests.some((request) => JSON.stringify(request.messages).includes("CHANNEL_SHARED_2")),
			)
			.toBe(true);
		await expect
			.poll(() => app.parentRequests.some((request) => request.messages.some(isParentReport)))
			.toBe(true);
		await app.settled();
		expect(app.peak()).toBe(1);
		expect(await readFile(join(app.cwd, "parent-effect.txt"), "utf8")).toBe("once\n");
	} finally {
		await app.close();
	}
});

test.each(["together", "channel-first", "report-first"])(
	"both sources and later channel updates reach one parent (%s)",
	async (order) => {
		const app = await automaticDeliveryWorkflow();
		try {
			if (order !== "report-first") await app.post(1);
			if (order !== "channel-first") app.releaseChild.resolve();
			await app.parentStarted.promise;
			if (order === "report-first") await app.post(1);
			app.releaseChild.resolve();
			await expect
				.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).transcript.subagents?.[0]?.status)
				.toBe("done");
			await app.post(2);
			const before = app.parentRequests.length;
			app.releaseParent.resolve();
			await expect
				.poll(() =>
					app.parentRequests
						.slice(before - 1)
						.some((request) => JSON.stringify(request.messages).includes("CHANNEL_SHARED_2")),
				)
				.toBe(true);
			await app.settled();
			expect(JSON.stringify(app.parentRequests)).toContain("CHANNEL_SHARED_1");
			expect(JSON.stringify(app.parentRequests)).toContain("CHILD_SHARED_REPORT");
			expect(app.peak()).toBe(1);
			expect(await readFile(join(app.cwd, "parent-effect.txt"), "utf8")).toBe("once\n");
			const entries = (await readFile(app.parent.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				entries
					.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
					.flatMap((entry) => entry.data.refs),
			).toMatchObject([{ shortId: "A1", round: 1 }]);
			await expect.poll(() => app.backend.closeSession(app.parent.sessionId, "gc")).toEqual({ closed: true });
		} finally {
			await app.close();
		}
	},
);
