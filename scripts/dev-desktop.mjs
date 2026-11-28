import { spawn } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { desktopShellBundle, prepareDesktopShell } from "./desktop-shell.mjs";
import { retireMacApplication } from "./macos-app-cleanup.mjs";

const root = resolve(import.meta.dirname, "..");
const desktop = join(root, "packages/desktop");
const require = createRequire(import.meta.url);
const original = require("electron");
let executable = original;
let devBundle;
let devDirectory;
async function cleanDevApplication() {
	if (!devDirectory) return;
	try {
		await retireMacApplication(devBundle, { remove: true });
	} finally {
		await rm(devDirectory, { recursive: true, force: true });
	}
}
if (process.platform === "darwin") {
	const directory = join(root, ".local/runtime/dev.noindex");
	await mkdir(directory, { recursive: true });
	// Each invocation owns its shell, so stopping one dev process cannot delete another's app.
	devDirectory = await mkdtemp(join(directory, "session-"));
	devBundle = desktopShellBundle(devDirectory);
	try {
		console.log("Preparing Percho Dev with its own app identity and icon…");
		({ executable, bundle: devBundle } = await prepareDesktopShell(devDirectory));
	} catch (error) {
		await cleanDevApplication();
		throw error;
	}
}

const cli = join(dirname(require.resolve("electron-vite/package.json")), "bin/electron-vite.js");
const args = process.argv.slice(2).filter((arg) => arg !== "--");
const child = spawn(process.execPath, [cli, "dev", "--", ...args], {
	cwd: desktop,
	stdio: "inherit",
	env: { ...process.env, ELECTRON_EXEC_PATH: executable },
});
for (const signal of ["SIGINT", "SIGTERM"]) process.on(signal, () => child.kill(signal));
let finishing = false;
async function finish(code) {
	if (finishing) return;
	finishing = true;
	try {
		await cleanDevApplication();
	} catch (error) {
		console.warn(`Could not clean up development app registration: ${error.message}`);
	}
	process.exit(code);
}
child.on("error", (error) => {
	console.error(error);
	void finish(1);
});
child.on("exit", (code, signal) => void finish(code ?? (signal ? 1 : 0)));
