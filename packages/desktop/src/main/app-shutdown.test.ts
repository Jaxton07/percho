import { EventEmitter } from "node:events";
import type { App } from "electron";
import { expect, test } from "vitest";
import { installAppShutdown } from "./app-shutdown";

test("repeated native quit attempts remain blocked until the one cleanup finishes", async () => {
	const events = new EventEmitter();
	let exits = 0,
		calls = 0,
		finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	const quit = () => {
		let prevented = false;
		events.emit("before-quit", {
			preventDefault: () => {
				prevented = true;
			},
		});
		if (!prevented) exits++;
	};
	// Electron itself is the external I/O seam; the production quit coordinator is unchanged.
	const app = { once: events.once.bind(events), on: events.on.bind(events), quit } as unknown as Pick<
		App,
		"once" | "on" | "quit"
	>;
	installAppShutdown(app, async () => {
		calls++;
		await gate;
	});
	quit();
	quit();
	await Promise.resolve();
	quit();
	expect(calls).toBe(1);
	expect(exits).toBe(0);
	finish();
	await expect.poll(() => exits).toBe(1);
});
