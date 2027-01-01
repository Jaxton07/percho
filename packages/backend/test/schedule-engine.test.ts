import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
	MEMORY_PLAN_ID,
	type ScheduleChange,
	type ScheduleDraft,
	type ScheduledPlan,
	type ScheduleRun,
	type ScheduleSession,
	SESSION_CHANNELS,
} from "@percho/shared";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { ScheduleEngine } from "../src/schedule/engine";

import { scheduleInstance } from "./helpers/schedule-instance";

const morning = Date.UTC(2026, 0, 1, 8);
let now: number;
let dir: string;
let cwd: string;
let engines: ScheduleEngine[];
let sent: [ScheduledPlan, ScheduleRun][];

beforeEach(() => {
	now = morning;
	dir = scheduleInstance();
	cwd = join(dir, "project");
	mkdirSync(cwd);
	engines = [];
	sent = [];
});

afterEach(async () => {
	for (const engine of engines) await engine.stop();
	rmSync(dir, { recursive: true, force: true });
});

function engine(overrides: Partial<ConstructorParameters<typeof ScheduleEngine>[0]> = {}) {
	const instance = new ScheduleEngine({
		dir,
		now: () => now,
		dispatch: async (plan, run) => {
			sent.push([plan, run]);
		},
		validate: async () => {},
		revokePermissions: async () => {},
		changed: () => {},
		finished: () => {},
		...overrides,
	});
	engines.push(instance);
	return instance;
}

test("failed run review persists and only clears the matching run", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	await task.command({ action: "run", planId: plan.id });
	const first = sent[sent.length - 1][1];
	await task.patchRun(first.id, { status: "failed" });
	await task.command({ action: "run", planId: plan.id });
	const second = sent[sent.length - 1][1];
	await task.patchRun(second.id, { status: "failed" });
	await task.command({ action: "run", planId: plan.id });
	const success = sent[sent.length - 1][1];
	await task.patchRun(success.id, { status: "done" });
	await task.stop();

	const reopened = engine();
	await reopened.start();
	expect(reopened.snapshot().runs.map((run) => run.needsReview)).toEqual([true, true, undefined]);
	await reopened.command({ action: "reviewFailure", planId: "wrong", runId: first.id });
	await reopened.command({ action: "reviewFailure", planId: plan.id, runId: first.id });
	await reopened.command({ action: "reviewFailure", planId: plan.id, runId: first.id });
	await reopened.patchRun(first.id, { status: "failed" });
	expect(reopened.snapshot().runs.map((run) => run.needsReview)).toEqual([undefined, true, undefined]);
	await reopened.stop();
	const final = engine();
	await final.start();
	expect(final.snapshot().runs.map((run) => run.needsReview)).toEqual([undefined, true, undefined]);
});

test("recovery flags newly verified failures without backfilling old failures", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	await task.command({ action: "run", planId: plan.id });
	const old = sent[sent.length - 1][1];
	await task.patchRun(old.id, { status: "failed" });
	await task.command({ action: "run", planId: plan.id });
	const pending = sent[sent.length - 1][1];
	await task.stop();
	const path = join(dir, "scheduled-tasks.json");
	const file = JSON.parse(readFileSync(path, "utf8"));
	delete file.runs.find((run: ScheduleRun) => run.id === old.id).needsReview;
	writeFileSync(path, JSON.stringify(file));
	const reopened = engine({ recover: async () => ({ status: "failed" }) });
	await reopened.start();
	expect(reopened.snapshot().runs.find((run) => run.id === old.id)?.needsReview).toBeUndefined();
	expect(reopened.snapshot().runs.find((run) => run.id === pending.id)?.needsReview).toBe(true);
});

test("startup rejects a persisted claim with no run, without attempting recovery or delivery", async () => {
	const first = engine();
	await first.start();
	const {
		plans: [plan],
	} = await first.command({ action: "save", draft: draft() });
	first.suspend();
	await first.command({ action: "run", planId: plan.id });
	await first.stop();

	const path = join(dir, "scheduled-tasks.json");
	const file = JSON.parse(readFileSync(path, "utf8"));
	file.runs = [];
	const invalid = JSON.stringify(file);
	writeFileSync(path, invalid);
	const validate = vi.fn(async () => {
		reopened.suspend();
	});
	const reopened = engine({ validate });
	await expect(reopened.start()).rejects.toThrow();
	expect(validate).not.toHaveBeenCalled();
	expect(sent).toHaveLength(0);
	expect(readFileSync(path, "utf8")).toBe(invalid);
});

