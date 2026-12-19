import type { BrowserWindow, IpcMainInvokeEvent } from "electron";

let workbench: BrowserWindow | undefined;
const listeners = new Set<(window: BrowserWindow) => void>();

/** The application workbench, never an auxiliary window or the currently focused window. */
export function getWorkbenchWindow(): BrowserWindow | undefined {
	return workbench?.isDestroyed() ? undefined : workbench;
}

export function isWorkbenchMainFrame(event?: IpcMainInvokeEvent): boolean {
	const window = getWorkbenchWindow();
	return (
		!!window && !!event && event.sender === window.webContents && event.senderFrame === event.sender.mainFrame
	);
}

export function registerWorkbenchWindow(window: BrowserWindow): void {
	workbench = window;
	window.once("closed", () => {
		if (workbench === window) workbench = undefined;
	});
	for (const listener of listeners) listener(window);
}

/** Main-process subsystems attach to the current workbench and any later replacement. */
export function onWorkbenchWindow(listener: (window: BrowserWindow) => void): void {
	listeners.add(listener);
	const window = getWorkbenchWindow();
	if (window) listener(window);
}
