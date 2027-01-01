import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import { emptyTranscript, reduceEvent, type SessionEvent, uiResultEntries } from "@percho/shared";
import { expect, test } from "vitest";
import { callReply, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

function isSummary(context: Context): boolean {
	return JSON.stringify(context.messages[0]).includes("context summarization assistant");
}

function armCompaction(): AssistantMessage {
	const message = textReply("The next request can compact this history.");
	return { ...message, usage: { ...message.usage, input: 110_000, totalTokens: 110_001 } };
}

async function enableCompaction(app: Awaited<ReturnType<typeof workflow>>) {
	const path = join(app.agentDir, "settings.json");
	const settings = JSON.parse(await readFile(path, "utf8"));
	await writeFile(
		path,
		JSON.stringify({
			...settings,
			compaction: { enabled: true, keepRecentTokens: 50, reserveTokens: 1_000 },
		}),
	);
}

async function seed(app: Awaited<ReturnType<typeof workflow>>, id: string) {
	for (let index = 0; index < 3; index++)
		await app.run(id, `HISTORY_SEED_${index} ${"old context ".repeat(80)}`);
}

test.each([1, 10, 25])(
	"real child progress from %i tools does not invalidate an automatic summary",
	async (progressCount) => {
		const summaryStarted = latch();
		const finishSummary = latch();
		const childStarted = latch();
		const continueChild = latch();
		let childCalls = 0;
		const app = await workflow(async (context) => {
			if (isSummary(context)) {
				summaryStarted.resolve();
				await finishSummary.promise;
				return textReply("An official-format summary of the earlier conversation.");
			}
			if (lastUser(context).includes("CHILD_PROGRESS_DURING_SUMMARY")) {
				childStarted.resolve();
				await continueChild.promise;
				const step = childCalls++;
				if (step < progressCount)
					return callReply(
						"write",
						{ path: `child-progress-${step}.txt`, content: `Saved by the real child tool ${step}.` },
						`progress-${step}`,
					);
				return textReply("The real child completed its tool.");
			}
			if (lastUser(context).includes("START_CHILD")) {
				const accepted = context.messages.some(
					(message) => message.role === "toolResult" && message.toolName === "subagent",
				);
				return accepted
					? armCompaction()
					: callReply("subagent", { title: "Compaction overlap", task: "CHILD_PROGRESS_DURING_SUMMARY" });
			}
			return textReply("Parent response.");
		});
		try {
			await enableCompaction(app);
			const parent = await app.create();
			await seed(app, parent.sessionId);
			const request = app.run(parent.sessionId, "START_CHILD");
			await childStarted.promise;
			await summaryStarted.promise;
			// Progress is live even when several tool events share one persistent checkpoint.
			let completedWrites = 0;
			const off = app.backend.onEvent((id, event) => {
				if (id !== parent.sessionId || event.type !== "subagent_update") return;
				const last = event.runs.find((run) => run.shortId === "A1")?.activity?.events.at(-1);
				if (last?.event === "tool_execution_end" && last.tool === "write" && !last.isError) completedWrites++;
			});
			continueChild.resolve();
			await expect
				.poll(() => app.backend.getSessionBaseline(parent.sessionId).transcript.subagents, {
					timeout: 10_000,
				})
				.toMatchObject([{ shortId: "A1", status: "done" }]);
			const historyDuringSummary = await readFile(parent.sessionFile as string, "utf8");
			off();
			expect(completedWrites).toBeGreaterThanOrEqual(progressCount);
			const records = uiResultEntries(
				historyDuringSummary
					.trim()
					.split("\n")
					.map((line) => JSON.parse(line)),
			);
			expect(records.map((record) => record.data.payload)).toContainEqual(
				expect.objectContaining({
					kind: "subagent",
					runs: [expect.objectContaining({ shortId: "A1", round: 1, status: "done" })],
				}),
			);
			expect(childCalls).toBe(progressCount + 1);
			for (let step = 0; step < progressCount; step++)
				expect(await readFile(join(app.cwd, `child-progress-${step}.txt`), "utf8")).toBe(
					`Saved by the real child tool ${step}.`,
				);
			finishSummary.resolve();
			await request;
			const baseline = app.backend.getSessionBaseline(parent.sessionId);
			expect(baseline.transcript.compactionPause).toBeNull();
			expect(baseline.transcript.messages).toContainEqual(
				expect.objectContaining({ kind: "system", compact: expect.objectContaining({ status: "done" }) }),
			);
			expect(
				app.requests.some(
					(context) => !isSummary(context) && JSON.stringify(context.messages).includes("percho-ui-result"),
				),
			).toBe(false);
		} finally {
			continueChild.resolve();
			finishSummary.resolve();
			await app.close();
		}
	},
	30_000,
);

test("a failed threshold summary reports the failure without freezing the accepted request", async () => {
	const app = await workflow((context) => {
		if (isSummary(context))
			return { ...textReply(""), stopReason: "error", errorMessage: "401 Unauthorized" };
		return lastUser(context).includes("ARM_NEXT_REQUEST") ? armCompaction() : textReply("Normal response.");
	});
	const events: SessionEvent[] = [];
	const unsubscribe = app.backend.onEvent((_id, event) => events.push(event));
	try {
		await enableCompaction(app);
		const parent = await app.create();
		await seed(app, parent.sessionId);
		await app.run(parent.sessionId, "ARM_NEXT_REQUEST");
		const baseline = await app.run(parent.sessionId, "ACCEPTED_INPUT_AFTER_SUMMARY_FAILURE");
		expect(baseline.transcript).toMatchObject({
			phase: "idle",
			agentActive: false,
			compactionPause: null,
			pendingMessages: [],
		});
		expect(events.some((event) => event.type === "compaction_pause")).toBe(false);
		expect(
			app.requests.filter(
				(context) =>
					!isSummary(context) &&
					JSON.stringify(context.messages).includes("ACCEPTED_INPUT_AFTER_SUMMARY_FAILURE"),
			),
		).toHaveLength(1);
		const replayed = events.reduce(reduceEvent, emptyTranscript());
		expect(replayed.messages).toContainEqual(
			expect.objectContaining({
				kind: "system",
				compact: expect.objectContaining({
					status: "error",
					errorMessage: expect.stringContaining("401 Unauthorized"),
				}),
			}),
		);
		expect((await readFile(parent.sessionFile as string, "utf8")).split('"type":"compaction"')).toHaveLength(
			1,
		);
	} finally {
		unsubscribe();
		await app.close();
	}
}, 30_000);