test("a session being prepared cannot be restored from a forged on-disk marker", async () => {
	const task = engine();
	await task.start();
	await task.command({ action: "save", draft: draft() });
	await task.stop();
	const path = join(dir, "scheduled-tasks.json");
	const file = JSON.parse(readFileSync(path, "utf8"));
	file.plans[0].target = {
		sessionId: "other",
		sessionFile: join(dir, "other.jsonl"),
		preparingRunId: "forged",
	};
	writeFileSync(path, JSON.stringify(file));
	await expect(engine().start()).rejects.toThrow();
});

test("an external valid edit invalidates the scheduler instead of being overwritten or dispatched", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const path = join(dir, "scheduled-tasks.json");
	const file = JSON.parse(readFileSync(path, "utf8"));
	file.plans[0].name = "Changed outside the scheduler";
	const external = JSON.stringify(file);
	writeFileSync(path, external);

	await expect(task.command({ action: "run", planId: plan.id })).rejects.toThrow();
	now = Date.UTC(2026, 0, 1, 9);
	await expect(task.resume()).rejects.toThrow();
	expect(() => task.querySnapshot()).toThrow(/changed outside the scheduler/);
	expect(task.snapshot().runs).toHaveLength(0);
	expect(sent).toHaveLength(0);
	expect(readFileSync(path, "utf8")).toBe(external);
});

test("external changes during a claimed run's validation prevent handoff and are not retried", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const validate = vi.fn(async () => {});
	const task = engine({ validate });
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	validate.mockImplementationOnce(async () => {
		entered.resolve();
		await release.promise;
	});
	const run = task.command({ action: "run", planId: plan.id });
	await entered.promise;
	const path = join(dir, "scheduled-tasks.json");
	const file = JSON.parse(readFileSync(path, "utf8"));
	file.plans[0].name = "Changed after claim";
	const external = JSON.stringify(file);
	writeFileSync(path, external);
	release.resolve();

	await expect(run).rejects.toThrow();
	await expect(task.resume()).rejects.toThrow();
	await task.stop();
	expect(validate).toHaveBeenCalledTimes(2);
	expect(sent).toHaveLength(0);
	expect(readFileSync(path, "utf8")).toBe(external);
});

test("a live single occurrence queues at its time and stays ended even when its run fails", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({
		action: "save",
		draft: draft({ rule: { type: "once", date: "2026-01-01", time: "09:00" } }),
	});
	expect(sent).toEqual([]);
	now = Date.UTC(2026, 0, 1, 9);
	await task.resume();
	await task.resume();
	await expect.poll(() => sent.length).toBe(1);
	expect(task.snapshot().plans[0]).toMatchObject({ id: plan.id, status: "ended" });
	expect(task.snapshot().plans[0].nextAt).toBeUndefined();
	const [, run] = sent[0];
	expect(run).toMatchObject({
		status: "queued",
		trigger: "scheduled",
		dueAt: Date.UTC(2026, 0, 1, 9),
		version: 1,
	});
	await task.patchRun(run.id, { status: "failed", summary: "Could not read CI" });
	await task.patchRun(run.id, { status: "done", summary: "Late duplicate" });
	expect(task.snapshot().runs[0]).toMatchObject({ status: "failed", summary: "Could not read CI" });
	expect(task.snapshot().plans[0].status).toBe("ended");
});

function draft(changes: Partial<ScheduleDraft> = {}): ScheduleDraft {
	return {
		prompt: "Generate a morning brief",
		cwd,
		timeZone: "UTC",
		rule: { type: "daily", time: "09:00" },
		mode: "dedicated",
		settings: { provider: "test", modelId: "test", permission: "default" },
		notify: true,
		...changes,
	};
}

function proposeChange(task: ScheduleEngine, planId: string, intent: ScheduleChange, id = "change") {
	return task.proposeChange({
		id,
		planId,
		intent,
		source: { sessionId: "source", sessionFile: join(dir, "source.jsonl") },
	});
}

