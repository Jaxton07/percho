import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { emptyTranscript, reduceEvent, type SessionBaseline, type SessionEvent } from "@percho/shared";
import { expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import { goalSubmission, readGoalRecord } from "../src/session/goal-record";
import { runtimeLoopback } from "./helpers/runtime-loopback";
import { callReply, latch, textReply, workflow } from "./helpers/subagent-workflow";

function required<T>(value: T | undefined | null): T {
	if (value == null) throw new Error("Missing expected session state");
	return value;
}

it("starts only by user action, stops without reviving on chat and clears without losing work", async () => {
	const entered = latch();
	const release = latch();
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.startsWith("[percho:goal-")) return textReply("Check CI");
		if (JSON.stringify(context.messages).includes("Check CI") && !enteredWork) {
			enteredWork = true;
			entered.resolve();
			await release.promise;
		}
		return textReply("done");
	});
	let enteredWork = false;
	try {
		const { sessionId } = await app.create();
		const goal = () => app.backend.getSessionBaseline(sessionId).goal;
		await app.run(sessionId, "example: /goal do not start");
		expect(goal()).toBeNull();
		expect(app.requests).toHaveLength(1);
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check CI\n\nDo not merge." });
		await vi.waitFor(() =>
			expect(app.requests.map((r) => JSON.stringify(r.messages.at(-1)))).toEqual(
				expect.arrayContaining([expect.stringContaining("Check CI")]),
			),
		);
		await entered.promise;
		expect(goal()).toMatchObject({ status: "active", text: "Check CI\n\nDo not merge." });
		const goalId = required(goal()).id;
		await app.backend.abort(sessionId);
		expect(goal()).toMatchObject({ status: "paused", pauseReason: "user" });
		release.resolve();
		const count = app.requests.length;
		await app.run(sessionId, "discuss first");
		expect(app.requests).toHaveLength(count + 1);
		expect(goal()?.status).toBe("paused");
		await app.backend.setSessionGoal({ sessionId, action: "clear", goalId });
		expect(goal()).toBeNull();
	} finally {
		release.resolve();
		await app.close();
	}
});

it("starts, updates and manually resumes using goal context without sending or recording a chat command", async () => {
	let reviews = 0;
	const app = await workflow((context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("Clarified goal");
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			const status = ++reviews === 3 ? "complete" : "blocked";
			return textReply(JSON.stringify({ status, reason: "verified by fixture" }));
		}
		return textReply("checked");
	});
	try {
		const { sessionId, sessionFile } = await app.create();
		const baseline = () => app.backend.getSessionBaseline(sessionId);
		const goalId = () => required(baseline().goal).id;
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check A" });
		await vi.waitFor(() => expect(baseline().goal?.status).toBe("blocked"));
		await app.backend.setSessionGoal({ sessionId, action: "update", goalId: goalId(), text: "Check B" });
		await vi.waitFor(() => expect(reviews).toBe(2));
		await vi.waitFor(() => expect(baseline().goal?.status).toBe("blocked"));
		await app.backend.setSessionGoal({ sessionId, action: "resume", goalId: goalId() });
		await vi.waitFor(() => expect(baseline().goal?.status).toBe("completed"));

		const work = app.requests.filter((r) => !r.systemPrompt?.startsWith("[percho:goal-"));
		expect(work.map((request) => request.messages.filter((message) => message.role === "user"))).toEqual(
			["Check A", "Check B", "Check B"].map((text) => [
				expect.objectContaining({
					content: [
						expect.objectContaining({
							text: expect.stringContaining(`Active user goal (original):\n${text}\n`),
						}),
					],
				}),
			]),
		);
		expect(JSON.stringify(app.requests)).not.toContain("/goal");
		expect(baseline().transcript.messages.filter((m) => m.kind === "user")).toEqual([]);
		expect(
			SessionManager.open(required(sessionFile))
				.getBranch()
				.filter(
					(entry) =>
						entry.type === "custom_message" || (entry.type === "message" && entry.message.role === "user"),
				),
		).toEqual([]);
	} finally {
		await app.close();
	}
});

