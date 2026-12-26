import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "zustand/vanilla";
import {
	type VoiceCue,
	watchVoiceAlerts,
} from "../../../../resources/ui-plugins/builtin/voice-alerts/src/reminders";

type Transcript = {
	agentActive?: boolean;
	compacting?: boolean;
	subagents?: { status: string }[];
	subagentReportPending?: boolean;
	goal?: { status: string; phase?: string };
	pendingPermissions?: { id: string }[];
	pendingDialogs?: { id: string }[];
};

function setup(initial: Record<string, Transcript> = {}, open: string[] = []) {
	const transcripts = createStore<{ bySession: Record<string, Transcript> }>(() => ({ bySession: initial }));
	const sessions = createStore<{ sessions: { sessionId: string }[] }>(() => ({
		sessions: open.map((sessionId) => ({ sessionId })),
	}));
	const play = vi.fn<(cue: VoiceCue) => void>();
	const pendingChecks = new Map<VoiceCue, () => boolean>();
	const cancelCompletion = vi.fn();
	const listeners = new Set<Parameters<Parameters<typeof watchVoiceAlerts>[0]["subscribeOutcome"]>[0]>();
	const stop = watchVoiceAlerts({
		transcripts,
		sessions,
		play: (cue, stillPending) => {
			if (stillPending) pendingChecks.set(cue, stillPending);
			play(cue);
		},
		cancelCompletion,
		subscribeOutcome: (listener) => {
			listeners.add(listener);
			return () => listeners.delete(listener);
		},
	});
	const outcome = (
		status: "completed" | "failed",
		sessionId?: string,
		source: "session" | "scheduled" = "session",
	) => {
		for (const listener of listeners) listener({ source, status, sessionId });
	};
	const update = (id: string, patch: Transcript) =>
		transcripts.setState((state) => ({
			bySession: { ...state.bySession, [id]: { ...state.bySession[id], ...patch } },
		}));
	return { transcripts, sessions, play, pendingChecks, cancelCompletion, stop, update, outcome };
}