test("a persisted update proposal is inert until confirmed once and ignores scheduler-only progress", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({
		action: "save",
		draft: draft({ settings: { provider: "test", modelId: "test", permission: "fullAccess" } }),
	});
	const proposal = await proposeChange(task, plan.id, {
		action: "update",
		patch: { prompt: "Check only CI" },
	});
	expect(proposal.change).toMatchObject({ planId: plan.id, before: plan, intent: { action: "update" } });
	expect(proposal.draft).toMatchObject({ prompt: "Check only CI", settings: { permission: "fullAccess" } });
	expect(task.plan(plan.id)).toEqual(plan);
	await expect(
		task.command({ action: "save", proposalId: proposal.id, draft: proposal.draft }),
	).rejects.toThrow();

	now = Date.UTC(2026, 0, 1, 9);
	await task.resume();
	await vi.waitFor(() => expect(sent).toHaveLength(1));
	const target = { sessionId: "bound", sessionFile: join(dir, "bound.jsonl") };
	await task.patchRun(sent[0][1].id, { status: "done", session: target });
	const { nextAt } = task.plan(plan.id);
	expect(nextAt).not.toBe(plan.nextAt);
	await task.stop();
	const reopened = engine();
	await reopened.start();
	const command = { action: "confirmChange", proposalId: proposal.id } as const;
	const results = await Promise.allSettled([reopened.command(command), reopened.command(command)]);
	expect(results.map((r) => r.status)).toEqual(["fulfilled", "rejected"]);
	expect(results[0]).toMatchObject({ value: { applied: { proposalId: proposal.id, planId: plan.id } } });
	expect(reopened.snapshot().applied).toBeUndefined();
	expect(reopened.snapshot().proposals).toHaveLength(0);
	expect(reopened.plan(plan.id)).toMatchObject({
		prompt: "Check only CI",
		status: "active",
		nextAt,
		target,
		version: plan.version + 1,
	});
});

test("creating from a proposal returns its exact accepted plan ID only on that command", async () => {
	const task = engine();
	await task.start();
	const source = { sessionId: "source", sessionFile: join(dir, "source.jsonl") };
	await task.propose({ id: "create", source, draft: draft() });
	const result = await task.command({ action: "save", proposalId: "create", draft: draft() });
	expect(result.applied).toEqual({ proposalId: "create", planId: result.plans[0].id });
	expect(task.snapshot().applied).toBeUndefined();
});

test("only explicit confirmed pause, resume and end apply to the targeted plan; reject never applies", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const paused = await proposeChange(task, plan.id, { action: "pause" });
	await expect(proposeChange(task, plan.id, { action: "resume" }, "invalid-resume")).rejects.toThrow();
	await task.command({ action: "reject", proposalId: paused.id });
	await expect(task.command({ action: "confirmChange", proposalId: paused.id })).rejects.toThrow();
	expect(task.plan(plan.id)).toEqual(plan);
	for (const [action, status] of [
		["pause", "paused"],
		["resume", "active"],
		["end", "ended"],
	] as const) {
		const p = await proposeChange(task, plan.id, { action });
		const confirm = { action: "confirmChange", proposalId: p.id } as const;
		expect(() => SESSION_CHANNELS.scheduleCommand.validate({ command: confirm })).not.toThrow();
		expect(() =>
			SESSION_CHANNELS.scheduleCommand.validate({ command: { ...confirm, planId: plan.id } }),
		).toThrow();
		await task.command(confirm);
		expect(task.plan(plan.id).status).toBe(status);
	}
	await expect(proposeChange(task, plan.id, { action: "end" })).rejects.toThrow();
	await task.command({ action: "delete", planId: plan.id });
	await expect(
		proposeChange(task, plan.id, { action: "update", patch: { prompt: "New" } }),
	).rejects.toThrow();
});

test("real configuration, status and problem ABA invalidate old proposals even after restart", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const update = await proposeChange(
		task,
		plan.id,
		{ action: "update", patch: { name: "Reviewed" } },
		"status-aba",
	);
	await task.command({ action: "pause", planId: plan.id });
	await task.command({ action: "resume", planId: plan.id });
	expect(task.plan(plan.id)).toMatchObject({ status: "active", version: plan.version });
	await expect(task.command({ action: "confirmChange", proposalId: update.id })).rejects.toThrow(
		"SCHEDULE:changeConflict",
	);
	const end = await proposeChange(task, plan.id, { action: "end" }, "settings-aba");
	await task.updateSettings(plan.id, { modelId: "other" });
	await task.updateSettings(plan.id, { modelId: "test" });
	await expect(task.command({ action: "confirmChange", proposalId: end.id })).rejects.toThrow(
		"SCHEDULE:changeConflict",
	);
	await task.pauseForPlan(plan.id, "problem A");
	const resume = await proposeChange(task, plan.id, { action: "resume" }, "problem-aba");
	await task.pauseForPlan(plan.id, "problem B");
	await task.pauseForPlan(plan.id, "problem A");
	await task.stop();
	const reopened = engine();
	await reopened.start();
	for (const proposal of [update, end, resume]) {
		await expect(reopened.command({ action: "confirmChange", proposalId: proposal.id })).rejects.toThrow(
			"SCHEDULE:changeConflict",
		);
	}
	expect(reopened.plan(plan.id)).toMatchObject({ status: "paused", problem: "problem A", name: plan.name });
});