it("projects one original composer submission live and on reopen without replaying it to the model", async () => {
	const firstWork = latch();
	let work = 0;
	let reviews = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("Clarified goal");
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			const status = ++reviews === 1 ? "blocked" : "complete";
			return textReply(JSON.stringify({ status, reason: "verified by fixture" }));
		}
		if (++work === 1) await firstWork.promise;
		return textReply("checked");
	});
	const bridge = runtimeLoopback(app.backend, app.agentDir);
	try {
		const { sessionId, sessionFile } = await app.create();
		await bridge.client.attach("composer");
		const text = "Check the build\n\nLeave deployment untouched.";
		const start = { sessionId, action: "start", text };
		const baseline = () =>
			app.backend.getSessionBaseline(sessionId, { imageMode: "references", historyTurns: 1 });
		const users = (state: SessionBaseline["transcript"]) => state.messages.filter((m) => m.kind === "user");
		const goalEvents: Extract<SessionEvent, { type: "goal_update" }>[] = [];
		let onSubmission: SessionBaseline | undefined;
		const off = app.backend.onEvent((id, event) => {
			if (id !== sessionId || event.type !== "goal_update") return;
			goalEvents.push(event);
			if (event.submission) onSubmission = baseline();
		});
		try {
			await expect(bridge.client.invoke("setSessionGoal", { ...start, source: "capsule" })).rejects.toThrow();
			expect(baseline().goal).toBeNull();
			await bridge.client.invoke("setSessionGoal", { ...start, source: "composer" });
			const initialId = required(goalEvents[0]?.goal).id;
			const live = reduceEvent(emptyTranscript(), required(goalEvents[0]));
			const bubble = required(users(live)[0]);
			expect(bubble).toMatchObject({ kind: "user", text, goalSubmissionId: initialId });
			expect(bubble.entryId).toBeUndefined();
			expect(live.goal).toMatchObject({ submissionId: initialId, status: "active" });
			expect(required(onSubmission).goal?.submissionId).toBe(initialId);
			expect(users(required(onSubmission).transcript)).toEqual([bubble]);
			expect(users(reduceEvent(live, required(goalEvents[0])))).toEqual([bubble]);
			await vi.waitFor(() => expect(work).toBe(1));
			expect(users(baseline().transcript)).toEqual([bubble]);
			await expect(
				bridge.client.invoke("setSessionGoal", {
					sessionId,
					action: "pause",
					goalId: initialId,
					source: "composer",
				}),
			).rejects.toThrow();
			await app.backend.setSessionGoal({ sessionId, action: "pause", goalId: initialId });
			firstWork.resolve();
			expect(baseline().goal).toMatchObject({ status: "paused", submissionId: initialId });
			await app.backend.setSessionGoal({
				sessionId,
				action: "update",
				goalId: initialId,
				text: "Check the logs instead",
			});
			await vi.waitFor(() => expect(baseline().goal?.status).toBe("blocked"));
			const updated = required(baseline().goal);
			expect(updated.id).not.toBe(initialId);
			expect(updated.submissionId).toBe(initialId);
			await app.backend.setSessionGoal({ sessionId, action: "resume", goalId: updated.id });
			await vi.waitFor(() =>
				expect(baseline().goal).toMatchObject({ status: "completed", submissionId: initialId }),
			);
			expect(goalEvents.every((event) => event.goal?.submissionId === initialId)).toBe(true);
			expect(goalEvents.filter((event) => event.submission)).toHaveLength(1);
			expect(users(baseline().transcript)).toEqual([bubble]);
			expect(app.backend.getSessionNavigation(sessionId).entries).toEqual([]);

			const workRequests = app.requests.filter((r) => !r.systemPrompt?.startsWith("[percho:goal-"));
			expect(workRequests).toHaveLength(3);
			for (const [i, request] of workRequests.entries()) {
				const activeText = i === 0 ? text : "Check the logs instead";
				const convertedUsers = request.messages.filter((message) => message.role === "user");
				expect(convertedUsers).toHaveLength(1);
				const serialized = JSON.stringify(request.messages);
				expect(serialized.split(JSON.stringify(activeText).slice(1, -1))).toHaveLength(2);
				expect(serialized).toContain("Active user goal (original)");
				expect(serialized).not.toContain("/goal");
			}
			const branch = SessionManager.open(required(sessionFile)).getBranch();
			expect(branch.some((entry) => entry.type === "message" && entry.message.role === "user")).toBe(false);
			expect(branch.map((entry) => goalSubmission(readGoalRecord(entry))).filter(Boolean)).toEqual([
				{ id: initialId, text, timestamp: bubble.timestamp },
			]);
			await expect.poll(() => app.backend.closeSession(sessionId)).toEqual({ closed: true });
			await app.backend.openSession(required(sessionFile));
			expect(baseline().goal).toMatchObject({ status: "completed", submissionId: initialId });
			expect(users(baseline().transcript)).toEqual([bubble]);
			expect(app.backend.getSessionNavigation(sessionId).entries).toEqual([]);
		} finally {
			off();
		}
	} finally {
		firstWork.resolve();
		bridge.close();
		await app.close();
	}
});

it("reviews only on settlement, resumes on a concrete gap and stops after the latest CI result", async () => {
	let reviews = 0,
		work = 0;
	const app = await workflow((context) => {
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			reviews++;
			return textReply(
				JSON.stringify(
					reviews === 1
						? { status: "continue", reason: "Check the latest SHA again" }
						: { status: "complete", reason: "green" },
				),
			);
		}
		return textReply(++work === 1 ? "Waiting for CI" : "Latest CI green");
	});
	try {
		const { sessionId } = await app.create();
		await app.backend.setSessionGoal({
			sessionId,
			action: "start",
			text: "Check the CI on PR #269 until green.",
		});
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed"));
		expect([work, reviews]).toEqual([2, 2]);
		expect(app.requests).toHaveLength(4);
		expect(JSON.stringify(app.requests[2]?.messages)).toContain("Check the latest SHA again");
		expect(JSON.stringify(app.requests[3]?.messages)).toContain("Latest CI green");
		expect(
			app.backend.getSessionBaseline(sessionId).transcript.messages.filter((m) => m.kind === "user"),
		).toHaveLength(0);
		const completed = () =>
			app.backend
				.getSessionBaseline(sessionId)
				.transcript.messages.filter((m) => m.kind === "system" && m.goalCompleted);
		expect(completed()).toHaveLength(1);
		const { sessionFile } = app.backend.getSessionBaseline(sessionId).meta;
		expect(await app.backend.closeSession(sessionId)).toMatchObject({ closed: true });
		await app.backend.openSession(required(sessionFile));
		expect(completed()).toHaveLength(1);
		expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed");
		expect(app.requests).toHaveLength(4);
		await app.run(sessionId, "A new unrelated question");
		expect(app.requests).toHaveLength(5);
		expect(JSON.stringify(app.requests.at(-1)?.messages)).not.toContain("Check the latest SHA again");
	} finally {
		await app.close();
	}
});

