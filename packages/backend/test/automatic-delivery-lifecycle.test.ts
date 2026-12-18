import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { automaticDeliveryWorkflow } from "./helpers/automatic-delivery-workflow";
import {
	callReply,
	isParentReport,
	lastUser,
	lastUserIndex,
	latch,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

async function deliveries(file: string) {
	return (await readFile(file, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
		.flatMap((entry) => entry.data.refs);
}

test("an aborted report cannot pause a new task admitted at its settlement", async () => {
	const firstChild = latch(),
		secondChild = latch(),
		secondStarted = latch(),
		oldReport = latch(),
		reportStarted = latch();
	let received = 0;
	const app = await workflow(async (context) => {
		const input = lastUser(context);
		if (input.includes("CHILD_REENTERED")) {
			if (input.includes("SECOND_ROUND")) {
				secondStarted.resolve();
				await secondChild.promise;
				return textReply("New round survives the old report cleanup");
			}
			await firstChild.promise;
			return textReply("Old round to stop during automatic delivery");
		}
		if (context.messages.some(isParentReport) && !input.includes("RESUME_AFTER_STOP")) {
			reportStarted.resolve();
			await oldReport.promise;
			return textReply("Stopped report response");
		}
		const tools = context.messages.slice(lastUserIndex(context) + 1).some((m) => m.role === "toolResult");
		if (input.includes("RESUME_AFTER_STOP")) {
			if (context.messages.some(isParentReport)) {
				received++;
				return textReply("New task received its round report");
			}
			return tools
				? textReply("New task naturally idle awaiting its child")
				: callReply("subagent_send", { id: "A1", message: "CHILD_REENTERED SECOND_ROUND" });
		}
		return tools
			? textReply("Initial task naturally idle")
			: callReply("subagent", { title: "Resume at settlement", task: "CHILD_REENTERED" });
	});
	let off = () => {};
	let resumed: Promise<void> | undefined;
	try {
		const parent = await app.create();
		await app.run(parent.sessionId, "Create the first delegated round");
		firstChild.resolve();
		await reportStarted.promise;
		// The SDK admits this manual turn before the old sendCustomMessage promise returns.
		off = app.backend.onEvent((id, event) => {
			if (id !== parent.sessionId || event.type !== "agent_settled" || !event.aborted) return;
			off();
			resumed = app.backend.prompt(parent.sessionId, "RESUME_AFTER_STOP");
		});
		await app.backend.abort(parent.sessionId);
		await resumed;
		await secondStarted.promise;
		await expect
			.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.agentActive)
			.toBe(false);
		secondChild.resolve();
		await expect.poll(() => received).toBe(1);
		await expect
			.poll(() => deliveries(parent.sessionFile as string))
			.toMatchObject([{ shortId: "A1", round: 2 }]);
		expect(await readFile(parent.sessionFile as string, "utf8")).not.toContain(
			"percho-subagent-return-paused",
		);
	} finally {
		off();
		firstChild.resolve();
		secondChild.resolve();
		oldReport.resolve();
		try {
			await resumed;
		} finally {
			await app.close();
		}
	}
});

test("stopping both sources survives close and reopen; only admitted manual work resumes processing", async () => {
	const app = await automaticDeliveryWorkflow();
	try {
		await app.post(1);
		await app.parentStarted.promise;
		app.releaseChild.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await app.backend.abort(app.parent.sessionId);
		const count = app.parentRequests.length;
		app.releaseParent.resolve();
		await app.post(2);
		expect(app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause?.reason).toBe("stopped");
		expect(await deliveries(app.parent.sessionFile as string)).toEqual([]);
		await app.backend.closeSession(app.parent.sessionId);
		await app.backend.openSession(app.parent.sessionFile as string);
		await app.post(3);
		expect(app.parentRequests).toHaveLength(count);
		expect(app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause?.reason).toBe("stopped");
		await app.run(app.parent.sessionId, "Resume this real manual task");
		expect(app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause).toBeNull();
		await app.post(4);
		await expect
			.poll(() =>
				app.parentRequests.some((request) => JSON.stringify(request.messages).includes("CHANNEL_SHARED_4")),
			)
			.toBe(true);
		await app.settled();
		expect(await deliveries(app.parent.sessionFile as string)).toEqual([]);
		expect(await readFile(join(app.cwd, "parent-effect.txt"), "utf8")).toBe("once\n");
	} finally {
		await app.close();
	}
});

test("disabling an in-flight channel source does not cancel the delegated report", async () => {
	const app = await automaticDeliveryWorkflow();
	try {
		await app.post(1);
		await app.parentStarted.promise;
		app.backend.setChannelWatchEnabled(false);
		app.releaseChild.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		app.releaseParent.resolve();
		await expect
			.poll(() => app.parentRequests.some((request) => request.messages.some(isParentReport)))
			.toBe(true);
		await app.settled();
		expect(await deliveries(app.parent.sessionFile as string)).toMatchObject([{ shortId: "A1", round: 1 }]);
		expect(app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause).toBeNull();
		app.backend.setChannelWatchEnabled(true);
		await app.post(2);
		await expect
			.poll(() =>
				app.parentRequests.some((request) => JSON.stringify(request.messages).includes("CHANNEL_SHARED_2")),
			)
			.toBe(true);
		await app.settled();
		expect(await deliveries(app.parent.sessionFile as string)).toHaveLength(1);
	} finally {
		await app.close();
	}
});

test("automatic failure pauses both sources while a real manual instruction can recover undelivered reports", async () => {
	const app = await automaticDeliveryWorkflow();
	try {
		await app.post(1);
		await app.parentStarted.promise;
		app.failNextParent();
		app.releaseParent.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause?.reason)
			.toBe("failed");
		const count = app.parentRequests.length;
		app.releaseChild.resolve();
		await expect
			.poll(() => app.backend.getSessionBaseline(app.parent.sessionId).transcript.subagents?.[0]?.status)
			.toBe("done");
		await app.post(2);
		expect(app.parentRequests).toHaveLength(count);
		expect(await deliveries(app.parent.sessionFile as string)).toEqual([]);
		await app.run(app.parent.sessionId, "Handle the saved result after this manual recovery");
		await expect
			.poll(() => app.parentRequests.some((request) => request.messages.some(isParentReport)))
			.toBe(true);
		await app.settled();
		expect(await deliveries(app.parent.sessionFile as string)).toMatchObject([{ shortId: "A1", round: 1 }]);
		expect(app.backend.getSessionBaseline(app.parent.sessionId).channelWakePause).toBeNull();
	} finally {
		await app.close();
	}
});