test("a consumed one-time schedule cannot accept a proposal for its previous active state", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "delay", minutes: 1 } }) });
	const p = await proposeChange(task, plan.id, { action: "pause" });
	now = morning + 60_000;
	await task.resume();
	await expect(task.command({ action: "confirmChange", proposalId: p.id })).rejects.toThrow(
		"SCHEDULE:changeConflict",
	);
	expect(task.plan(plan.id).status).toBe("ended");
});

test.each(["delay", "interval"] as const)(
	"confirmation cannot silently replace an expired %s preview",
	async (type) => {
		const task = engine();
		await task.start();
		const {
			plans: [plan],
		} = await task.command({ action: "save", draft: draft({ rule: { type, minutes: 1 } }) });
		await task.command({ action: "pause", planId: plan.id });
		const p = await proposeChange(task, plan.id, { action: "resume" });
		expect(p.change?.previewNextAt).toEqual(morning + 60_000);
		now = morning + 120_000;
		await expect(task.command({ action: "confirmChange", proposalId: p.id })).rejects.toThrow(
			"SCHEDULE:changeConflict",
		);
		expect(task.plan(plan.id).status).toBe("paused");
		expect(task.snapshot().proposals).toHaveLength(1);
	},
);

test("change proposals reject extra fields, invalid patches and built-in plans", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	for (const intent of [
		{ action: "update", patch: { prompt: "ok", settings: { permission: "fullAccess" } } },
		{ action: "update", patch: { rule: { type: "daily", time: "09:00", cwd } } },
		{ action: "update", patch: { rule: { type: "daily", time: "bad" } } },
		{ action: "update", patch: { prompt: "  " } },
		{ action: "update", patch: {} },
		{ action: "pause", patch: { prompt: "ok" } },
	])
		await expect(proposeChange(task, plan.id, intent as ScheduleChange)).rejects.toThrow();
	const valid = await proposeChange(task, plan.id, { action: "pause" });
	await expect(task.propose({ ...valid, id: "create-smuggled" })).rejects.toThrow();
	await expect(proposeChange(task, MEMORY_PLAN_ID, { action: "pause" }, "built-in")).rejects.toThrow(
		/built-in/i,
	);
	expect(task.snapshot().proposals).toHaveLength(1);
});

test("confirming an update revalidates model and project path, not the old directory inode", async () => {
	const validate = vi.fn(async () => {});
	const task = engine({ validate });
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const p = await proposeChange(task, plan.id, { action: "update", patch: { prompt: "New prompt" } });
	const confirm = { action: "confirmChange", proposalId: p.id } as const;
	validate.mockRejectedValueOnce(new Error("model unavailable"));
	await expect(task.command(confirm)).rejects.toThrow("model unavailable");
	const moved = join(dir, "old-project");
	renameSync(cwd, moved);
	symlinkSync(moved, cwd, "junction");
	await expect(task.command(confirm)).rejects.toThrow("SCHEDULE:directoryChanged");
	expect(task.plan(plan.id)).toEqual(plan);
	expect(task.snapshot().proposals).toHaveLength(1);

	rmSync(cwd);
	mkdirSync(cwd);
	await task.command(confirm);
	expect(task.plan(plan.id).prompt).toBe("New prompt");
	expect(task.snapshot().proposals).toHaveLength(0);
});

test("only one scheduler can own a root, and stopping releases it", async () => {
	const first = engine();
	const second = engine();
	await first.start();
	await expect(second.start()).rejects.toThrow();
	await first.stop();
	await expect(second.start()).resolves.toBeUndefined();
});

test("a saved brief survives reopen with its next time, without opening a chat", async () => {
	const first = engine();
	await first.start();
	const {
		plans: [plan],
		runs,
	} = await first.command({ action: "save", draft: draft() });
	expect(plan).toMatchObject({
		name: "Generate a morning brief",
		status: "active",
		nextAt: Date.UTC(2026, 0, 1, 9),
	});
	expect(plan.target).toBeUndefined();
	expect(runs).toEqual([]);
	await first.stop();
	const reopened = engine();
	await reopened.start();
	expect(reopened.snapshot().plans).toEqual([plan]);
	expect(sent).toEqual([]);
});

