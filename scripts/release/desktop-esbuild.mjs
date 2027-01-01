import assert from "node:assert/strict";
import { constants } from "node:fs";
import { access, mkdir, open, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { root } from "./plan.mjs";
import { run } from "./run.mjs";

const resourceDirectory = "ui-plugin-compiler";
const executable = (platform) => (platform === "win32" ? "esbuild.exe" : "esbuild");

/** Install just the locked compiler for each target, not the runner's optional dependency. */
export async function prepareDesktopEsbuild(staging, platform, architectures, npm, env) {
	const { packages } = JSON.parse(await readFile(join(root, "package-lock.json"), "utf8"));
	const version = packages["packages/desktop"].dependencies.esbuild;
	const bin = executable(platform);
	const binDir = platform === "win32" ? [] : ["bin"];
	for (const arch of architectures) {
		const name = `@esbuild/${platform}-${arch}`;
		const key = `node_modules/${name}`;
		const locked = packages[key];
		assert.ok(locked?.integrity && locked.resolved, `Missing locked compiler package ${name}`);
		assert.equal(locked.version, version, `Compiler package ${name} must match desktop esbuild`);
		const workspace = join(staging, arch);
		await mkdir(workspace, { recursive: true });
		// npm applies --os/--cpu to optional packages. Require the resulting binary even if npm skipped it.
		const pkg = { name: "percho-ui-plugin-compiler", optionalDependencies: { [name]: version } };
		await writeFile(join(workspace, "package.json"), JSON.stringify(pkg));
		await writeFile(
			join(workspace, "package-lock.json"),
			JSON.stringify({ name: pkg.name, lockfileVersion: 3, packages: { "": pkg, [key]: locked } }),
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
		await assertCompiler(join(workspace, key, ...binDir, bin), platform, arch);
	}
	// biome-ignore lint/suspicious/noTemplateCurlyInString: electron-builder expands ${arch} per target.
	const archMacro = "${arch}";
	return {
		from: join(staging, archMacro, "node_modules", "@esbuild", `${platform}-${archMacro}`, ...binDir),
		to: resourceDirectory,
		filter: [bin],
	};
}

export function verifyDesktopEsbuild(app, platform, arch) {
	const resources = platform === "darwin" ? join(app, "Contents", "Resources") : join(app, "resources");
	return assertCompiler(join(resources, resourceDirectory, executable(platform)), platform, arch);
}

async function assertCompiler(path, platform, arch) {
	const description = `UI plugin compiler for ${platform}-${arch}`;
	await access(path, platform === "win32" ? constants.R_OK : constants.X_OK).catch((error) => {
		throw new Error(`Missing or inaccessible ${description}: ${path}`, { cause: error });
	});
	const file = await open(path, "r");
	try {
		const stat = await file.stat();
		assert.ok(stat.isFile() && stat.size > 0, `Invalid ${description}`);
		if (platform === "darwin") {
			// A runnable arm64 compiler on the runner is not evidence for the Intel artifact.
			const header = Buffer.alloc(8);
			const { bytesRead } = await file.read(header);
			const cpu = { arm64: 0x0100000c, x64: 0x01000007 }[arch];
			assert.ok(
				bytesRead === header.length &&
					header.readUInt32LE(0) === 0xfeedfacf &&
					header.readUInt32LE(4) === cpu,
				`Incorrect Mach-O architecture for ${description}`,
			);
		}
	} finally {
		await file.close();
	}
}
