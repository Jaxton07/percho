import { execFile } from "node:child_process";
import { copyFile, mkdir, readFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { promisify } from "node:util";

const require = createRequire(import.meta.url);
const exec = promisify(execFile);
const root = resolve(import.meta.dirname, "..");
const { dev } = JSON.parse(await readFile(join(root, "packages/desktop/build/app-channels.json"), "utf8"));
export const desktopShellBundle = (directory) => join(directory, `${dev.name}.app`);

/** Prepare an invocation-owned DEV shell. The caller retires it even on partial failure. */
export async function prepareDesktopShell(directory, { signal } = {}) {
	const original = require("electron");
	if (process.platform !== "darwin") return { executable: original, bundle: null };
	const bundle = desktopShellBundle(directory);
	const run = (command, args) => exec(command, args, { signal, timeout: 30000 });
	await run("ditto", [resolve(dirname(original), "../.."), bundle]);
	const iconset = join(directory, "dev.iconset");
	await mkdir(iconset);
	for (const size of [16, 32, 128, 256, 512]) {
		for (const scale of [1, 2]) {
			await run("sips", [
				"-z",
				String(size * scale),
				String(size * scale),
				join(root, "packages/desktop/build/icon-dev.png"),
				"--out",
				join(iconset, `icon_${size}x${size}${scale === 2 ? "@2x" : ""}.png`),
			]);
		}
	}
	const icns = join(directory, "icon-dev.icns");
	await run("iconutil", ["-c", "icns", iconset, "-o", icns]);
	await copyFile(icns, join(bundle, "Contents/Resources/icon-dev.icns"));
	for (const [key, value] of Object.entries({
		CFBundleIdentifier: dev.appId,
		CFBundleDisplayName: dev.name,
		CFBundleName: dev.name,
		CFBundleIconFile: "icon-dev.icns",
	}))
		await run("/usr/libexec/PlistBuddy", ["-c", `Set :${key} ${value}`, join(bundle, "Contents/Info.plist")]);
	await run("codesign", ["--force", "--deep", "--sign", "-", bundle]);
	return { bundle, executable: join(bundle, "Contents/MacOS/Electron") };
}
