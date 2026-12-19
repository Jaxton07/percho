import { expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({
	window: {
		isDestroyed: () => false,
		isMinimized: () => false,
		show: vi.fn(),
		restore: vi.fn(),
		focus: vi.fn(),
		webContents: { send: vi.fn(), isDestroyed: () => false },
	},
}));
vi.mock("electron", () => ({
	app: { isPackaged: false },
	Notification: { isSupported: () => false },
}));
vi.mock("./workbench-window", () => ({ getWorkbenchWindow: () => desktop.window }));
it("notification clicks restore the existing workbench, but a late click cannot revive an accepted exit", async () => {
	const { taskNotificationNavigation } = await import("./task-notifications");
	const { windowLifecycle } = await import("./window-lifecycle");
	const target = {
		environment: { kind: "local" as const },
		sessionId: "task",
		sessionFile: "/history/task.jsonl",
		cwd: "/project",
		projectLabel: "project",
	};
	taskNotificationNavigation.setReady(true);
	taskNotificationNavigation.click(target, () => true);
	expect(desktop.window.show).toHaveBeenCalledOnce();
	expect(desktop.window.focus).toHaveBeenCalledOnce();
	expect(desktop.window.webContents.send).toHaveBeenCalledOnce();
	windowLifecycle.markQuitting();
	taskNotificationNavigation.click(target, () => true);
	expect(desktop.window.show).toHaveBeenCalledTimes(1);
	expect(desktop.window.webContents.send).toHaveBeenCalledTimes(1);
});
