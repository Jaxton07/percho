import { existsSync } from "node:fs";
import {
	type EnvironmentRef,
	IpcChannels,
	type ScheduleRun,
	type SessionEventEnvelope,
	type SessionMeta,
	type TaskNotificationClick,
} from "@percho/shared";
import { app, BrowserWindow, type IpcMainInvokeEvent } from "electron";
import { nativeNotifications } from "./native-notifications";
import { TaskNotificationObserver } from "./task-notification-observer";
import { windowLifecycle } from "./window-lifecycle";

const getWindow = () => BrowserWindow.getAllWindows().find((window) => !window.isDestroyed());
const isBackground = () => {
	if (windowLifecycle.isQuitting) return false;
	const window = getWindow();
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
		if (windowLifecycle.isQuitting) return;
		const window = getWindow();
		if (!window) return;
		if (window.isMinimized()) window.restore();
		window.show();
		window.focus();
	},
	(click) => {
		if (!windowLifecycle.isQuitting) getWindow()?.webContents.send(IpcChannels.TaskNotificationClick, click);
	},
);
export const taskNotificationObserver = new TaskNotificationObserver({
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
	const kinds = { done: "completed", failed: "failed", unknown: "unknown" } as const;
	if (status !== "done" && status !== "failed" && status !== "unknown") return;
	const eligible = () => taskEnabled() && nativeNotifications.enabled && isBackground();
	if (!eligible()) return;
	return async () => {
		if (!eligible()) return;
		await nativeNotifications.ready;
		if (!eligible()) return;
		await nativeNotifications.send(kinds[status], () =>
			// Use history's access checks and fallback even if the result no longer has a session.
			taskNotificationNavigation.click({ planId, runId }, () => true),
		);
	};
}
export function setTaskNotificationNavigationReady(
	{ ready }: { ready: boolean },
	event?: IpcMainInvokeEvent,
) {
	const window = getWindow();
	if (
		!window ||
		!event ||
		event.sender !== window.webContents ||
		event.senderFrame !== event.sender.mainFrame ||
		typeof ready !== "boolean"
	)
		throw new Error("Invalid notification navigation source");
	taskNotificationNavigation.setReady(ready);
}
export function initializeTaskNotifications() {
	app.once("before-quit", () => {
		taskNotificationObserver.stop();
		taskNotificationNavigation.clear();
	});
}
