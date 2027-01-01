import {
	type EnvironmentRef,
	environmentEntityKey,
	IpcChannels,
	type ScheduledPlan,
	type ScheduleRun,
	type TaskVoiceOutcome,
} from "@percho/shared";
import { sendToRenderer } from "./ipc/send";
import { windowLifecycle } from "./window-lifecycle";

/** Live outcome only; the renderer decides whether an enabled audio consumer wants it. */
function publish(outcome: TaskVoiceOutcome): void {
	if (!windowLifecycle.isQuitting) sendToRenderer(IpcChannels.TaskVoiceOutcome, outcome);
}

export function publishTaskVoiceOutcome(
	status: TaskVoiceOutcome["status"],
	environment: EnvironmentRef,
	sessionId: string,
): void {
	publish({ source: "session", status, sessionId: environmentEntityKey(environment, sessionId) });
}

export function publishScheduledVoiceOutcome({ plan, run }: { plan: ScheduledPlan; run: ScheduleRun }): void {
	if (plan.mode === "memory" || (run.status !== "done" && run.status !== "failed")) return;
	publish({
		source: "scheduled",
		status: run.status === "done" ? "completed" : "failed",
		sessionId: run.session?.sessionId,
	});
}
