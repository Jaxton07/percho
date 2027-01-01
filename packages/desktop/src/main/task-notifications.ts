import { existsSync } from "node:fs";
import {
	type EnvironmentRef,
	IpcChannels,
	type ScheduleRun,
	type SessionEventEnvelope,
	type SessionMeta,
	type TaskNotificationClick,
} from "@percho/shared";
import { app, type IpcMainInvokeEvent } from "electron";
import { sendToWindow } from "./ipc/send";
import { nativeNotifications } from "./native-notifications";
import { PendingInteractionNotifications } from "./pending-interaction-notifications";
import { TaskNotificationObserver } from "./task-notification-observer";
import { publishTaskVoiceOutcome } from "./task-voice-outcomes";
import { windowLifecycle } from "./window-lifecycle";
import { getWorkbenchWindow, isWorkbenchMainFrame } from "./workbench-window";

const isBackground = () => {
	if (windowLifecycle.isQuitting) return false;
	const window = getWorkbenchWindow();
	return !!window && (!window.isFocused() || !window.isVisible() || window.isMinimized());
};
type NavigationTarget = NonNullable<TaskNotificationClick["target"]>;

/** Queues only a user click awaiting renderer navigation readiness, never task results. */
export class TaskNotificationNavigation {
	private ready = false;
	private pending?: { target: NavigationTarget; valid: () => boolean };
	constructor(
		private readonly restore: () => void,
		private readonly deliver: (click: TaskNotificationClick) => void,
	) {}
	click(target: NavigationTarget, valid: () => boolean) {
		this.restore();
		if (!this.ready) {
			this.pending = { target, valid };
			return;
		}
		this.deliver({ target: valid() ? target : null, queued: false });
	}
	setReady(ready: boolean) {
		this.ready = ready;
		if (!ready || !this.pending) return;
		const pending = this.pending;
		this.pending = undefined;
		this.deliver({ target: pending.valid() ? pending.target : null, queued: true });
	}
	clear() {
		this.pending = undefined;
		this.ready = false;
	}
}
export const taskNotificationNavigation = new TaskNotificationNavigation(
	() => {
		windowLifecycle.showMainWindow();
	},
	(click) => {
		const window = getWorkbenchWindow();
		if (window && !windowLifecycle.isQuitting) sendToWindow(window, IpcChannels.TaskNotificationClick, click);
	},
);
export const pendingInteractionNotifications = new PendingInteractionNotifications({
	enabled: () => nativeNotifications.enabled,
	background: isBackground,
	ready: () => nativeNotifications.ready,
	send: (target, valid) => {
		void nativeNotifications.send(target.interaction.kind === "permission" ? "approval" : "question", () =>
			taskNotificationNavigation.click(target, valid),
		);
	},
});
export const taskNotificationObserver = new TaskNotificationObserver({
	outcome: publishTaskVoiceOutcome,
	enabled: () => nativeNotifications.enabled,
	background: isBackground,
	ready: () => nativeNotifications.ready,
	send: (kind, target, valid) =>
		nativeNotifications.send(kind, () =>
			taskNotificationNavigation.click(
				target,
				() =>
					valid() &&
					(target.environment.kind !== "local" || !target.sessionFile || existsSync(target.sessionFile)),
			),
		),
});
/** Notification bugs cannot interrupt SDK event delivery or turn a successful task into an error. */
export function observeTaskNotification(
	environment: EnvironmentRef,
	payload: SessionEventEnvelope,
	getMeta: () => SessionMeta | undefined | Promise<SessionMeta | undefined>,
	scheduled = false,
) {
	try {
		taskNotificationObserver.observe(environment, payload, getMeta, scheduled);
	} catch {
		console.warn("Task notification observation unavailable");
	}
}
/** Live settlement only. Replaying a schedule snapshot never enters this path. */
export function captureScheduledRunNotification({
	planId,
	runId,
	status,
	taskEnabled,
}: {
	planId: string;
	runId: string;
	status: ScheduleRun["status"];
	taskEnabled: () => boolean;
}): (() => Promise<void>) | undefined {
	const kind = status === "done" ? "completed" : status;
	if (kind !== "completed" && kind !== "failed" && kind !== "unreported" && kind !== "unknown") return;
	const eligible = () => taskEnabled() && nativeNotifications.enabled && isBackground();
	if (!eligible()) return;
	return async () => {
		if (!eligible()) return;
		await nativeNotifications.ready;
		if (!eligible()) return;
		await nativeNotifications.send(kind, () =>
			// Use history's access checks and fallback even if the result no longer has a session.
			taskNotificationNavigation.click({ planId, runId }, () => true),
		);
	};
}
export function setTaskNotificationNavigationReady(
	{ ready }: { ready: boolean },
	event?: IpcMainInvokeEvent,
) {
	if (!isWorkbenchMainFrame(event) || typeof ready !== "boolean")
		throw new Error("Invalid notification navigation source");
	taskNotificationNavigation.setReady(ready);
}
export function initializeTaskNotifications() {
	app.once("before-quit", () => {
		pendingInteractionNotifications.clear();
		taskNotificationObserver.stop();
		taskNotificationNavigation.clear();
	});
}
