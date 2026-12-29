import assert from "node:assert/strict";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { root } from "./plan.mjs";
import { run } from "./run.mjs";

const runtime = "dictation-runtime";
const wrapper = "sherpa-onnx-node";
const addon = (platform, arch) => `sherpa-onnx-${platform === "win32" ? "win" : platform}-${arch}`;

async function checkModules(directory, platform, arch) {
	await access(join(directory, wrapper, "sherpa-onnx.js"));
	await access(join(directory, addon(platform, arch), "sherpa-onnx.node"));
}

export async function prepareDesktopDictation(staging, platform, architectures, npm, env) {
	const { packages } = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
	const version = packages["packages/desktop"].devDependencies[wrapper];
	const pkg = { name: "percho-dictation-runtime", dependencies: { [wrapper]: version } };
	const entries = { "": pkg };
	// Keep the wrapper and all of its platform constraints in the lock. npm selects
	// one native package per target, including Intel builds on Apple Silicon.
	for (const name of [wrapper, ...Object.keys(packages[`node_modules/${wrapper}`].optionalDependencies)]) {
		const key = `node_modules/${name}`;
		const locked = packages[key];
		assert.ok(locked?.integrity && locked.resolved, `Missing locked package ${name}`);
		assert.equal(locked.version, version);
		entries[key] = { ...locked, dev: false };
	}
	for (const arch of architectures) {
		const workspace = join(staging, arch);
		await mkdir(workspace, { recursive: true });
		await writeFile(join(workspace, "package.json"), JSON.stringify(pkg));
		await writeFile(
			join(workspace, "package-lock.json"),
			JSON.stringify({ name: pkg.name, lockfileVersion: 3, packages: entries }),
		);
		await run(
			process.execPath,
			[
				npm,
				"ci",
				"--ignore-scripts",
				"--include=optional",
				"--no-audit",
				"--no-fund",
				"--prefer-offline",
				`--os=${platform}`,
				`--cpu=${arch}`,
			],
			{ cwd: workspace, env },
		);
		await checkModules(join(workspace, "node_modules"), platform, arch);
	}
	// biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder expands ${arch} per target.
	const macro = "${arch}";
	return {
		from: join(staging, macro, "node_modules"),
		to: runtime,
		filter: ["sherpa-onnx-*/**"],
	};
}

export function verifyDesktopDictation(app, platform, arch) {
	const resources = platform === "darwin" ? join(app, "Contents", "Resources") : join(app, "resources");
	return checkModules(join(resources, runtime), platform, arch);
}
