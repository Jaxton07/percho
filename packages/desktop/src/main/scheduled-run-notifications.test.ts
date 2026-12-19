import { EventEmitter } from "node:events";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
	IpcChannels,
	LOCAL_ENVIRONMENT,
	type ScheduleRun,
	type SessionEvent,
	type SessionMeta,
} from "@percho/shared";
import { afterEach, assert, beforeEach, expect, it, vi } from "vitest";
import { JsonStore } from "../../../backend/src/json-store";
import { ScheduleEngine } from "../../../backend/src/schedule/engine";
import { scheduleInstance } from "../../../backend/test/helpers/schedule-instance";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

const desktop = vi.hoisted(() => ({
	show: vi.fn<(body: string, click: () => void) => void>(),
	deliver: vi.fn(),
	focus: vi.fn(),
	isFocused: false,
}));
vi.mock("electron", () => ({
	app: { isPackaged: false },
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

vi.mock("./workbench-window", () => ({
	getWorkbenchWindow: () => ({
		isDestroyed: () => false,
		isFocused: () => desktop.isFocused,
		isMinimized: () => false,
		isVisible: () => true,
		show: () => {},
		focus: desktop.focus,
		webContents: { send: desktop.deliver, isDestroyed: () => false },
	}),
}));

import { nativeNotifications } from "./native-notifications";
import {
	captureScheduledRunNotification,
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
const publish = (status: ScheduleRun["status"] = "done", taskEnabled = () => true) =>
	captureScheduledRunNotification({ planId: run.planId, runId: run.id, status, taskEnabled })?.();

beforeEach(() => {
	vi.clearAllMocks();
	desktop.isFocused = false;
	nativeNotifications.restoreEnabled(async () => true);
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

it("notifies in the background with the exact unreported outcome, only if enabled for the task", async () => {
	await publish("unreported", () => false);
	expect(desktop.show).not.toHaveBeenCalled();

	await publish("unreported");
	expect(desktop.show).toHaveBeenCalledExactlyOnceWith("Replied · Result not reported", expect.any(Function));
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

it.each([
	{ focused: true, enabled: true, shouldShow: false },
	{ focused: false, enabled: false, shouldShow: false },
	{ focused: false, enabled: true, shouldShow: true },
])(
	"only notifies when eligible at settlement before persistence ($focused/$enabled)",
	async ({ focused, enabled, shouldShow }) => {
		const dir = scheduleInstance();
		const cwd = join(dir, "project");
		mkdirSync(cwd);
		const finished = vi.fn();
		const delivered = vi.fn((deliver: () => Promise<void>) => deliver());
		const engine = new ScheduleEngine({
			dir,
			dispatch: async () => {},
			validate: async () => {},
			revokePermissions: async () => {},
			changed: () => {},
			finished,
			captureDelivery: (result) => {
				const deliver = captureScheduledRunNotification(result);
				return deliver && (() => delivered(deliver));
			},
		});
		const writing = deferred<void>();
		const release = deferred<void>();
		const originalUpdate = JsonStore.prototype.update;
		try {
			await engine.start();
			const {
				plans: [plan],
			} = await engine.command({
				action: "save",
				draft: {
					prompt: "Generate a brief",
					cwd,
					timeZone: "UTC",
					rule: { type: "daily", time: "09:00" },
					mode: "dedicated",
					settings: { provider: "test", modelId: "test", permission: "default" },
					notify: true,
				},
			});
			assert(plan);
			const {
				runs: [claimed],
			} = await engine.command({ action: "run", planId: plan.id });
			assert(claimed);
			vi.spyOn(JsonStore.prototype, "update").mockImplementationOnce(async function (
				this: JsonStore<unknown>,
				update,
			) {
				writing.resolve();
				await release.promise;
				return originalUpdate.call(this, update);
			});
			desktop.isFocused = focused;
			nativeNotifications.setEnabled(enabled);
			const settlement = engine.patchRun(claimed.id, { status: "done" });
			await Promise.race([writing.promise, settlement]);
			expect(engine.snapshot().runs[0]?.status).toBe("queued");
			expect(desktop.show).not.toHaveBeenCalled();
			expect(finished).not.toHaveBeenCalled();
			desktop.isFocused = false;
			nativeNotifications.setEnabled(true);
			release.resolve();
			await settlement;
			await Promise.all(delivered.mock.results.map(({ value }) => value));
			expect(engine.snapshot().runs[0]?.status).toBe("done");
			expect(finished).toHaveBeenCalledExactlyOnceWith(
				expect.objectContaining({ id: plan.id }),
				expect.objectContaining({ id: claimed.id, status: "done" }),
			);
			expect(desktop.show).toHaveBeenCalledTimes(Number(shouldShow));
		} finally {
			release.resolve();
			await engine.stop();
			vi.restoreAllMocks();
			rmSync(dir, { recursive: true, force: true });
		}
	},
);

it.each(["window focus", "system preference", "task preference"])(
	"rechecks %s after asynchronous preference restoration",
	async (change) => {
		const preferences = deferred<boolean>();
		nativeNotifications.restoreEnabled(() => preferences.promise);
		let taskEnabled = true;
		const delivery = publish("done", () => taskEnabled);
		if (change === "window focus") desktop.isFocused = true;
		else if (change === "system preference") nativeNotifications.setEnabled(false);
		else taskEnabled = false;
		preferences.resolve(true);
		await delivery;
		expect(desktop.show).not.toHaveBeenCalled();
	},
);

it("honors the task and global preferences and ignores approval and foreground results", async () => {
	await publish("stopped");
	await publish("approval");
	await publish("missed");
	await publish("done", () => false);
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
