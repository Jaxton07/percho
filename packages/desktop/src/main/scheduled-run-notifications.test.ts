import { EventEmitter } from "node:events";
import {
	IpcChannels,
	LOCAL_ENVIRONMENT,
	type ScheduleRun,
	type SessionEvent,
	type SessionMeta,
} from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({
	show: vi.fn<(body: string, click: () => void) => void>(),
	deliver: vi.fn(),
	focus: vi.fn(),
	isFocused: false,
}));
vi.mock("electron", () => ({
	app: { isPackaged: false },
	BrowserWindow: {
		getAllWindows: () => [
			{
				isDestroyed: () => false,
				isFocused: () => desktop.isFocused,
				isMinimized: () => false,
				isVisible: () => true,
				show: () => {},
				focus: desktop.focus,
				webContents: { send: desktop.deliver },
			},
		],
	},
	Notification: class extends EventEmitter {
		static isSupported = () => true;
		constructor(private readonly options: { body: string }) {
			super();
		}
		show() {
			desktop.show(this.options.body, () => this.emit("click"));
			this.emit("show");
		}
		close() {
			this.emit("close");
		}
	},
}));

import { nativeNotifications } from "./native-notifications";
import {
	notifyScheduledRunFinished,
	observeTaskNotification,
	taskNotificationNavigation,
} from "./task-notifications";

const run: ScheduleRun = {
	id: "yesterday",
	planId: "digest",
	version: 1,
	dueAt: 42,
	trigger: "scheduled",
	status: "done",
	summary: "No changes",
};
const publish = (status: ScheduleRun["status"] = "done", notify = true) =>
	notifyScheduledRunFinished({ plan: { id: "digest", notify }, run: { ...run, status } });

beforeEach(() => {
	vi.clearAllMocks();
	desktop.isFocused = false;
	nativeNotifications.setEnabled(true);
	taskNotificationNavigation.clear();
});
afterEach(() => nativeNotifications.close());

it("shows just the scheduled result for a shared chat turn, then delivers that exact run after renderer reload", async () => {
	const sessionId = "shared-chat";
	const events = [
		{ type: "agent_start" },
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
		{ type: "agent_end", messages: [], willRetry: false },
		{ type: "agent_settled", aborted: false },
	] as SessionEvent[];
	for (const [index, event] of events.entries()) {
		observeTaskNotification(
			LOCAL_ENVIRONMENT,
			{ sessionId, event, sequence: index + 1 },
			() => ({ sessionId }) as SessionMeta,
			index < 3,
		);
	}
	await publish();
	await new Promise((resolve) => setImmediate(resolve));
	expect(desktop.show).toHaveBeenCalledExactlyOnceWith("Task completed", expect.any(Function));
	desktop.show.mock.calls[0]?.[1]();
	expect(desktop.focus).toHaveBeenCalledOnce();
	expect(desktop.deliver).not.toHaveBeenCalled();
	taskNotificationNavigation.setReady(true);
	expect(desktop.deliver).toHaveBeenCalledExactlyOnceWith(IpcChannels.TaskNotificationClick, {
		target: { planId: "digest", runId: "yesterday" },
		queued: true,
	});
});

it("still notifies for an independent manual answer later in the same busy interval", async () => {
	const sessionId = "human-follow-up";
	const events = [
		{ type: "agent_start" },
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
		{ type: "turn_start" },
		{ type: "turn_end", message: { role: "assistant", stopReason: "stop" } },
		{ type: "agent_end", messages: [], willRetry: false },
		{ type: "agent_settled", aborted: false },
	] as SessionEvent[];
	for (const [index, event] of events.entries())
		observeTaskNotification(
			LOCAL_ENVIRONMENT,
			{ sessionId, event, sequence: index + 1 },
			() => ({ sessionId, sessionFile: "/private.jsonl" }) as SessionMeta,
			index < 3,
		);
	await new Promise((resolve) => setImmediate(resolve));
	expect(desktop.show).toHaveBeenCalledExactlyOnceWith("Task completed", expect.any(Function));
});

it("honors the task and global preferences and ignores approval and foreground results", async () => {
	await publish("stopped");
	await publish("approval");
	await publish("missed");
	await publish("done", false);
	desktop.isFocused = true;
	await publish("done");
	desktop.isFocused = false;
	nativeNotifications.setEnabled(false);
	await publish("done");
	expect(desktop.show).not.toHaveBeenCalled();

	nativeNotifications.setEnabled(true);
	await publish("unknown");
	expect(desktop.show).toHaveBeenCalledExactlyOnceWith(
		"Scheduled task outcome unknown",
		expect.any(Function),
	);
});
