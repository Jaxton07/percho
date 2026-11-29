import { type BrowserWindow, Menu, type MenuItem } from "electron";

function disableZoomItems(items: MenuItem[]): void {
	for (const item of items) {
		const role = item.role?.toLowerCase();
		if (role === "zoomin" || role === "zoomout" || role === "resetzoom") {
			item.enabled = false;
			item.visible = false;
			item.registerAccelerator = false;
		}
		if (item.submenu) disableZoomItems(item.submenu.items);
	}
}

/** Native window controls do not scale with page zoom; keep the workbench at 100%. */
export function lockWindowZoom(window: BrowserWindow): void {
	const contents = window.webContents;
	const reset = () => contents.setZoomFactor(1);
	// Setting zoom before the first paint can stall ready-to-show on Linux.
	// This listener runs before createWindow's show(), so the window opens at 100%.
	window.once("ready-to-show", () => {
		reset();
		void contents.setVisualZoomLevelLimits(1, 1);
		// Chromium can restore an origin's saved zoom when a later document loads.
		contents.on("dom-ready", reset);
	});
	contents.on("zoom-changed", (event) => {
		event.preventDefault();
		reset();
	});
	contents.on("before-input-event", (event, input) => {
		if ((input.meta || input.control) && !input.alt && ["+", "=", "-", "0"].includes(input.key)) {
			event.preventDefault();
		}
	});
	const menu = Menu.getApplicationMenu();
	if (menu) disableZoomItems(menu.items);
}
