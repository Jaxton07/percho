import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { emptyTranscript, reduceEvent } from "@percho/shared";
import { expect, test } from "vitest";
import {
	callReply,
	isParentReport,
	lastUser,
	lastUserIndex,
	latch,
	textReply,
	workflow,
} from "./helpers/subagent-workflow";

test.each(["idle", "steer"])(
	"a delivered %s parent message appears once in the live child and reopened history without becoming user authorization",
	async (mode) => {
		const started = latch(),
			release = latch();
		const text = "FOLLOWUP_BUBBLE: 只用已经保存的结果回答\n\n保留换行🙂";
		const app = await workflow(async (context) => {
			if (
				context.messages.some(
					(message) =>
						message.role === "user" &&
						!isParentReport(message) &&
						JSON.stringify(message.content).includes("CHILD_BUBBLE"),
				)
			) {
				if (JSON.stringify(context.messages).includes("FOLLOWUP_BUBBLE"))
					return textReply("Answered using the actual parent message");
				if (!context.messages.some((message) => message.role === "toolResult"))
					return callReply("read", { path: "bubble.txt" });
				started.resolve();
				if (mode === "steer") await release.promise;
				return textReply("Original child answer");
			}
			if (context.messages.slice(lastUserIndex(context) + 1).some((message) => message.role === "toolResult"))
				return textReply("Parent free");
			return lastUser(context).includes("SEND_BUBBLE")
				? callReply("subagent_send", { id: "A1", message: text })
				: callReply("subagent", { title: "Bubble child", task: "CHILD_BUBBLE" });
		});
		let live = emptyTranscript();
		let off = () => {};
		try {
			await writeFile(join(app.cwd, "bubble.txt"), "Persisted original child context");
			const parent = await app.create();
			await app.run(parent.sessionId, "Create child for messages");
			await started.promise;
			if (mode === "idle")
				await expect
					.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.status)
					.toBe("done");
			const child = app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0];
			await app.backend.openSession(child?.sessionFile as string);
			app.backend.setViewedSubagent(child?.childSessionId);
			off = app.backend.onEvent((id, event) => {
				if (id === child?.childSessionId) live = reduceEvent(live, event);
			});
			await app.run(parent.sessionId, "SEND_BUBBLE");
			if (mode === "steer")
				expect(
					live.messages.filter((message) => message.kind === "user" && message.text === text),
				).toHaveLength(0);
			release.resolve();
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents?.[0]?.report)
				.toBe("Answered using the actual parent message");
			expect(
				live.messages.filter((message) => message.kind === "user" && message.text === text),
			).toMatchObject([{ fromParentAgent: true }]);
			await app.backend.openSession(child?.sessionFile as string);
			const history = await app.backend.getSessionMessages(child?.childSessionId as string);
			expect(history.filter((message) => message.role === "user" && message.text === text)).toMatchObject([
				{ fromParentAgent: true },
			]);
			const baseline = app.backend.getSessionBaseline(child?.childSessionId as string, { historyTurns: 1 });
			expect(
				baseline.transcript.messages.filter((message) => message.kind === "user" && message.text === text),
			).toMatchObject([{ fromParentAgent: true }]);
			expect(baseline.transcript.history?.hasOlder).toBe(true);
			await app.backend.closeSession(child?.childSessionId as string);
			const count = app.requests.length;
			await app.backend.openSession(child?.sessionFile as string);
			expect(
				(await app.backend.getSessionMessages(child?.childSessionId as string)).filter(
					(message) => message.role === "user" && message.text === text,
				),
			).toHaveLength(1);
			expect(app.requests).toHaveLength(count);
			const entries = (await readFile(child?.sessionFile as string, "utf8"))
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line));
			expect(
				entries.filter(
					(entry) => entry.type === "custom_message" && entry.customType === "percho-subagent-input",
				),
			).toHaveLength(1);
			expect(
				entries.filter((entry) => entry.type === "message" && entry.message.role === "user"),
			).toHaveLength(1);
		} finally {
			off();
			release.resolve();
			await app.close();
		}
	},
);