test("manual runs are distinct, reuse the first dedicated target, and do not move the schedule", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const first = await task.command({ action: "run", planId: plan.id });
	const session = { sessionId: "dedicated", sessionFile: join(dir, "dedicated.jsonl") };
	await task.patchRun(first.runs[0].id, { session, status: "running", startedAt: now });
	await task.command({ action: "run", planId: plan.id });
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1][0].target).toEqual(session);
	expect(task.snapshot().plans[0].nextAt).toBe(plan.nextAt);
	expect(task.snapshot().runs.map((run) => run.trigger)).toEqual(["manual", "manual"]);
	expect(new Set(task.snapshot().runs.map((run) => run.id)).size).toBe(2);
});

test("editing a paused plan keeps it paused; resuming skips arrears and deletion preserves history", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "interval", minutes: 10 } }) });
	await task.command({ action: "run", planId: plan.id });
	await task.command({ action: "pause", planId: plan.id });
	now = Date.UTC(2026, 0, 1, 8, 24);
	await task.command({
		action: "save",
		planId: plan.id,
		draft: draft({ prompt: "Edited", rule: { type: "interval", minutes: 10 } }),
	});
	expect(task.snapshot().plans[0]).toMatchObject({ id: plan.id, status: "paused", name: "Edited" });
	await task.command({ action: "resume", planId: plan.id });
	expect(task.snapshot().plans[0].nextAt).toBe(Date.UTC(2026, 0, 1, 8, 30));
	await task.command({ action: "delete", planId: plan.id });
	await task.patchRun(sent[0][1].id, { status: "done" });
	now = Date.UTC(2026, 0, 1, 8, 40);
	await task.resume();
	expect(task.snapshot().plans[0].status).toBe("deleted");
	expect(task.snapshot().runs).toMatchObject([{ trigger: "manual", status: "done", version: plan.version }]);
});

test("only confirmed chat proposals can create wake-up plans, both fixed to their real source", async () => {
	const original = { sessionId: "source", sessionFile: join(dir, "source.jsonl") };
	const forged = { sessionId: "other", sessionFile: join(dir, "other.jsonl") };
	const validated: (ScheduleSession | undefined)[] = [];
	const task = engine({
		validate: async (_draft, target) => {
			validated.push(target);
		},
	});
	await task.start();
	const wake = { ...draft({ mode: "wake" }), target: forged };
	await expect(task.command({ action: "save", draft: wake })).rejects.toThrow();
	await task.propose({ id: "morning", source: original, draft: wake });
	await task.propose({ id: "evening", source: original, draft: wake });
	expect(task.snapshot().plans).toEqual([]);
	for (const proposalId of ["morning", "evening"]) {
		await task.command({ action: "save", draft: wake, proposalId });
	}
	const {
		plans: [first, second],
		proposals,
	} = task.snapshot();
	expect([first.target, second.target]).toEqual([original, original]);
	expect(first.settings).toBeUndefined();
	expect(proposals).toEqual([]);
	expect(validated).toEqual([original, original]);
	await task.command({ action: "end", planId: first.id });
	expect(task.snapshot().plans[1].status).toBe("active");
});

test("workspace configuration changes do not alter the next time or an earlier run's actual settings", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	await task.command({ action: "run", planId: plan.id });
	await task.patchRun(sent[0][1].id, { status: "running", settings: plan.settings });
	const settings = {
		provider: "another",
		modelId: "new",
		permission: "fullAccess" as const,
		thinkingLevel: "high",
	};
	await task.updateSettings(plan.id, settings);
	expect(task.snapshot().plans[0]).toMatchObject({ settings, nextAt: plan.nextAt });
	expect(task.snapshot().runs[0]).toMatchObject({ settings: plan.settings });
	await task.command({ action: "run", planId: plan.id });
	expect(sent[1][0].settings).toEqual(settings);
});

test("concurrent settings changes merge independent model and permission edits", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	await Promise.all([
		task.updateSettings(plan.id, { modelId: "second" }),
		task.updateSettings(plan.id, { permission: "fullAccess" }),
	]);
	await task.updateSettings(plan.id, { thinkingLevel: "high" });
	await task.command({ action: "run", planId: plan.id });
	expect(sent[0][0].settings).toEqual({
		provider: "test",
		modelId: "second",
		permission: "fullAccess",
		thinkingLevel: "high",
	});
	expect(task.snapshot().plans[0].nextAt).toBe(plan.nextAt);
});

