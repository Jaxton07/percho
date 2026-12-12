import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join, normalize } from "node:path";
import { extractFile, listPackage } from "@electron/asar";
import channels from "../../packages/desktop/build/app-channels.json" with { type: "json" };
import { PI_SDK_PACKAGES, PI_SDK_VERSION } from "../pi-sdk-version.mjs";

export async function verifyApp(app, platform, release, runtimeManifest) {
	const resources = platform === "darwin" ? join(app, "Contents/Resources") : join(app, "resources");
	const archive = join(resources, "app.asar");
	const entries = listPackage(archive).map((name) => name.replaceAll("\\", "/").replace(/^\//, ""));
	const metadata = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
	assert.equal(metadata.version, release.version, "Packaged application version");
	assert.equal(metadata.releaseChannel, release.channel, "Packaged application channel");
	assert.equal(metadata.perchoBuildCommit, release.sourceCommit, "Packaged application source");
	assert.equal(metadata.productName, channels[release.channel].name);
	for (const file of ["out/main/index.js", "out/preload/index.cjs", "out/renderer/index.html"])
		assert.ok(entries.includes(file), `Missing packaged ${file}`);
	assert.ok(
		entries.some((name) => /^out\/renderer\/assets\/.+\.js$/.test(name)),
		"Missing renderer assets",
	);
	assert.ok(!entries.some((name) => name.startsWith("node_modules/happy-dom/")), "Test dependency packaged");
	for (const name of PI_SDK_PACKAGES) {
		const file = `node_modules/@earendil-works/${name}/package.json`;
		const copies = entries.filter((entry) => entry === file || entry.endsWith(`/${file}`));
		assert.ok(copies.length, `Missing packaged SDK dependency ${name}`);
		for (const copy of copies) {
			const pkg = JSON.parse(extractFile(archive, normalize(copy)).toString("utf8"));
			assert.equal(pkg.version, PI_SDK_VERSION, `Packaged ${copy}`);
		}
	}
	const sdkResources = JSON.parse(await readFile(join(resources, "pi-package/package.json"), "utf8"));
	assert.equal(sdkResources.version, PI_SDK_VERSION, "Packaged SDK resources version");
	const actual = JSON.parse(await readFile(join(resources, "remote-runtime/manifest.json"), "utf8"));
	assert.deepEqual(actual, runtimeManifest, "Packaged runtime manifest");
	for (const file of ["vendor/marked-cjk-friendly.min.js", "template.html"])
		assert.ok((await stat(join(resources, "pi-package/dist/core/export-html", file))).size > 0);
	return {
		version: metadata.version,
		channel: metadata.releaseChannel,
		sourceCommit: metadata.perchoBuildCommit,
		sdkVersion: sdkResources.version,
	};
}