it("accepts a new goal mid-run and invalidates an in-flight verdict on update", async () => {
	const work = latch(),
		oldReview = latch(),
		release = latch();
	let reviews = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("Prior PR details");
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			if (++reviews === 1) {
				oldReview.resolve();
				await release.promise;
			}
			return textReply(JSON.stringify({ status: "complete", reason: "done" }));
		}
		if (context.messages.length === 1) await work.promise;
		return textReply("checked");
	});
	try {
		const { sessionId } = await app.create();
		await app.backend.prompt(sessionId, "Start the task");
		await vi.waitFor(() => expect(app.requests).toHaveLength(1));
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check A", source: "composer" });
		const baseline = () => app.backend.getSessionBaseline(sessionId);
		const before = required(baseline().goal);
		expect(before.status).toBe("active");
		const activeSubmission = baseline().transcript.messages.find(
			(m) => m.kind === "user" && m.goalSubmissionId,
		);
		expect(activeSubmission).toMatchObject({ text: "Check A", goalSubmissionId: before.id });
		expect(baseline().transcript.pendingMessages).toEqual([]);
		expect(reviews).toBe(0);
		work.resolve();
		await oldReview.promise;
		await app.backend.setSessionGoal({ sessionId, action: "update", text: "Check B", goalId: before.id });
		release.resolve();
		await vi.waitFor(() =>
			expect(app.backend.getSessionBaseline(sessionId).goal).toMatchObject({
				text: "Check B",
				status: "completed",
			}),
		);
		expect(reviews).toBe(2);
		expect(JSON.stringify(app.requests.at(-1)?.messages)).toContain("Check B");
		expect(JSON.stringify(app.requests)).not.toContain("/goal");
		expect(
			baseline()
				.transcript.messages.filter((m) => m.kind === "user")
				.map((m) => m.text),
		).toEqual(["Start the task", "Check A"]);
		expect(baseline().transcript.messages.find((m) => m.kind === "user" && m.goalSubmissionId)).toEqual(
			activeSubmission,
		);
		expect(app.requests.filter((r) => !r.systemPrompt?.includes("[percho:goal-"))).toHaveLength(3);
	} finally {
		work.resolve();
		release.resolve();
		await app.close();
	}
});

it.each(["continue", "complete", "blocked"])(
	"reviews the fiftieth automatic run before applying %s",
	async (last) => {
		let reviews = 0;
		const app = await workflow((context) => {
			if (!context.systemPrompt?.includes("[percho:goal-review]")) return textReply("still checking");
			const status = ++reviews === 51 ? last : reviews > 51 ? "blocked" : "continue";
			return textReply(JSON.stringify({ status, reason: "needs attention" }));
		});
		try {
			const { sessionId } = await app.create();
			await app.backend.setSessionGoal({ sessionId, action: "start", text: "Wait for green" });
			const goal = () => required(app.backend.getSessionBaseline(sessionId).goal);
			await vi.waitFor(() => expect(goal().status).not.toBe("active"), { timeout: 8000 });
			expect(reviews).toBe(51);
			expect(app.requests).toHaveLength(102);
			expect(goal().status).toBe(
				last === "continue" ? "paused" : last === "complete" ? "completed" : "blocked",
			);
			if (last === "continue") {
				expect(goal().pauseReason).toBe("limit");
				const { id: goalId, elapsedMs } = goal();
				await app.backend.setSessionGoal({ sessionId, goalId, action: "resume" });
				await vi.waitFor(() => expect(goal().status).toBe("blocked"));
				expect(goal().elapsedMs).toBeGreaterThanOrEqual(elapsedMs);
			}
		} finally {
			await app.close();
		}
	},
	12000,
);

