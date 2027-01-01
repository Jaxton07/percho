import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { join } from "node:path";
import { finished } from "node:stream/promises";
import { test } from "node:test";
import { promisify } from "node:util";
import { createPackage, uncache } from "@electron/asar";
import nodePolicy from "../../packages/shared/src/runtime-node-policy.json" with { type: "json" };
import { PI_SDK_PACKAGES, PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { verifyBundle } from "./bundle.mjs";
import { artifactNames, builderTargetArguments, releasePlan, root } from "./plan.mjs";
import { run } from "./run.mjs";
import { prepareRuntimeManifest } from "./runtime-manifest.mjs";
import { verifyApp } from "./verify-app.mjs";

const release = releasePlan("0.6.6-beta.1", "a".repeat(40));
const hash = (value) => createHash("sha256").update(value).digest("hex");
async function fixture(t) {
	const parent = join(root, ".local/tmp/general-optimization/delivery/release-tests");
	await mkdir(parent, { recursive: true });
	const directory = await mkdtemp(join(parent, "case-"));
	t.after(() => rm(directory, { recursive: true, force: true }));
	return directory;
}
async function json(path, value) {
	await writeFile(path, JSON.stringify(value));
}
async function runtimes(directory, plan = release) {
	for (const arch of ["x64", "arm64"]) {
		const asset = `percho-runtime-linux-${arch}.tar.gz`;
		const bytes = Buffer.from(`test fixture ${arch}`);
		await writeFile(join(directory, asset), bytes);
		await json(join(directory, `runtime-linux-${arch}.json`), {
			version: 1,
			releaseId: plan.tag,
			runtimeVersion: plan.version,
			sourceCommit: plan.sourceCommit,
			arch,
			asset,
			protocol: 3,
			sdkVersion: PI_SDK_VERSION,
			minimumGlibc: "2.35",
			node: nodePolicy.node,
			bytes: bytes.length,
			sha256: hash(bytes),
			url: `https://github.com/Jaxton07/percho/releases/download/${plan.tag}/${asset}`,
		});
	}
}
async function bundle(directory, plan = release) {
	await runtimes(directory, plan);
	for (const [platform, architectures] of [
		["darwin", ["arm64", "x64"]],
		["win32", ["x64"]],
		["linux", ["x64"]],
	]) {
		const artifacts = [];
		const names = artifactNames(plan, platform, architectures);
		if (!plan.prerelease)
			names.push(
				platform === "darwin" ? "latest-mac.yml" : platform === "win32" ? "latest.yml" : "latest-linux.yml",
			);
		for (const name of names) {
			const bytes = Buffer.from(name);
			await writeFile(join(directory, name), bytes);
			artifacts.push({ name, bytes: bytes.length, sha256: hash(bytes) });
		}
		await json(join(directory, `release-${platform}.json`), {
			...plan,
			platform,
			architectures,
			mode: "release",
			startupArchitecture: architectures[0],
			passed: true,
			artifacts,
		});
		await writeFile(
			join(directory, `SHA256SUMS-${platform}.txt`),
			artifacts.map((item) => `${item.sha256}  ${item.name}\n`).join(""),
		);
	}
}

test("Beta requires an explicit prerelease; version metadata cannot masquerade as stable", () => {
	assert.equal(release.channel, "beta");
	assert.equal(releasePlan("1.0.0-rc.2", release.sourceCommit).prerelease, true);
	assert.equal(releasePlan("1.0.0", release.sourceCommit).channel, "stable");
	for (const version of ["v1.0.0", "1.0", "01.0.0", "1.0.0-beta", "1.0.0-beta.01", "1.0.0+local", "../bad"])
		assert.throws(() => releasePlan(version, release.sourceCommit));
	assert.throws(() => releasePlan("1.0.0", release.sourceCommit, "beta"));
	assert.throws(() => releasePlan("1.0.0", "bad"));
});

test("CI release metadata uses an explicit Beta version and records checkout source", async (t) => {
	const directory = await fixture(t);
	const output = join(directory, "outputs");
	const exec = promisify(execFile);
	const result = await exec(process.execPath, [join(root, "scripts/release-info.mjs"), "--ci-beta"], {
		env: {
			...process.env,
			PERCHO_BUILD_RELEASE_TAG: "",
			PERCHO_BUILD_SOURCE_COMMIT: "",
			GITHUB_RUN_NUMBER: "123",
			GITHUB_OUTPUT: output,
		},
	});
	const metadata = JSON.parse(result.stdout);
	assert.match(metadata.version, /^\d+\.\d+\.\d+-beta\.123$/);
	assert.equal(metadata.channel, "beta");
	assert.equal(metadata.prerelease, true);
	assert.match(metadata.sourceCommit, /^[a-f0-9]{40}$/);
	assert.ok((await readFile(output, "utf8")).includes(`tag=v${metadata.version}\n`));
});

test("builder receives explicit targets so inherited macOS x64 targets cannot expand an arm64 build", () => {
	const require = createRequire(join(root, "packages/desktop/package.json"));
	const { createYargs, configureBuildCommand, normalizeOptions } = require("electron-builder/out/builder.js");
	const { Platform, Arch } = require("electron-builder");
	for (const architectures of [["arm64"], ["arm64", "x64"]]) {
		const parsed = configureBuildCommand(createYargs()).parseSync(
			builderTargetArguments("darwin", architectures, false),
		);
		const targets = normalizeOptions(parsed).targets.get(Platform.MAC);
		assert.deepEqual([...targets.keys()].sort(), architectures.map((arch) => Arch[arch]).sort());
		for (const types of targets.values()) assert.deepEqual(types, ["dmg", "zip"]);
	}
});
test("runtime manifest requires both architectures, exact version/source and intact bytes", async (t) => {
	const directory = await fixture(t);
	await runtimes(directory);
	const output = join(directory, "manifest.json");
	const manifest = await prepareRuntimeManifest(directory, output, release);
	assert.equal(manifest.runtimeVersion, release.version);
	assert.equal(manifest.sourceCommit, release.sourceCommit);
	assert.deepEqual(Object.keys(manifest.artifacts), ["x64", "arm64"]);
	for (const wrong of [
		{ ...release, sourceCommit: "b".repeat(40) },
		releasePlan("0.6.6-beta.2", release.sourceCommit),
	])
		await assert.rejects(prepareRuntimeManifest(directory, output, wrong), /metadata/);
	const runtimeMetadata = join(directory, "runtime-linux-x64.json");
	const correct = JSON.parse(await readFile(runtimeMetadata, "utf8"));
	await json(runtimeMetadata, { ...correct, sdkVersion: "0.0.0" });
	await assert.rejects(prepareRuntimeManifest(directory, output, release), /SDK/);
	await json(runtimeMetadata, correct);
	await writeFile(join(directory, "percho-runtime-linux-arm64.tar.gz"), "damaged");
	await assert.rejects(prepareRuntimeManifest(directory, output, release), /integrity/);
	assert.deepEqual(
		JSON.parse(await readFile(output, "utf8")),
		manifest,
		"Failed validation leaves previous manifest intact",
	);
});
test("complete Beta and stable bundles validate; incomplete/tampered bundles are blocked", async (t) => {
	const directory = await fixture(t);
	await bundle(directory);
	assert.ok((await verifyBundle(directory, release)).includes("percho-beta-0.6.6-beta.1-mac-x64.dmg"));
	await rm(join(directory, "release-win32.json"));
	await assert.rejects(verifyBundle(directory, release));
	await bundle(directory);
	await writeFile(join(directory, artifactNames(release, "linux", ["x64"])[0]), "damaged");
	await assert.rejects(verifyBundle(directory, release));
	const stable = releasePlan("0.6.6", release.sourceCommit);
	await bundle(directory, stable);
	assert.ok((await verifyBundle(directory, stable)).includes("latest-mac.yml"));
	await rm(join(directory, "latest.yml"));
	await assert.rejects(verifyBundle(directory, stable));
});
test("failed, wrong-source and unpacked reports cannot be published; paths cannot escape bundle", async (t) => {
	const directory = await fixture(t);
	await bundle(directory);
	const path = join(directory, "release-darwin.json");
	const report = JSON.parse(await readFile(path, "utf8"));
	for (const change of [
		{ passed: false },
		{ mode: "unpacked" },
		{ sourceCommit: "b".repeat(40) },
		{ architectures: ["arm64"] },
		{ artifacts: [...report.artifacts, { name: "../escape.zip" }] },
	]) {
		await json(path, { ...report, ...change });
		await assert.rejects(verifyBundle(directory, release));
	}
});
test("actual asar metadata and external resources are verified", async (t) => {
	const directory = await fixture(t);
	const source = join(directory, "source");
	const resources = join(directory, "app/resources");
	for (const path of [
		source,
		resources,
		join(resources, "remote-runtime"),
		join(resources, "pi-package/dist/core/export-html/vendor"),
	])
		await mkdir(path, { recursive: true });
	for (const file of [
		"out/main/index.js",
		"out/preload/index.cjs",
		"out/renderer/index.html",
		"out/renderer/assets/app.js",
	]) {
		await mkdir(join(source, file, ".."), { recursive: true });
		await writeFile(join(source, file), "fixture");
	}
	await json(join(source, "package.json"), {
		version: release.version,
		releaseChannel: "beta",
		productName: "Percho Beta",
		perchoBuildCommit: release.sourceCommit,
	});
	for (const name of PI_SDK_PACKAGES) {
		const sdk = join(source, "node_modules/@earendil-works", name);
		await mkdir(sdk, { recursive: true });
		await json(join(sdk, "package.json"), { version: PI_SDK_VERSION });
	}
	const archive = join(resources, "app.asar");
	// @electron/asar returns the output stream after end(), not after its writes finish.
	await finished(await createPackage(source, archive));
	const projectDir = join(root, "packages/desktop");
	const require = createRequire(join(projectDir, "package.json"));
	const { getConfig } = require("app-builder-lib/out/util/config/config.js");
	const { copyFiles, getFileMatchers } = require("app-builder-lib/out/fileMatcher.js");
	const config = await getConfig(projectDir, "electron-builder.beta.cjs");
	const matchers = getFileMatchers(config, "extraResources", resources, {
		defaultSrc: projectDir,
		globalOutDir: directory,
		customBuildOptions: config.linux ?? {},
		macroExpander: (value) => value,
	});
	await copyFiles(matchers.filter((matcher) => matcher.to === join(resources, "skills")));
	await cp(join(root, "packages/backend/agent-docs"), join(resources, "agent-docs"), { recursive: true });
	await json(join(resources, "pi-package/package.json"), { version: PI_SDK_VERSION });
	await json(join(resources, "remote-runtime/manifest.json"), { fixture: true });
	for (const file of ["template.html", "vendor/marked-cjk-friendly.min.js"])
		await writeFile(join(resources, "pi-package/dist/core/export-html", file), "fixture");
	await verifyApp(join(directory, "app"), "linux", release, { fixture: true });
	let check;
	await assert.rejects(
		verifyApp(
			join(directory, "app"),
			"linux",
			{ ...release, version: "0.6.6" },
			{ fixture: true },
			(label) => {
				check = label;
			},
		),
		/version/,
	);
	assert.equal(check, "Packaged application version matches the release");
	const secret = "do-not-report-runtime-manifest-payload";
	await assert.rejects(
		verifyApp(join(directory, "app"), "linux", release, { secret }, (label) => {
			check = label;
		}),
		/Packaged runtime manifest/,
	);
	assert.equal(check, "Packaged remote runtime manifest is readable and matches the frozen input");
	assert.ok(!check.includes(secret));
	const verify = () => verifyApp(join(directory, "app"), "linux", release, { fixture: true });
	const script = join(resources, "skills/video-creation/scripts/render.mjs");
	const sourceScript = await readFile(script);
	await rm(script);
	await assert.rejects(verify(), /render.mjs/);
	await writeFile(script, sourceScript);
	for (const name of ["SKILL.md", "time-rules.md"]) {
		const file = join(resources, "skills/percho-schedule", name);
		const original = await readFile(file);
		await rm(file);
		await assert.rejects(verify(), { code: "ENOENT", path: file });
		await writeFile(file, " \n");
		await assert.rejects(verify(), /Empty Skill file/);
		const differentBuild =
			name === "SKILL.md"
				? "# Percho scheduled tasks\n\nSee [time rules][reference].\n\n[reference]: time-rules.md\n"
				: "# Different time rules\n";
		await writeFile(file, differentBuild);
		await assert.rejects(verify(), /Packaged Skill file percho-schedule/);
		await writeFile(file, original);
	}
	const guide = join(resources, "agent-docs/tools/subagent.md");
	const original = await readFile(guide, "utf8");
	await writeFile(guide, "stale reference from a different build");
	await assert.rejects(verify(), /Percho agent docs/);
	await writeFile(guide, original);
	const template = join(resources, "pi-package/dist/core/export-html/template.html");
	await rm(template);
	await assert.rejects(verify(), { code: "ENOENT" });
	await writeFile(template, "fixture");
	// A correct resource override does not conceal a wrong bundled dependency.
	await json(join(source, "node_modules/@earendil-works/pi-codemode/package.json"), { version: "0.0.0" });
	await finished(await createPackage(source, archive));
	uncache(archive);
	await assert.rejects(verify(), /Packaged node_modules\/@earendil-works\/pi-codemode/);
});
test("a failed subprocess stops the pipeline", async () => {
	await assert.rejects(run(process.execPath, ["-e", "process.exit(9)"]), /exited with 9/);
});

test("builder hook also blocks raw Beta builds carrying a stable version", async (t) => {
	const directory = await fixture(t);
	await runtimes(directory);
	const output = join(directory, "resources/remote-runtime/manifest.json");
	await prepareRuntimeManifest(directory, output, release);
	const hook = createRequire(import.meta.url)(
		"../../packages/desktop/resources/remote-runtime/before-pack.cjs",
	);
	const packager = {
		info: { appDir: directory },
		appInfo: { version: release.version },
		config: { extraMetadata: { releaseChannel: "beta", perchoBuildCommit: release.sourceCommit } },
	};
	await hook({ packager });
	packager.appInfo.version = "0.6.6";
	await assert.rejects(hook({ packager }), /beta version/);
});

test("publisher uploads to a draft, verifies every asset, then publishes; public releases and incomplete uploads stay untouched", {
	skip: process.platform === "win32",
}, async (t) => {
	const directory = await fixture(t);
	await bundle(directory);
	const files = await verifyBundle(directory, release);
	const assets = await Promise.all(
		files.map(async (name) => ({ name, size: (await stat(join(directory, name))).size })),
	);
	const bin = join(directory, "bin");
	await mkdir(bin);
	// Fake CLI executables keep this integration test entirely offline and record every mutation.
	const cli = `#!${process.execPath}
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { basename } from "node:path";
const args = process.argv.slice(2);
if (basename(process.argv[1]) === "git") {
	if (args.includes("rev-parse")) console.log("${release.sourceCommit}");
} else {
	const statePath = process.env.MOCK_STATE;
	const state = existsSync(statePath) ? JSON.parse(readFileSync(statePath)) : {};
	appendFileSync(process.env.MOCK_CALLS, JSON.stringify(args) + "\\n");
	if (args[0] === "api") {
		if (args.at(-1).includes("/git/ref/")) { console.error("HTTP 404"); process.exit(1); }
		const active = process.env.MOCK_MODE === "public" || state.created;
		console.log(JSON.stringify([active ? [{ tag_name: "${release.tag}", draft: process.env.MOCK_MODE !== "public", target_commitish: "${release.sourceCommit}", assets: state.uploaded && process.env.MOCK_MODE !== "incomplete" ? ${JSON.stringify(assets)} : [] }] : []]));
	} else {
		if (args[1] === "create") state.created = true;
		if (args[1] === "upload") state.uploaded = true;
		writeFileSync(statePath, JSON.stringify(state));
	}
}
`;
	for (const name of ["git", "gh"]) {
		await writeFile(join(bin, name), cli);
		await chmod(join(bin, name), 0o700);
	}
	const bad = await fixture(t);
	await bundle(bad);
	const asset = files.find((name) => name.endsWith(".dmg"));
	assert.ok(asset);
	const brokenAsset = join(bad, asset);
	await writeFile(brokenAsset, Buffer.alloc((await stat(brokenAsset)).size));
	for (const mode of ["bad-preview", "bad-publish", "preview", "public", "incomplete", "success"]) {
		const broken = mode.startsWith("bad-");
		const preview = mode.endsWith("preview");
		const calls = join(directory, `calls-${mode}.jsonl`);
		const exec = promisify(execFile);
		const operation = exec(
			process.execPath,
			[
				join(root, "scripts/publish-release.mjs"),
				broken ? bad : directory,
				...(preview ? [] : ["--publish"]),
			],
			{
				env: {
					...process.env,
					PATH: `${bin}:${process.env.PATH}`,
					GH_REPO: "test/repo",
					MOCK_MODE: mode,
					MOCK_STATE: join(directory, `state-${mode}.json`),
					MOCK_CALLS: calls,
					PERCHO_BUILD_RELEASE_TAG: release.tag,
					PERCHO_BUILD_SOURCE_COMMIT: release.sourceCommit,
				},
			},
		);
		if (broken || preview) {
			if (broken) await assert.rejects(operation, /Asset hash .*\.dmg/);
			else assert.equal(JSON.parse((await operation).stdout).verified, true);
			await assert.rejects(
				stat(calls),
				{ code: "ENOENT" },
				"Rejected bundles and previews must not invoke gh",
			);
			continue;
		}
		if (mode === "success") await operation;
		else await assert.rejects(operation, mode === "public" ? /public release/ : /Incomplete draft/);
		const commands = (await readFile(calls, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const mutations = commands.filter((args) => args[0] === "release");
		assert.deepEqual(
			mutations.map((args) => args[1]),
			mode === "public" ? [] : mode === "incomplete" ? ["create", "upload"] : ["create", "upload", "edit"],
		);
		if (mode === "success") {
			assert.ok(mutations[0].includes("--draft"));
			assert.ok(mutations[2].includes("--latest=false"));
			assert.ok(mutations[2].includes("--prerelease=true"));
		}
	}
});
