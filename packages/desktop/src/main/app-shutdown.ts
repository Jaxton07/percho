import type { App } from "electron";

/** Own only Electron's quit handshake; the caller supplies actual resource cleanup. */
export function installAppShutdown(app: Pick<App, "on" | "quit">, cleanup: () => Promise<void>): void {
	let cleaning = false;
	let ready = false;
	app.on("before-quit", (event) => {
		if (ready) return;
		event.preventDefault();
		if (cleaning) return;
		cleaning = true;
		void cleanup().then(() => {
			ready = true;
			app.quit();
		});
	});
}