it.each(["queued", "steer", "withdrawn", "stopped"])(
	"only resets at forty when the %s instruction actually reaches work",
	async (mode) => {
		const hold = latch(),
			entered = latch();
		let runs = 0;
		const app = await workflow(async (context) => {
			if (context.systemPrompt?.includes("[percho:goal-review]")) {
				return textReply(
					JSON.stringify({ status: runs > 95 ? "blocked" : "continue", reason: "still open" }),
				);
			}
			if (++runs === 41) {
				entered.resolve();
				await hold.promise;
			}
			return textReply("still waiting");
		});
		try {
			const { sessionId } = await app.create();
			await app.backend.setSessionGoal({ sessionId, action: "start", text: "Track PR" });
			await entered.promise;
			if (mode === "stopped") {
				await app.backend.abort(sessionId);
				expect(app.backend.getSessionBaseline(sessionId).goal?.pauseReason).toBe("user");
				expect(runs).toBe(41);
				expect(app.requests).toHaveLength(81);
				return;
			}
			await app.backend.prompt(sessionId, "Only check tests now");
			const pending = app.backend.getSessionBaseline(sessionId).transcript.pendingMessages;
			if (mode !== "queued")
				await app.backend.queueAction({
					sessionId,
					itemId: required(pending?.[0]).id,
					action: mode === "steer" ? "steer" : "delete",
				});
			hold.resolve();
			await vi.waitFor(
				() => expect(app.backend.getSessionBaseline(sessionId).goal?.pauseReason).toBe("limit"),
				{ timeout: 8000 },
			);
			expect(runs).toBe(mode === "withdrawn" ? 51 : 92);
		} finally {
			hold.resolve();
			await app.close();
		}
	},
	12000,
);

it("waits for child output before judging, without starting a second delegation", async () => {
	const hold = latch();
	let delegates = 0,
		reviews = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			reviews++;
			return textReply(JSON.stringify({ status: "complete", reason: "verified" }));
		}
		if (
			context.messages.some(
				(m) => m.role === "user" && JSON.stringify(m.content).includes("CHILD_GOAL_FIXTURE"),
			)
		) {
			await hold.promise;
			return textReply("child supplied evidence");
		}
		if (context.messages.some((m) => m.role === "toolResult")) return textReply("checked parent");
		delegates++;
		return callReply("subagent", { title: "Check evidence", task: "CHILD_GOAL_FIXTURE" });
	});
	try {
		const { sessionId } = await app.create();
		const state = () => app.backend.getSessionBaseline(sessionId);
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Delegate one check" });
		await vi.waitFor(() => expect(state().goal?.phase).toBe("waiting"), { timeout: 3000 });
		expect(reviews).toBe(0);
		expect(await app.backend.closeSession(sessionId, "gc")).toMatchObject({ closed: false });
		hold.resolve();
		await vi.waitFor(() => expect(state().goal?.status).toBe("completed"), { timeout: 3000 });
		expect([delegates, reviews]).toEqual([1, 1]);
		expect(JSON.stringify(app.requests.at(-1)?.messages)).toContain("child supplied evidence");
	} finally {
		hold.resolve();
		await app.close();
	}
}, 10000);

it("does not charge user response time and continues the existing run after an answer", async () => {
	const app = await workflow((context) => {
		if (context.systemPrompt?.includes("[percho:goal-review]"))
			return textReply(JSON.stringify({ status: "complete", reason: "answered" }));
		if (context.messages.some((m) => m.role === "toolResult")) return textReply("applied");
		return callReply("ask_user", {
			questions: [{ header: "选择", question: "选哪个？", options: [{ label: "甲" }, { label: "乙" }] }],
		});
	});
	try {
		const { sessionId } = await app.create();
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Pick a solution" });
		await vi.waitFor(() => expect(app.backend.getPendingInteractions().dialogs).toHaveLength(1));
		const dialog = required(app.backend.getPendingInteractions().dialogs[0]);
		const goal = () => required(app.backend.getSessionBaseline(sessionId).goal);
		expect(goal().phase).toBe("question");
		expect(goal().runningSince).toBeUndefined();
		expect(app.requests).toHaveLength(1);
		clock.mockReturnValue(start + 90000);
		app.backend.respondExtensionDialog(dialog.id, { answers: [{ selected: ["甲"] }] });
		await vi.waitFor(() => expect(goal().status).toBe("completed"));
		expect(goal().elapsedMs).toBe(0);
		expect(app.requests).toHaveLength(3);
	} finally {
		await app.close();
	}
});

it("a stop during review cancels it immediately and restarting the execution host cannot revive the old goal", async () => {
	const reviewEntered = latch(),
		release = latch();
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			reviewEntered.resolve();
			await release.promise;
			return textReply(JSON.stringify({ status: "continue", reason: "more work" }));
		}
		return textReply("checking");
	});
	try {
		const { sessionId, sessionFile } = await app.create();
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check a job" });
		await reviewEntered.promise;
		expect(app.backend.getSessionBaseline(sessionId).goal?.phase).toBe("reviewing");
		await app.backend.shutdown();
		release.resolve();
		const next = new PiBackend({ projectTrust: false, permissionGates: false });
		try {
			await next.openSession(required(sessionFile));
			expect(next.getSessionBaseline(sessionId).goal).toMatchObject({
				status: "paused",
				pauseReason: "restart",
				text: "Check a job",
			});
			expect(app.requests).toHaveLength(2);
		} finally {
			await next.shutdown();
		}
	} finally {
		release.resolve();
		await app.close();
	}
});

