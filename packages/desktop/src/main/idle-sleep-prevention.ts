import { app, powerSaveBlocker } from "electron";

let request: number | undefined;
let quitting = false;

/** App-wide and independent of windows, running sessions or time until the next trigger. */
export function setIdleSleepPrevention(enabled: boolean): void {
	if (enabled) {
		if (!quitting && request === undefined) request = powerSaveBlocker.start("prevent-app-suspension");
	} else if (request !== undefined) {
		powerSaveBlocker.stop(request);
		request = undefined;
	}
}

export function initializeIdleSleepPrevention(enabled: boolean): void {
	app.once("before-quit", () => {
		quitting = true;
		setIdleSleepPrevention(false);
	});
	setIdleSleepPrevention(enabled);
}
