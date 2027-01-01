import { EventEmitter } from "node:events";
import { mkdir, mkdtemp, realpath, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({
	app: undefined as unknown as EventEmitter,
	userData: "",
	start: vi.fn(() => 4),
	stop: vi.fn(),
}));
vi.mock("electron", () => ({
	get app() {
		return desktop.app;
	},
	powerSaveBlocker: { start: desktop.start, stop: desktop.stop },
}));

import { initializeIdleSleepPrevention, setIdleSleepPrevention } from "./idle-sleep-prevention";
import { loadUiState, saveUiState } from "./ui-state";

it("restores the saved opt-in, keeps it when hidden, and releases on opt-out or real exit", async () => {
	const worktree = await realpath(resolve(import.meta.dirname, "../../../.."));
	let testRoot = worktree;
	for (const part of [".local", "tmp", "scheduled-implementation"]) {
		testRoot = join(testRoot, part);
		await mkdir(testRoot).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "EEXIST") throw error;
		});
		expect(await realpath(testRoot)).toBe(testRoot);
	}
	const userData = await mkdtemp(join(testRoot, "idle-sleep-user-data-"));
	desktop.userData = userData;
	desktop.app = Object.assign(new EventEmitter(), { getPath: () => desktop.userData });
	try {
		expect(await realpath(userData)).toBe(userData);
		await saveUiState({ sidebarWidth: 260 });
		expect((await loadUiState())?.preventIdleSleep).toBe(false);

		await saveUiState({ preventIdleSleep: true });
		await saveUiState({ sidebarWidth: 270 });
		const enabledAtStartup = (await loadUiState())?.preventIdleSleep === true;
		initializeIdleSleepPrevention(enabledAtStartup);
		setIdleSleepPrevention(true);
		expect(desktop.start).toHaveBeenCalledExactlyOnceWith("prevent-app-suspension");
		desktop.app.emit("window-all-closed");
		expect(desktop.stop).not.toHaveBeenCalled();

		setIdleSleepPrevention(false);
		expect(desktop.stop).toHaveBeenCalledExactlyOnceWith(4);
		setIdleSleepPrevention(true);
		desktop.app.emit("before-quit");
		setIdleSleepPrevention(true); // A late IPC request cannot re-acquire on shutdown.
		expect(desktop.start).toHaveBeenCalledTimes(2);
		expect(desktop.stop.mock.calls).toEqual([[4], [4]]);
		expect((await loadUiState())?.preventIdleSleep).toBe(true);
	} finally {
		await rm(userData, { recursive: true, force: true });
	}
});