it("pausing a newly steered goal withdraws its unconsumed instruction but not unrelated user messages", async () => {
	const hold = latch(),
		entered = latch();
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("new job");
		entered.resolve();
		await hold.promise;
		return textReply("done");
	});
	try {
		const { sessionId } = await app.create();
		await app.backend.prompt(sessionId, "existing");
		await entered.promise;
		await app.backend.prompt(sessionId, "unrelated queued question");
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "new job" });
		const goalId = required(app.backend.getSessionBaseline(sessionId).goal).id;
		await app.backend.setSessionGoal({ sessionId, action: "pause", goalId });
		expect(app.backend.getSessionBaseline(sessionId).transcript.pendingMessages?.map((m) => m.text)).toEqual([
			"unrelated queued question",
		]);
	} finally {
		hold.resolve();
		await app.close();
	}
});

it.each(["pause", "clear", "correction"] as const)(
	"a %s during review wins over a late completion",
	async (action) => {
		const checking = latch(),
			hold = latch();
		let reviews = 0;
		const app = await workflow(async (context) => {
			if (!context.systemPrompt?.includes("[percho:goal-review]")) return textReply("checked");
			if (++reviews === 1) {
				checking.resolve();
				await hold.promise;
				return textReply(JSON.stringify({ status: "complete", reason: "obsolete" }));
			}
			return textReply(JSON.stringify({ status: "blocked", reason: "Need your decision" }));
		});
		try {
			const { sessionId } = await app.create();
			const goal = () => app.backend.getSessionBaseline(sessionId).goal;
			await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check CI" });
			await checking.promise;
			if (action === "correction") await app.backend.prompt(sessionId, "Do not change files");
			else await app.backend.setSessionGoal({ sessionId, action, goalId: required(goal()).id });
			hold.resolve();
			if (action === "correction") {
				await vi.waitFor(() =>
					expect(goal()).toMatchObject({ status: "blocked", reason: "Need your decision" }),
				);
				expect(app.requests).toHaveLength(4);
				expect(JSON.stringify(app.requests.at(-1)?.messages)).toContain("Do not change files");
			} else {
				expect(action === "pause" ? goal()?.status : goal()).toBe(action === "pause" ? "paused" : null);
				expect(app.requests).toHaveLength(2);
			}
			expect(
				app.backend
					.getSessionBaseline(sessionId)
					.transcript.messages.some((m) => m.kind === "system" && m.goalCompleted),
			).toBe(false);
		} finally {
			hold.resolve();
			await app.close();
		}
	},
);

it("keeps the fixed clarification across real compaction and manual resume, but never gives a fork execution rights", async () => {
	const compacting = latch(),
		release = latch();
	let summaries = 0,
		reviews = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) {
			summaries++;
			return textReply("Fixed clarification: verify checks on PR 42 only");
		}
		if (context.systemPrompt?.includes("[percho:goal-review]")) {
			if (++reviews === 1) return textReply("not a verdict");
			return textReply(JSON.stringify({ status: "complete", reason: "green" }));
		}
		if (
			context.messages.some(
				(m) => m.role === "system" && JSON.stringify(m.content).includes("context summarization assistant"),
			)
		) {
			compacting.resolve();
			await release.promise;
			return textReply("Past work");
		}
		return textReply("Checked details");
	});
	try {
		await app.trustProject();
		await writeFile(
			join(app.agentDir, "settings.json"),
			JSON.stringify({
				cacheWarming: "off",
				retry: { enabled: false },
				compaction: { enabled: false, keepRecentTokens: 64, reserveTokens: 1024 },
			}),
		);
		const { sessionId } = await app.create();
		const goal = () => app.backend.getSessionBaseline(sessionId).goal;
		await app.run(sessionId, "previous task");
		await app.run(sessionId, `${"old details ".repeat(700)} PR 42`);
		await app.run(sessionId, "check on PR 42 ".repeat(100));
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Follow that plan" });
		await vi.waitFor(() => expect(goal()?.pauseReason).toBe("error"));
		const beforeFork = app.requests.length;
		const fork = await app.backend.forkSession(sessionId, { text: "Checked details" });
		expect(app.backend.getSessionBaseline(fork.sessionId).goal).toBeNull();
		expect(app.requests).toHaveLength(beforeFork);
		const compaction = app.backend.compact(sessionId);
		await compacting.promise;
		const resume = app.backend.setSessionGoal({ sessionId, action: "resume", goalId: required(goal()).id });
		release.resolve();
		await Promise.all([compaction, resume]);
		expect(
			app.backend
				.getSessionBaseline(sessionId)
				.transcript.messages.some((m) => m.kind === "system" && m.compact),
		).toBe(true);
		await vi.waitFor(() => expect(goal()?.status).toBe("completed"));
		expect([summaries, reviews]).toEqual([1, 2]);
		for (const request of app.requests.slice(-2)) {
			expect(JSON.stringify(request.messages)).toContain("Fixed clarification");
			expect(JSON.stringify(request.messages)).toContain("Follow that plan");
		}
	} finally {
		release.resolve();
		await app.close();
	}
}, 10000);

