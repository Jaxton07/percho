/** Local build/acceptance, or split Windows CI capture and acceptance. Never publishes or installs. */

import { appendFile, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import channels from "../packages/desktop/build/app-channels.json" with { type: "json" };
import { createWindowsTimeline } from "./ci/windows-timeline.mjs";
import { retireMacApplication } from "./macos-app-cleanup.mjs";
import { PI_SDK_VERSION } from "./pi-sdk-version.mjs";
import { prepareDesktopDictation, verifyDesktopDictation } from "./release/desktop-dictation.mjs";
import { prepareDesktopEsbuild, verifyDesktopEsbuild } from "./release/desktop-esbuild.mjs";
import { verifyManagedNodeDistribution } from "./release/managed-node.mjs";
import { preparePackageCatalog, verifyPackagedCatalog } from "./release/package-catalog.mjs";
import {
	appExecutable,
	artifactNames,
	builderTargetArguments,
	currentRelease,
	nativeApp,
	root,
} from "./release/plan.mjs";
import { run, sha256 } from "./release/run.mjs";
import { prepareRuntimeManifest } from "./release/runtime-manifest.mjs";
import { verifyApp } from "./release/verify-app.mjs";
import {
	captureWindowsCandidate,
	distributionFiles,
	restoreWindowsCandidate,
} from "./release/windows-candidate.mjs";

const { values: args } = parseArgs({
	options: {
		version: { type: "string" },
		channel: { type: "string" },
		arch: { type: "string", default: process.arch },
		"runtime-dir": { type: "string", default: ".local/runtime-release" },
		output: { type: "string" },
		dir: { type: "boolean", default: false },
		phase: { type: "string", default: "all" },
		candidate: { type: "string" },
		help: { type: "boolean", default: false },
	},
});

async function buildPackage(output, buildOutput, platform, architectures, release, env) {
	const npm = process.env.npm_execpath;
	if (!npm) throw new Error("Run this command through npm run package:release or package:beta");
	await preparePackageCatalog();
	await verifyManagedNodeDistribution();
	const manifest = await prepareRuntimeManifest(
		resolve(root, args["runtime-dir"]),
		resolve(root, "packages/desktop/resources/remote-runtime/manifest.json"),
		release,
	);
	await run(process.execPath, [npm, "run", "build", "-w", "packages/desktop"], { cwd: root, env });
	const require = createRequire(import.meta.url);
	const builder = join(dirname(require.resolve("electron-builder/package.json")), "cli.js");
	const config = release.prerelease ? "electron-builder.beta.cjs" : "electron-builder.yml";
	const configPath = join(output, "package-config.json");
	const compilerStaging = join(output, "compiler-staging");
	try {
		const compiler = await prepareDesktopEsbuild(compilerStaging, platform, architectures, npm, env);
		const dictation = await prepareDesktopDictation(
			join(compilerStaging, "speech"),
			platform,
			architectures,
			npm,
			env,
		);
		await writeFile(
			configPath,
			JSON.stringify({
				extends: resolve(root, "packages/desktop", config),
				directories: { output: buildOutput },
				extraResources: [compiler, dictation],
				extraMetadata: {
					version: release.version,
					perchoBuildCommit: release.sourceCommit,
					productName: channels[release.channel].name,
				},
			}),
		);
		await run(
			process.execPath,
			[
				builder,
				"--config",
				configPath,
				"--publish",
				"never",
				...builderTargetArguments(platform, architectures, args.dir),
			],
			{ cwd: resolve(root, "packages/desktop"), env },
		);
	} finally {
		await rm(compilerStaging, { recursive: true, force: true });
	}
	return manifest;
}

async function githubCandidateIdentity() {
	const { GITHUB_EVENT_NAME, GITHUB_EVENT_PATH, GITHUB_REPOSITORY, GITHUB_RUN_ID, GITHUB_RUN_ATTEMPT } =
		process.env;
	if (!GITHUB_REPOSITORY || !GITHUB_RUN_ID || !GITHUB_RUN_ATTEMPT)
		throw new Error("Candidate capture requires GitHub Actions repository/run/attempt provenance");
	const isPr = GITHUB_EVENT_NAME === "pull_request";
	const pr = isPr ? JSON.parse(await readFile(GITHUB_EVENT_PATH, "utf8")).pull_request : null;
	if (isPr && (!Number.isSafeInteger(pr?.number) || !pr.head?.sha || !pr.base?.sha))
		throw new Error("Candidate capture is missing PR number, head or base SHA");
	return {
		repository: GITHUB_REPOSITORY,
		runId: GITHUB_RUN_ID,
		runAttempt: GITHUB_RUN_ATTEMPT,
		pr: pr?.number ?? null,
		headSha: pr?.head.sha ?? null,
		baseSha: pr?.base.sha ?? null,
	};
}

async function verifyPackage({ buildOutput, platform, architectures, release, manifest, env, timeline }) {
	const productName = channels[release.channel].name;
	let phase = "static verification";
	let assertion;
	const record = (result) => timeline?.record(phase, result, "release-verifier");
	try {
		record("requested");
		for (const arch of architectures) {
			const app = nativeApp(buildOutput, platform, arch, productName);
			await verifyApp(app, platform, release, manifest, (label) => {
				assertion = label;
			});
			assertion = "Packaged catalog seed matches the pinned SHA-256";
			await verifyPackagedCatalog(app, platform);
			assertion = `Packaged UI plugin compiler matches ${platform}-${arch}`;
			await verifyDesktopEsbuild(app, platform, arch);
			assertion = `Packaged dictation runtime matches ${platform}-${arch}`;
			await verifyDesktopDictation(app, platform, arch);
			assertion = undefined;
			if (platform === "darwin") await run("codesign", ["--verify", "--deep", "--strict", app]);
		}
		record("observed");
		phase = "packaged SDK startup and cleanup";
		record("requested");
		const app = nativeApp(buildOutput, platform, process.arch, productName);
		const executable = appExecutable(app, platform, productName, release.channel);
		await run(
			process.execPath,
			[resolve(root, "scripts/check-local-storage-startup.mjs"), "--packaged-sdk", "--app", executable],
			{ cwd: root, env },
		);
		record("observed");
		if (args.phase === "accept" || args.phase === "verify") {
			phase = "packaged media worker and recovery";
			record("requested");
			await run(
				process.execPath,
				[resolve(root, "scripts/check-session-media-package.mjs"), "--app", executable],
				{ cwd: root, env },
			);
			record("observed");
		}
	} catch (error) {
		timeline?.fail(
			phase,
			"release-verifier",
			assertion ? `Assertion failed: ${assertion}` : `${phase} failed; see the acceptance job log`,
		);
		throw error;
	}
}

async function checkedDistributionFiles(buildOutput, platform, architectures, release) {
	const files = await distributionFiles(buildOutput);
	if (!args.dir)
		for (const expected of artifactNames(release, platform, architectures)) {
			if (!files.includes(expected)) throw new Error(`Missing release artifact: ${expected}`);
		}
	return files;
}

async function collectRelease(output, buildOutput, platform, architectures, release, files) {
	if (platform === "darwin")
		for (const file of files.filter((file) => file.endsWith(".dmg")))
			await run("hdiutil", ["verify", join(buildOutput, file)]);
	const artifacts = [];
	for (const name of files) {
		const path = join(buildOutput, name);
		artifacts.push({ name, bytes: (await stat(path)).size, sha256: await sha256(path) });
	}
	const destination = join(output, "artifacts");
	await mkdir(destination);
	for (const file of files) await rename(join(buildOutput, file), join(destination, file));
	const report = {
		...release,
		platform,
		architectures,
		mode: args.dir ? "unpacked" : "release",
		startupArchitecture: process.arch,
		sdkVersion: PI_SDK_VERSION,
		passed: true,
		artifacts,
	};
	await writeFile(join(destination, `release-${platform}.json`), `${JSON.stringify(report, null, 2)}\n`);
	await writeFile(
		join(destination, `SHA256SUMS-${platform}.txt`),
		artifacts.map((item) => `${item.sha256}  ${item.name}\n`).join(""),
	);
	console.log(JSON.stringify({ verified: true, ...release, artifacts: destination }));
}

if (args.help) {
	console.log(
		"npm run package:release -- [--version X.Y.Z-beta.N] [--runtime-dir <verified-artifacts>] [--arch arm64|x64|all] [--dir] [--output <new-directory>]\nWindows CI: --phase capture|accept|verify --candidate <candidate-directory> --output <new-directory>",
	);
} else {
	const platform = process.platform;
	if (!["darwin", "win32", "linux"].includes(platform)) throw new Error("Unsupported desktop platform");
	const architectures = args.arch === "all" && platform === "darwin" ? ["arm64", "x64"] : [args.arch];
	if (
		architectures.some((arch) => !["arm64", "x64"].includes(arch)) ||
		(platform !== "darwin" && args.arch !== "x64")
	)
		throw new Error("macOS supports arm64/x64/all; Windows and Linux desktop packaging require x64");
	if (!architectures.includes(process.arch))
		throw new Error("Include the native CPU architecture for startup verification");
	if (!["all", "capture", "accept", "verify"].includes(args.phase))
		throw new Error("Unknown packaging phase");
	if (args.phase !== "all" && (platform !== "win32" || args.dir || !args.candidate || !args.output))
		throw new Error("Split packaging phases require Windows x64, --candidate and --output (without --dir)");
	const candidate = args.candidate && resolve(root, args.candidate);
	// Diagnostic verification uses the original build's release identity, not the script checkout SHA.
	let release =
		args.phase === "verify" ? null : await currentRelease({ version: args.version, channel: args.channel });
	const output = resolve(
		root,
		args.output ?? `packages/desktop/dist/releases/${release.version}/${platform}`,
	);
	const buildOutput = platform === "darwin" ? join(output, "build.noindex") : output;
	const timelinePath = process.env.PERCHO_WINDOWS_TIMELINE;
	const timeline =
		platform === "win32" && timelinePath ? createWindowsTimeline(timelinePath, "package acceptance") : null;
	if (args.phase === "all" || args.phase === "capture") {
		await mkdir(dirname(output), { recursive: true });
		await mkdir(output); // Never mix a previous build with a new release or retire its app.
	}
	let accepted = false;
	let stage = "candidate integrity";
	try {
		let manifest;
		let files;
		if (args.phase === "accept" || args.phase === "verify") {
			const restored = await restoreWindowsCandidate(candidate, output, {
				expectedPackageSha: process.env.PERCHO_WINDOWS_PACKAGE_SHA,
				expectedRelease: release,
			});
			release = restored.release;
			manifest = restored.runtimeManifest;
			files = await checkedDistributionFiles(buildOutput, platform, architectures, release);
			timeline?.record(stage, "observed", "release-verifier");
		}
		const env = {
			...process.env,
			PERCHO_BUILD_RELEASE_TAG: release.tag,
			PERCHO_BUILD_SOURCE_COMMIT: release.sourceCommit,
		};
		if (args.phase === "capture" || args.phase === "all") {
			stage = "build package";
			const identity = args.phase === "capture" ? await githubCandidateIdentity() : null;
			manifest = await buildPackage(output, buildOutput, platform, architectures, release, env);
			if (identity) {
				const metadata = await captureWindowsCandidate({
					output,
					candidate,
					release,
					runtimeManifest: manifest,
					identity,
				});
				console.log(JSON.stringify({ verified: false, candidate, packageSha256: metadata.package.sha256 }));
				if (process.env.GITHUB_OUTPUT)
					await appendFile(
						process.env.GITHUB_OUTPUT,
						`package_sha256=${metadata.package.sha256}\nsource_run=${identity.runId}/${identity.runAttempt}\n`,
					);
			}
		}
		if (args.phase !== "capture") {
			stage = "verify package";
			await verifyPackage({ buildOutput, platform, architectures, release, manifest, env, timeline });
			stage = "write acceptance evidence";
			timeline?.assertWritten();
			if (args.phase !== "verify") {
				stage = "collect release artifacts";
				files ??= await checkedDistributionFiles(buildOutput, platform, architectures, release);
				await collectRelease(output, buildOutput, platform, architectures, release, files);
			}
			accepted = true;
		}
	} catch (error) {
		timeline?.fail(stage, "release-verifier", `${stage} failed; see the acceptance job log`);
		throw error;
	} finally {
		if (platform === "darwin")
			for (const arch of architectures) {
				await retireMacApplication(nativeApp(buildOutput, platform, arch, channels[release.channel].name), {
					remove: accepted && !args.dir,
				});
			}
		if (platform === "darwin" && accepted && !args.dir)
			await rm(buildOutput, { recursive: true, force: true });
	}
}
