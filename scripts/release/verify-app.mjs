import assert from "node:assert/strict";
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { extractFile } from "@electron/asar";
import channels from "../../packages/desktop/build/app-channels.json" with { type: "json" };
import { readAgentDocs } from "../agent-docs.mjs";
import { desktopSkills, readBuiltinSkills } from "../builtin-skills.mjs";
import { PI_SDK_PACKAGES, PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { asarEntries, verifyAsarDependency } from "./asar-dependency.mjs";

// Report only fixed assertion names, never assertion values or filesystem errors.
export async function verifyApp(app, platform, release, runtimeManifest, check = () => {}) {
	const resources = platform === "darwin" ? join(app, "Contents/Resources") : join(app, "resources");
	const archive = join(resources, "app.asar");
	check("ASAR file table is readable");
	const entries = asarEntries(archive);
	check("ASAR package.json is readable and valid JSON");
	const metadata = JSON.parse(extractFile(archive, "package.json").toString("utf8"));
	check("Packaged application version matches the release");
	assert.equal(metadata.version, release.version, "Packaged application version");
	check("Packaged application channel matches the release");
	assert.equal(metadata.releaseChannel, release.channel, "Packaged application channel");
	check("Packaged application source matches the release");
	assert.equal(metadata.perchoBuildCommit, release.sourceCommit, "Packaged application source");
	check("Packaged product name matches the channel");
	assert.equal(metadata.productName, channels[release.channel].name);
	for (const file of ["out/main/index.js", "out/preload/index.cjs", "out/renderer/index.html"]) {
		check(`Required ASAR entry ${file} is present`);
		assert.ok(entries.includes(file), `Missing packaged ${file}`);
	}
	check("Packaged renderer assets are present");
	assert.ok(
		entries.some((name) => /^out\/renderer\/assets\/.+\.js$/.test(name)),
		"Missing renderer assets",
	);
	check("Test-only dependencies are absent from the package");
	assert.ok(!entries.some((name) => name.startsWith("node_modules/happy-dom/")), "Test dependency packaged");
	for (const name of PI_SDK_PACKAGES) {
		check(`Bundled SDK dependency ${name} is readable and matches the pinned version`);
		verifyAsarDependency(
			archive,
			entries,
			`node_modules/@earendil-works/${name}/package.json`,
			PI_SDK_VERSION,
		);
	}
	check("Packaged built-in Skills are complete and nonempty");
	const packagedSkills = await readBuiltinSkills(join(resources, "skills"), desktopSkills);
	const sourceSkills = await readBuiltinSkills(
		join(import.meta.dirname, "../../packages/backend/skills"),
		desktopSkills,
	);
	for (const [file, content] of sourceSkills) {
		check(`Packaged Skill file ${file} matches the build`);
		assert.equal(packagedSkills.get(file), content, `Packaged Skill file ${file}`);
	}
	check("Packaged Percho agent docs match the build");
	assert.deepEqual(
		await readAgentDocs(join(resources, "agent-docs")),
		await readAgentDocs(join(import.meta.dirname, "../../packages/backend/agent-docs")),
		"Packaged Percho agent docs",
	);
	check("Packaged SDK resource manifest is readable and matches the pinned version");
	const sdkResources = JSON.parse(await readFile(join(resources, "pi-package/package.json"), "utf8"));
	assert.equal(sdkResources.version, PI_SDK_VERSION, "Packaged SDK resources version");
	check("Packaged remote runtime manifest is readable and matches the frozen input");
	const actual = JSON.parse(await readFile(join(resources, "remote-runtime/manifest.json"), "utf8"));
	assert.deepEqual(actual, runtimeManifest, "Packaged runtime manifest");
	for (const file of ["vendor/marked-cjk-friendly.min.js", "template.html"]) {
		check(`Packaged SDK HTML export resource ${file} is present and not empty`);
		assert.ok((await stat(join(resources, "pi-package/dist/core/export-html", file))).size > 0);
	}
	return {
		version: metadata.version,
		channel: metadata.releaseChannel,
		sourceCommit: metadata.perchoBuildCommit,
		sdkVersion: sdkResources.version,
	};
}