it("keeps working with no attached runtime client and returns the completed goal once on reconnect", async () => {
	const release = latch();
	let work = 0,
		reviews = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.startsWith("[percho:goal-review]")) {
			return textReply(
				JSON.stringify(
					++reviews === 1
						? { status: "continue", reason: "verify job" }
						: { status: "complete", reason: "green" },
				),
			);
		}
		work++;
		await release.promise;
		return textReply(work === 1 ? "queued" : "verified");
	});
	let bridge = runtimeLoopback(app.backend, app.agentDir);
	try {
		const { sessionId } = await app.create();
		const other = await app.create();
		await bridge.client.attach("first");
		await bridge.client.invoke("setSessionGoal", { sessionId, action: "start", text: "Check this job" });
		await vi.waitFor(() => expect(work).toBe(1));
		bridge.close();
		release.resolve();
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed"));
		bridge = runtimeLoopback(app.backend, app.agentDir);
		await bridge.client.attach("second");
		const baseline = (await bridge.client.invoke("getSessionBaseline", { sessionId })) as SessionBaseline;
		expect(baseline.goal).toMatchObject({ status: "completed", text: "Check this job" });
		expect(baseline.transcript.messages.filter((m) => m.kind === "system" && m.goalCompleted)).toHaveLength(
			1,
		);
		expect(app.backend.getSessionBaseline(other.sessionId).goal).toBeNull();
		expect([work, reviews]).toEqual([2, 2]);
	} finally {
		release.resolve();
		bridge.close();
		await app.close();
	}
});

it("starts during a pending approval without charging for it or bypassing the decision", async () => {
	const app = await workflow(
		(context) => {
			if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("Check this file");
			if (context.systemPrompt?.includes("[percho:goal-review]"))
				return textReply(JSON.stringify({ status: "complete", reason: "checked" }));
			if (context.messages.some((m) => m.role === "toolResult")) return textReply("file verified");
			return callReply("read", { path: "gated.txt" });
		},
		{ permissionGates: true },
	);
	try {
		await writeFile(join(app.cwd, "gated.txt"), "only after approval");
		await writeFile(join(app.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "ask" } }));
		const { sessionId } = await app.create();
		const goal = () => app.backend.getSessionBaseline(sessionId).goal;
		await app.backend.prompt(sessionId, "Read gated.txt");
		await vi.waitFor(() => expect(app.backend.getPendingInteractions().permissions).toHaveLength(1));
		const pending = required(app.backend.getPendingInteractions().permissions[0]);
		const start = Date.now();
		const clock = vi.spyOn(Date, "now").mockReturnValue(start);
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Verify the contents" });
		expect(goal()?.phase).toBe("approval");
		expect(goal()?.runningSince).toBeUndefined();
		expect(app.backend.getPendingInteractions().permissions[0]?.id).toBe(pending.id);
		expect(JSON.stringify(app.requests)).not.toContain("only after approval");
		clock.mockReturnValue(start + 90000);
		app.backend.respondPermission(pending.id, "allow");
		await vi.waitFor(() => expect(goal()?.status).toBe("completed"));
		expect(goal()?.elapsedMs).toBe(0);
		expect(JSON.stringify(app.requests.at(-1)?.messages)).toContain("only after approval");
	} finally {
		await app.close();
	}
});

it("requires a stop before archive and never resumes from unarchived history", async () => {
	const hold = latch();
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-review]")) await hold.promise;
		return textReply("saved");
	});
	try {
		await app.trustProject();
		const { sessionId, sessionFile } = await app.create();
		const input = { sessionId, sessionFile: required(sessionFile), expectedRevision: 0 };
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check archive" });
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.phase).toBe("reviewing"));
		await expect(app.backend.archiveSession(input)).rejects.toThrow(/busy/i);
		await app.backend.abort(sessionId);
		hold.resolve();
		const archived = await app.backend.archiveSession(input);
		expect(archived.archived).toBe(true);
		const result = await app.backend.unarchiveSession({ ...input, expectedRevision: archived.revision });
		expect(result.archived).toBe(false);
		await app.backend.openSession(input.sessionFile);
		expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("paused");
		expect(app.requests).toHaveLength(2);
	} finally {
		hold.resolve();
		await app.close();
	}
});

it("withdraws a goal superseded while its clarification was still pending", async () => {
	const pending = latch(),
		release = latch();
	let summaries = 0;
	const app = await workflow(async (context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) {
			if (!summaries++) {
				pending.resolve();
				await release.promise;
				return textReply("Obsolete clarification");
			}
			return textReply("Only check B");
		}
		if (context.systemPrompt?.includes("[percho:goal-review]"))
			return textReply(JSON.stringify({ status: "complete", reason: "B checked" }));
		return textReply("Done");
	});
	try {
		const { sessionId } = await app.create();
		await app.run(sessionId, "We have two options.");
		const started = latch();
		const off = app.backend.onEvent((id, event) => {
			if (id !== sessionId || event.type !== "agent_start") return;
			off();
			started.resolve();
		});
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Perform A" });
		await Promise.all([pending.promise, started.promise]);
		const goal = () => app.backend.getSessionBaseline(sessionId).goal;
		await app.backend.setSessionGoal({
			sessionId,
			action: "update",
			text: "Check B",
			goalId: required(goal()).id,
		});
		release.resolve();
		await vi.waitFor(() => expect(goal()?.status).toBe("completed"));
		expect(goal()?.text).toBe("Check B");
		const work = app.requests.slice(1).filter((req) => !req.systemPrompt?.startsWith("[percho:goal-"));
		const beforeReplacement = work.filter((req) => !JSON.stringify(req.messages).includes("Check B"));
		expect(JSON.stringify(beforeReplacement)).not.toContain("Perform A");
		expect(JSON.stringify(work)).not.toContain("Obsolete clarification");
		expect(work.filter((req) => JSON.stringify(req.messages).includes("Only check B"))).toHaveLength(1);
	} finally {
		release.resolve();
		await app.close();
	}
});