test("recovery settles provable results, pauses uncertain ones, and never replays either", async () => {
	const first = engine();
	await first.start();
	const {
		plans: [known],
	} = await first.command({ action: "save", draft: draft() });
	const {
		plans: [, unknown],
	} = await first.command({ action: "save", draft: draft({ prompt: "Check whether CI passed" }) });
	await first.command({ action: "run", planId: known.id });
	await first.command({ action: "run", planId: unknown.id });
	await first.stop();
	const finished = vi.fn();
	const reopened = engine({
		recover: async (run) =>
			run.planId === known.id ? { status: "done", summary: "CI returned failure" } : undefined,
		finished,
	});
	await reopened.start();
	expect(reopened.snapshot().runs).toMatchObject([
		{ planId: known.id, status: "done", summary: "CI returned failure" },
		{ planId: unknown.id, status: "unknown" },
	]);
	expect(reopened.snapshot().plans).toMatchObject([
		{ status: "active" },
		{ status: "paused", problem: expect.any(String) },
	]);
	expect(sent).toHaveLength(2);
	expect(finished).not.toHaveBeenCalled();
	await reopened.stop();
	const recoverAgain = vi.fn(async () => undefined);
	const reopenedAgain = engine({ recover: recoverAgain });
	await reopenedAgain.start();
	expect(reopenedAgain.snapshot().runs).toEqual(reopened.snapshot().runs);
	expect(recoverAgain).not.toHaveBeenCalled();
});

test("archiving a fixed target pauses its plans, not an independent fresh plan or its history", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [fixed],
	} = await task.command({ action: "save", draft: draft() });
	const {
		plans: [, fresh],
	} = await task.command({ action: "save", draft: draft({ mode: "fresh" }) });
	for (const plan of [fixed, fresh]) await task.command({ action: "run", planId: plan.id });
	const session = { sessionId: "fixed", sessionFile: join(dir, "fixed.jsonl") };
	await task.patchRun(sent[0][1].id, { status: "done", session });
	await task.patchRun(sent[1][1].id, { status: "done", session: { ...session, sessionId: "old-fresh" } });
	await task.pauseForSession("old-fresh", "Archived");
	await task.pauseForSession("fixed", "Archived");
	expect(task.snapshot().plans).toMatchObject([
		{ status: "paused", problem: "Archived", target: session },
		{ status: "active" },
	]);
	expect(task.snapshot().runs).toMatchObject([{ status: "done" }, { status: "done" }]);
});

test.each(["dedicated", "memory"] as const)(
	"a %s task still runs on time after restart with a same-path directory replacement",
	async (mode) => {
		const task = engine();
		await task.start();
		if (mode === "memory") await task.syncMemory(cwd, true);
		else await task.command({ action: "save", draft: draft({ mode }) });
		const [plan] = task.snapshot().plans;
		await task.stop();
		renameSync(cwd, join(dir, "original"));
		mkdirSync(cwd);

		const reopened = engine();
		await reopened.start();
		expect(reopened.plan(plan.id)).toEqual(plan);
		assert(plan.nextAt !== undefined);
		now = plan.nextAt;
		await reopened.resume();
		await expect.poll(() => sent.length).toBe(1);
		expect(sent[0]).toMatchObject([
			{ id: plan.id, cwd },
			{ trigger: "scheduled", dueAt: now },
		]);
	},
);

test.each(["directoryChanged", "directoryMissing"] as const)(
	"a task does not dispatch when its project path is %s",
	async (issue) => {
		const task = engine();
		await task.start();
		const {
			plans: [plan],
		} = await task.command({ action: "save", draft: draft() });
		const moved = join(dir, "original");
		renameSync(cwd, moved);
		if (issue === "directoryChanged") symlinkSync(moved, cwd, "junction");
		await task.command({ action: "run", planId: plan.id });
		expect(sent).toEqual([]);
		expect(task.plan(plan.id)).toMatchObject({ status: "paused", problem: `SCHEDULE:${issue}` });
		expect(task.snapshot().runs[0]).toMatchObject({ status: "failed", summary: `SCHEDULE:${issue}` });
	},
);

