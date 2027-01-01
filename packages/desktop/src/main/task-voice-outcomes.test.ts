import { IpcChannels, type ScheduledPlan, type ScheduleRun } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { publishScheduledVoiceOutcome } from "./task-voice-outcomes";

const { sendToRenderer } = vi.hoisted(() => ({ sendToRenderer: vi.fn() }));
vi.mock("./ipc/send", () => ({ sendToRenderer }));
vi.mock("./window-lifecycle", () => ({ windowLifecycle: { isQuitting: false } }));

const plan: ScheduledPlan = {
	id: "plan",
	version: 1,
	name: "Fixture",
	prompt: "Fixture",
	status: "active",
	mode: "fresh",
	cwd: "/fixture",
	timeZone: "UTC",
	rule: { type: "interval", minutes: 60 },
	anchorAt: 1,
	notify: false,
};
const run: ScheduleRun = {
	id: "run",
	planId: plan.id,
	version: 1,
	trigger: "scheduled",
	dueAt: 1,
	status: "done",
};

beforeEach(() => sendToRenderer.mockClear());

it("publishes a scheduled completion even with per-task notifications off and no session in the result", () => {
	publishScheduledVoiceOutcome({ plan, run });
	expect(sendToRenderer).toHaveBeenCalledExactlyOnceWith(IpcChannels.TaskVoiceOutcome, {
		source: "scheduled",
		status: "completed",
		sessionId: undefined,
	});
});

it("keeps internal memory and unconfirmed scheduled results silent", () => {
	publishScheduledVoiceOutcome({ plan: { ...plan, mode: "memory" }, run });
	for (const status of ["unreported", "unknown", "stopped", "missed"] as const) {
		publishScheduledVoiceOutcome({ plan, run: { ...run, status } });
	}
	expect(sendToRenderer).not.toHaveBeenCalled();
});