it("does not append a conflicting pause when an acknowledgement is lost after saving completion", async () => {
	const app = await workflow((context) =>
		textReply(
			context.systemPrompt?.includes("[percho:goal-review]")
				? JSON.stringify({ status: "complete", reason: "verified" })
				: "done",
		),
	);
	try {
		const { sessionId, sessionFile } = await app.create();
		const append = SessionManager.prototype.appendCustomEntry;
		const statuses: string[] = [];
		vi.spyOn(SessionManager.prototype, "appendCustomEntry").mockImplementation(function (
			this: SessionManager,
			...args: Parameters<typeof append>
		) {
			const id = append.apply(this, args);
			if (args[0] === "percho.goal") {
				const { goal } = args[1] as { goal: { status: string } };
				statuses.push(goal.status);
				if (goal.status === "completed") throw new Error("write receipt unavailable");
			}
			return id;
		});
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Finish" });
		await vi.waitFor(() => expect(statuses).toContain("completed"));
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("paused"));
		expect(statuses.at(-1)).toBe("completed");
		expect(app.backend.getSessionBaseline(sessionId).goal?.failure).toBe("storage");
		await expect.poll(() => app.backend.closeSession(sessionId)).toEqual({ closed: true });
		await app.backend.openSession(required(sessionFile));
		expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed");
		expect(app.requests).toHaveLength(2);
	} finally {
		await app.close();
	}
});

it("accepts a goal at the exact settlement of unrelated work without judging it early", async () => {
	const app = await workflow((context) => {
		if (context.systemPrompt?.includes("[percho:goal-summary]")) return textReply("Check the latest CI");
		if (context.systemPrompt?.includes("[percho:goal-review]"))
			return textReply(JSON.stringify({ status: "complete", reason: "verified" }));
		return textReply("done");
	});
	try {
		const { sessionId } = await app.create();
		const accepted = Promise.withResolvers<void>();
		const off = app.backend.onEvent((id, event) => {
			if (id !== sessionId || event.type !== "agent_settled") return;
			off();
			void app.backend
				.setSessionGoal({ sessionId, action: "start", text: "Check CI" })
				.then(accepted.resolve, accepted.reject);
		});
		await app.backend.prompt(sessionId, "unrelated task");
		await accepted.promise;
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed"));
		expect(app.requests.map((r) => r.systemPrompt?.match(/^\[percho:goal-(\w+)\]/)?.[1] ?? "work")).toEqual([
			"work",
			"summary",
			"work",
			"review",
		]);
		expect(JSON.stringify(app.requests[2]?.messages)).toContain("Check CI");
	} finally {
		await app.close();
	}
});

it("pauses an exhausted execution error without making a review request", async () => {
	const app = await workflow(() => ({
		...textReply(""),
		stopReason: "error",
		errorMessage: "Execution fixture failed",
	}));
	try {
		const { sessionId } = await app.create();
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Verify the build" });
		await vi.waitFor(() =>
			expect(app.backend.getSessionBaseline(sessionId).goal).toMatchObject({
				status: "paused",
				pauseReason: "error",
				failure: "execution",
			}),
		);
		expect(app.requests).toHaveLength(1);
	} finally {
		await app.close();
	}
});

it.each(["pause", "clear"] as const)(
	"does not replay an undelivered goal after %s during summary",
	async (action) => {
		const hold = latch();
		const app = await workflow(async (context) => {
			if (context.systemPrompt?.includes("[percho:goal-summary]")) await hold.promise;
			return textReply("ok");
		});
		try {
			const { sessionId } = await app.create();
			await app.run(sessionId, "Discuss options");
			const started = latch();
			const off = app.backend.onEvent((id, event) => {
				if (id !== sessionId || event.type !== "agent_start") return;
				off();
				started.resolve();
			});
			await app.backend.setSessionGoal({ sessionId, action: "start", text: "Deploy now" });
			await started.promise;
			const baseline = () => app.backend.getSessionBaseline(sessionId);
			await app.backend.prompt(sessionId, "Unrelated question");
			await app.backend.setSessionGoal({ sessionId, action, goalId: required(baseline().goal).id });
			hold.resolve();
			expect(baseline().transcript.pendingMessages?.map((m) => m.text)).toEqual(["Unrelated question"]);
			await app.run(sessionId, "Only discuss");
			const sent = JSON.stringify(app.requests.at(-1)?.messages);
			expect(sent).toContain("Unrelated question");
			expect(sent).not.toContain("Deploy now");
			expect(app.requests).toHaveLength(3);
		} finally {
			hold.resolve();
			await app.close();
		}
	},
);