test("startup clears the obsolete directory pause for a matching path without rerunning missed slots", async () => {
	const task = engine();
	await task.start();
	await task.syncMemory(cwd, true);
	const {
		plans: [memory, manual],
	} = await task.command({ action: "save", draft: draft() });
	await task.command({ action: "pause", planId: manual.id });
	const manualPause = task.plan(manual.id);
	assert(memory.nextAt !== undefined);
	now = memory.nextAt;
	await task.resume();
	await expect.poll(() => sent.length).toBe(1);
	await task.patchRun(sent[0][1].id, { status: "done" });
	const history = task.snapshot().runs;
	await task.pauseForPlan(MEMORY_PLAN_ID, "SCHEDULE:replaced");
	await task.stop();
	renameSync(cwd, join(dir, "original"));
	mkdirSync(cwd);
	const day = 24 * 60 * 60_000;
	now += 2 * day + 60_000;

	const reopened = engine();
	await reopened.start();
	expect(reopened.plan(MEMORY_PLAN_ID)).toMatchObject({
		status: "active",
		nextAt: memory.nextAt + 3 * day,
	});
	expect(reopened.plan(MEMORY_PLAN_ID).problem).toBeUndefined();
	expect(reopened.plan(manual.id)).toEqual(manualPause);
	expect(reopened.snapshot().runs).toEqual(history);
	expect(sent).toHaveLength(1);
});

test("startup does not resume a paused plan after a failed legacy manual run", async () => {
	const validate = vi.fn(async () => {});
	const task = engine({ validate });
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	await task.command({ action: "pause", planId: plan.id });
	validate.mockRejectedValueOnce(new Error("SCHEDULE:replaced"));
	await task.command({ action: "run", planId: plan.id });
	await task.stop();

	const reopened = engine();
	await reopened.start();
	expect(reopened.plan(plan.id).status).toBe("paused");
	await reopened.command({ action: "resume", planId: plan.id });
	expect(reopened.plan(plan.id).status).toBe("active");
	expect(sent).toHaveLength(0);
});

test.each(["directoryChanged", "trustRequired"] as const)(
	"startup keeps a legacy directory pause blocked when revalidation finds %s",
	async (issue) => {
		const task = engine();
		await task.start();
		const {
			plans: [plan],
		} = await task.command({ action: "save", draft: draft() });
		await task.pauseForPlan(plan.id, "SCHEDULE:replaced");
		await task.stop();
		if (issue === "directoryChanged") {
			const moved = join(dir, "original");
			renameSync(cwd, moved);
			symlinkSync(moved, cwd, "junction");
		}
		const reopened = engine({
			validate: async () => {
				throw new Error("SCHEDULE:trustRequired");
			},
		});
		await reopened.start();
		expect(reopened.plan(plan.id)).toMatchObject({ status: "paused", problem: `SCHEDULE:${issue}` });
		expect(sent).toHaveLength(0);
	},
);

test("an awake engine dispatches at the timer deadline without a command or power event", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	try {
		const task = engine();
		await task.start();
		await task.command({ action: "save", draft: draft({ rule: { type: "delay", minutes: 1 } }) });
		now += 30_000;
		await vi.advanceTimersByTimeAsync(30_000);
		expect(sent).toHaveLength(0);
		now += 30_000;
		await vi.advanceTimersByTimeAsync(30_000);
	} finally {
		vi.useRealTimers();
	}
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0][1].dueAt).toBe(Date.UTC(2026, 0, 1, 8, 1));
});

test("waking after sleep catches up only the newest interval, records an overdue one-off as missed", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [interval],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "interval", minutes: 10 } }) });
	const {
		plans: [, single],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "delay", minutes: 10 } }) });
	task.suspend();
	now = Date.UTC(2026, 0, 1, 8, 34);
	await task.resume();
	await task.resume();
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0][1]).toMatchObject({ planId: interval.id, dueAt: Date.UTC(2026, 0, 1, 8, 30) });
	expect(task.snapshot().plans[0].nextAt).toBe(Date.UTC(2026, 0, 1, 8, 40));
	expect(task.snapshot().runs.find((run) => run.planId === single.id)).toMatchObject({
		status: "missed",
		dueAt: Date.UTC(2026, 0, 1, 8, 10),
	});
	await task.command({ action: "run", planId: single.id });
	expect(task.snapshot().runs.filter((run) => run.planId === single.id)).toMatchObject([
		{ status: "missed" },
		{ status: "queued", trigger: "manual" },
	]);
});

test("an approval wait skips due times for its own plan and does not build a backlog", async () => {
	const task = engine();
	await task.start();
	const rule = { type: "interval", minutes: 10 } as const;
	const {
		plans: [blocked],
	} = await task.command({ action: "save", draft: draft({ mode: "fresh", rule }) });
	const {
		plans: [, other],
	} = await task.command({ action: "save", draft: draft({ mode: "fresh", rule }) });
	await task.command({ action: "run", planId: blocked.id });
	const run = sent[0][1];
	await task.patchRun(run.id, { status: "approval" });
	now = Date.UTC(2026, 0, 1, 8, 20);
	await task.resume();
	await expect.poll(() => sent.length).toBe(2);
	expect(sent[1][0].id).toBe(other.id);
	now = Date.UTC(2026, 0, 1, 8, 33);
	await task.patchRun(run.id, { status: "running" });
	await task.resume();
	expect(task.snapshot().plans[0].nextAt).toBe(Date.UTC(2026, 0, 1, 8, 40));
	expect(task.snapshot().runs.filter((item) => item.planId === blocked.id)).toMatchObject([
		{ id: run.id, status: "running" },
	]);
});

