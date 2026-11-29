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
	reset();
	// Chromium can restore an origin's saved zoom when its document loads.
	contents.on("dom-ready", reset);
	void contents.setVisualZoomLevelLimits(1, 1);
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
