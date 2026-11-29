import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, test } from "vitest";
import { automaticDeliveryWorkflow } from "./helpers/automatic-delivery-workflow";
import { isParentReport } from "./helpers/subagent-workflow";

async function deliveries(file: string) {
	return (await readFile(file, "utf8"))
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line))
		.filter((entry) => entry.type === "custom" && entry.customType === "percho-subagent-delivery")
		.flatMap((entry) => entry.data.refs);
}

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