test("an approval before the SDK starts a run returns to queued without replaying elapsed slots", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "interval", minutes: 10 } }) });
	await task.command({ action: "run", planId: plan.id });
	const run = sent[0][1];
	await task.patchRun(run.id, { status: "approval" });
	now = Date.UTC(2026, 0, 1, 8, 26);
	await task.patchRun(run.id, { status: "queued" });
	await task.resume();
	expect(task.snapshot().plans[0].nextAt).toBe(Date.UTC(2026, 0, 1, 8, 30));
	expect(task.snapshot().runs).toMatchObject([{ id: run.id, status: "queued" }]);
	now = Date.UTC(2026, 0, 1, 8, 30);
	await task.resume();
	await expect.poll(() => sent.length).toBe(2);
});

test("recovery stops unhanded claims for an uncertain plan without blocking unrelated work", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	const {
		plans: [, other],
	} = await task.command({ action: "save", draft: draft({ prompt: "Independent" }) });
	await task.command({ action: "run", planId: plan.id });
	task.suspend();
	await task.command({ action: "run", planId: plan.id });
	await task.command({ action: "run", planId: other.id });
	await task.stop();
	expect(sent).toHaveLength(1);

	const reopened = engine();
	await reopened.start();
	await expect.poll(() => sent.some(([item]) => item.id === other.id)).toBe(true);
	const state = reopened.snapshot();
	expect(state.plans[0].status).toBe("paused");
	expect(state.runs.map((item) => item.status)).toEqual(["unknown", "stopped", "queued"]);
	await reopened.command({ action: "resume", planId: plan.id });
	await reopened.stop();
	expect(sent.map(([item]) => item.id)).toEqual([plan.id, other.id]);
});

test("a persisted claim that never reached delivery is safe to dispatch after restart", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	let hold = false;
	const task = engine({
		validate: async () => {
			if (!hold) return;
			entered.resolve();
			await release.promise;
		},
	});
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft() });
	hold = true;
	const run = task.command({ action: "run", planId: plan.id });
	await entered.promise;
	task.suspend();
	release.resolve();
	const {
		runs: [claim],
	} = await run;
	await task.stop();
	expect(sent).toHaveLength(0);
	const reopened = engine();
	await reopened.start();
	await expect.poll(() => sent.length).toBe(1);
	expect(sent[0][1].id).toBe(claim.id);
});

test("restoring a paused schedule after a clock rewind does not reclaim its previous time", async () => {
	const task = engine();
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft({ rule: { type: "interval", minutes: 10 } }) });
	now = Date.UTC(2026, 0, 1, 8, 10);
	await task.resume();
	await expect.poll(() => sent.length).toBe(1);
	await task.patchRun(sent[0][1].id, { status: "done" });
	await task.command({ action: "pause", planId: plan.id });
	now = Date.UTC(2026, 0, 1, 8, 5);
	await task.command({ action: "resume", planId: plan.id });
	expect(task.snapshot().plans[0].nextAt).toBe(Date.UTC(2026, 0, 1, 8, 20));
	now = Date.UTC(2026, 0, 1, 8, 10);
	await task.resume();
	expect(task.snapshot().runs).toHaveLength(1);
});

test("fresh runs can be handed off concurrently in the same project", async () => {
	const entered = Promise.withResolvers<void>();
	const release = Promise.withResolvers<void>();
	const task = engine({
		dispatch: async (plan, run) => {
			sent.push([plan, run]);
			if (sent.length === 1) {
				entered.resolve();
				await release.promise;
			}
		},
	});
	await task.start();
	const {
		plans: [plan],
	} = await task.command({ action: "save", draft: draft({ mode: "fresh" }) });
	const first = task.command({ action: "run", planId: plan.id });
	try {
		await entered.promise;
		const second = task.command({ action: "run", planId: plan.id });
		await expect.poll(() => sent.length).toBe(2);
		await second;
		expect(task.snapshot().runs).toMatchObject([{ status: "queued" }, { status: "queued" }]);
	} finally {
		release.resolve();
		await first;
	}
});