describe("voice alerts", () => {
	beforeEach(() => vi.useFakeTimers());
	afterEach(() => vi.useRealTimers());

	it("baselines existing requests without repeating them on unrelated writes", () => {
		const { update, play, stop } = setup({ a: { pendingDialogs: [{ id: "old" }] } });
		update("b", { agentActive: true });
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		stop();
	});

	it.each([
		["pendingPermissions", "approval"],
		["pendingDialogs", "question"],
	] as const)("plays %s for a request in an unopened session after 1500ms", (field, cue) => {
		const { update, play, stop } = setup({}, ["open"]);
		update("unopened", { [field]: [{ id: "new" }] });
		vi.advanceTimersByTime(1499);
		expect(play).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(play).toHaveBeenCalledOnce();
		expect(play).toHaveBeenCalledWith(cue);
		stop();
	});

	it("does not postpone pending reminders on unrelated writes or running work", () => {
		const { update, play, stop } = setup({ running: { agentActive: true } }, ["running"]);
		update("background", { pendingDialogs: [{ id: "q" }] });
		vi.advanceTimersByTime(1000);
		update("running", { compacting: true });
		vi.advanceTimersByTime(500);
		expect(play).toHaveBeenCalledExactlyOnceWith("question");
		stop();
	});

	it("cancels a request removed before the deadline", () => {
		const { update, play, stop } = setup();
		update("a", { pendingPermissions: [{ id: "p" }] });
		vi.advanceTimersByTime(1000);
		update("a", { pendingPermissions: [] });
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		stop();
	});

	it("detects a replacement request even when the count is unchanged", () => {
		const { update, play, stop } = setup({ a: { pendingDialogs: [{ id: "old" }] } });
		update("a", { pendingDialogs: [{ id: "new" }] });
		vi.advanceTimersByTime(1500);
		expect(play).toHaveBeenCalledExactlyOnceWith("question");
		update("b", { agentActive: true });
		vi.advanceTimersByTime(1500);
		expect(play).toHaveBeenCalledOnce();
		stop();
	});

	it("keeps approval and question cues distinct in one batch and drops a withdrawn queued cue", () => {
		const { update, play, pendingChecks, stop } = setup();
		update("a", { pendingDialogs: [{ id: "q" }] });
		vi.advanceTimersByTime(500);
		update("b", { pendingPermissions: [{ id: "p1" }, { id: "p2" }] });
		vi.advanceTimersByTime(2000);
		expect(play.mock.calls).toEqual([["approval"], ["question"]]);
		expect(pendingChecks.get("approval")?.()).toBe(true);
		expect(pendingChecks.get("question")?.()).toBe(true);
		update("a", { pendingDialogs: [] });
		update("b", { pendingPermissions: [{ id: "p2" }] });
		vi.advanceTimersByTime(2000);
		expect(pendingChecks.get("question")?.()).toBe(false);
		expect(pendingChecks.get("approval")?.()).toBe(true);
		expect(play).toHaveBeenCalledTimes(2);
		stop();
	});

	it("waits until all open sessions have been quiet for five seconds", () => {
		const { update, play, stop, outcome } = setup({ a: { agentActive: true }, b: { compacting: true } }, [
			"a",
			"b",
		]);
		update("a", { agentActive: false });
		outcome("completed", "a");
		vi.advanceTimersByTime(5000);
		expect(play).not.toHaveBeenCalled();
		update("b", { compacting: false });
		vi.advanceTimersByTime(4999);
		expect(play).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(play).toHaveBeenCalledExactlyOnceWith("done");
		stop();
	});

	it("waits for the parent's final reply, not the delegation, another chat, or the child's terminal status", () => {
		const { update, play, stop, outcome } = setup({ parent: { subagents: [{ status: "running" }] } }, [
			"parent",
			"other",
		]);
		outcome("completed", "parent");
		outcome("completed", "other");
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();

		update("parent", { subagents: [{ status: "done" }], subagentReportPending: true });
		outcome("completed", "other");
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();

		update("parent", { agentActive: true, subagentReportPending: false });
		update("parent", { agentActive: false });
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		outcome("completed", "parent");
		vi.advanceTimersByTime(5000);
		expect(play).toHaveBeenCalledExactlyOnceWith("done");
		stop();
	});

	it("withdraws a queued ordinary completion if new automatic work starts before audio playback", () => {
		const { play, update, outcome, cancelCompletion, stop } = setup({}, ["chat"]);
		outcome("completed", "chat");
		vi.advanceTimersByTime(5000);
		expect(play).toHaveBeenCalledExactlyOnceWith("done");
		expect(cancelCompletion).not.toHaveBeenCalled();
		update("chat", { subagents: [{ status: "starting" }] });
		expect(cancelCompletion).toHaveBeenCalledOnce();
		stop();
	});

	it.each([undefined, "working", "reviewing", "waiting"])(
		"does not play a normal completion cue while a Goal is active (%s)",
		(phase) => {
			const { update, play, stop, outcome } = setup({ goal: { goal: { status: "active", phase } } }, [
				"goal",
				"other",
			]);
			outcome("completed", "other");
			vi.advanceTimersByTime(6000);
			expect(play).not.toHaveBeenCalled();
			update("goal", { goal: { status: "completed" } });
			vi.advanceTimersByTime(6000);
			expect(play).not.toHaveBeenCalled();
			outcome("completed", "goal");
			vi.advanceTimersByTime(5000);
			expect(play).toHaveBeenCalledExactlyOnceWith("done");
			stop();
		},
	);

	it("keeps child approval and Goal questions audible without inventing a success while waiting or after a pause", () => {
		const { update, play, stop, outcome } = setup({ parent: { subagents: [{ status: "running" }] } }, [
			"parent",
		]);
		outcome("completed", "parent");
		update("parent", { subagents: [{ status: "waiting" }] });
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		update("child", { pendingPermissions: [{ id: "permission" }] });
		vi.advanceTimersByTime(1500);
		expect(play).toHaveBeenCalledExactlyOnceWith("approval");
		update("child", { pendingPermissions: [] });
		update("parent", {
			subagents: [{ status: "aborted" }],
			goal: { status: "active", phase: "question" },
			pendingDialogs: [{ id: "question" }],
		});
		vi.advanceTimersByTime(1500);
		expect(play.mock.calls).toEqual([["approval"], ["question"]]);
		update("parent", { goal: { status: "paused" }, pendingDialogs: [] });
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledTimes(2);
		stop();
	});

	it("does not count work in unopened sessions as completion", () => {
		const { update, play, stop, outcome } = setup({ background: { agentActive: true } }, ["open"]);
		update("background", { agentActive: false });
		outcome("completed", "background");
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		stop();
	});

	it("batches scheduled completions even if their chats are closed and an unrelated chat is streaming", () => {
		const { update, play, stop, outcome } = setup(
			{ open: { agentActive: true, subagents: [{ status: "running" }] } },
			["open"],
		);
		outcome("completed", "background-a", "scheduled");
		vi.advanceTimersByTime(1000);
		outcome("completed", "background-b", "scheduled");
		update("open", { compacting: true });
		vi.advanceTimersByTime(499);
		expect(play).not.toHaveBeenCalled();
		vi.advanceTimersByTime(1);
		expect(play).toHaveBeenCalledExactlyOnceWith("scheduledDone");
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledOnce();
		stop();
	});

	it("does not also arm the all-quiet completion cue for an open scheduled chat", () => {
		const { update, play, stop, outcome } = setup({ schedule: { agentActive: true } }, ["schedule"]);
		outcome("completed", "schedule", "scheduled");
		vi.advanceTimersByTime(1500);
		expect(play).toHaveBeenCalledExactlyOnceWith("scheduledDone");
		update("schedule", { agentActive: false });
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledOnce();
		stop();
	});

	it("does not announce completion while an open session has a pending request", () => {
		const { update, play, stop } = setup({ a: { agentActive: true } }, ["a"]);
		update("a", { agentActive: false, pendingDialogs: [{ id: "q" }] });
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledExactlyOnceWith("question");
		stop();
	});

	it("does not mistake an aborted or unconfirmed idle transition for success", () => {
		const { update, play, stop } = setup({ open: { agentActive: true } }, ["open"]);
		update("open", { agentActive: false });
		vi.advanceTimersByTime(6000);
		expect(play).not.toHaveBeenCalled();
		stop();
	});

	it("announces confirmed failures even for unopened jobs while another chat streams", () => {
		const { play, stop, outcome } = setup({ open: { agentActive: true } }, ["open"]);
		outcome("failed", "unopened");
		outcome("failed", undefined, "scheduled"); // Dispatch can fail before it creates a session.
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledExactlyOnceWith("failed");
		stop();
	});

	it("keeps a confirmed ordinary completion when an unrelated scheduled run fails", () => {
		const { play, stop, outcome } = setup({ open: {} }, ["open"]);
		outcome("completed", "open");
		outcome("failed", undefined, "scheduled");
		vi.advanceTimersByTime(5000);
		expect(play.mock.calls).toEqual([["failed"], ["done"]]);
		stop();
	});

	it("does not play a completion announcement for a failed open chat", () => {
		const { update, play, stop, outcome } = setup({ open: { agentActive: true } }, ["open"]);
		update("open", { agentActive: false });
		outcome("failed", "open");
		vi.advanceTimersByTime(6000);
		expect(play).toHaveBeenCalledExactlyOnceWith("failed");
		stop();
	});

	it("stops pending timers and subscriptions when disabled", () => {
		const { update, play, stop, outcome } = setup({ a: { agentActive: true } }, ["a"]);
		update("a", { agentActive: false });
		outcome("failed", "a");
		outcome("completed", "scheduled", "scheduled");
		update("b", { pendingPermissions: [{ id: "p" }] });
		stop();
		update("c", { pendingDialogs: [{ id: "q" }] });
		outcome("failed", "c");
		vi.advanceTimersByTime(10000);
		expect(play).not.toHaveBeenCalled();
	});
});