it("finishes verification after a correction is withdrawn before an interrupted review returns", async () => {
	const entered = latch(),
		release = latch();
	let reviews = 0;
	const app = await workflow(
		async (context) => {
			if (!context.systemPrompt?.includes("[percho:goal-review]")) return textReply("checked");
			if (++reviews === 1) {
				entered.resolve();
				await release.promise;
			}
			return textReply(JSON.stringify({ status: "complete", reason: "ok" }));
		},
		{ abortResponse: release.promise },
	);
	try {
		const { sessionId } = await app.create();
		const baseline = () => app.backend.getSessionBaseline(sessionId);
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check A" });
		await entered.promise;
		await app.backend.prompt(sessionId, "Check B");
		await app.backend.queueAction({
			sessionId,
			itemId: required(baseline().transcript.pendingMessages?.[0]).id,
			action: "delete",
		});
		release.resolve();
		await vi.waitFor(() => expect(baseline().goal?.status).not.toBe("active"));
		expect(baseline().goal?.status).toBe("completed");
		expect(app.requests.filter((r) => !r.systemPrompt?.includes("[percho:goal-review]"))).toHaveLength(1);
		expect(JSON.stringify(app.requests)).not.toContain("Check B");
	} finally {
		release.resolve();
		await app.close();
	}
});

it("accepts a goal during an asynchronous settlement hook", async () => {
	const app = await workflow((context) =>
		textReply(
			context.systemPrompt?.includes("[percho:goal-review]")
				? JSON.stringify({ status: "complete", reason: "ok" })
				: "checked",
		),
	);
	try {
		await mkdir(join(app.agentDir, "extensions"));
		await writeFile(
			join(app.agentDir, "extensions", "settle.ts"),
			`export default function(pi){let once=true;pi.on("agent_settled",async(_e,ctx)=>{if(once){once=false;await ctx.ui.confirm("Hold","Finish settling?")}})}`,
		);
		const { sessionId } = await app.create();
		await app.backend.prompt(sessionId, "First task");
		await vi.waitFor(() => expect(app.backend.getPendingInteractions().dialogs).toHaveLength(1));
		const dialog = required(app.backend.getPendingInteractions().dialogs[0]);
		const admission = app.backend.setSessionGoal({ sessionId, action: "start", text: "Second task" }).then(
			() => null,
			(e) => e,
		);
		await new Promise((resolve) => setImmediate(resolve));
		app.backend.respondExtensionDialog(dialog.id, { confirmed: true });
		expect(await admission).toBeNull();
		await vi.waitFor(() => expect(app.backend.getSessionBaseline(sessionId).goal?.status).toBe("completed"));
		expect(app.requests).toHaveLength(4);
	} finally {
		await app.close();
	}
});

it("does not announce a past completion again when recalling subsequent chat", async () => {
	const app = await workflow((ctx) =>
		textReply(
			ctx.systemPrompt?.includes("[percho:goal-review]")
				? JSON.stringify({ status: "complete", reason: "ok" })
				: "done",
		),
	);
	try {
		const { sessionId } = await app.create();
		const completions: string[] = [];
		app.backend.onEvent((id, event) => {
			if (id === sessionId && event.type === "goal_update" && event.goal?.status === "completed")
				completions.push(event.goal.id);
		});
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Check CI" });
		await vi.waitFor(() => expect(completions).toHaveLength(1));
		await app.run(sessionId, "Now discuss");
		await app.backend.recallMessage(sessionId, { text: "Now discuss" });
		expect(completions).toHaveLength(1);
		expect(
			app.backend
				.getSessionBaseline(sessionId)
				.transcript.messages.filter((m) => m.kind === "system" && m.goalCompleted),
		).toHaveLength(1);
	} finally {
		await app.close();
	}
});

it("persists a first goal stopped before any reply without leaving an input queued", async () => {
	const app = await workflow(() => textReply("ok"));
	try {
		const { sessionId, sessionFile } = await app.create();
		await app.backend.setSessionGoal({ sessionId, action: "start", text: "Do not replay" });
		await app.backend.abort(sessionId);
		const baseline = () => app.backend.getSessionBaseline(sessionId);
		expect(baseline().transcript.pendingMessages).toEqual([]);
		expect(app.requests).toHaveLength(0);
		await expect.poll(() => app.backend.closeSession(sessionId)).toEqual({ closed: true });
		await app.backend.openSession(required(sessionFile));
		expect(baseline().goal).toMatchObject({ status: "paused", text: "Do not replay" });
		expect(baseline().meta.name).toBe("Do not replay");
		expect(baseline().transcript.messages.filter((m) => m.kind === "user")).toEqual([]);
		await app.run(sessionId, "Discuss only");
		expect(JSON.stringify(app.requests.at(-1)?.messages)).not.toContain("Do not replay");
	} finally {
		await app.close();
	}
});
