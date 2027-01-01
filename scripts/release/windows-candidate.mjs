import assert from "node:assert/strict";
import { mkdir, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { PI_SDK_VERSION } from "../pi-sdk-version.mjs";
import { releasePlan } from "./plan.mjs";
import { run, sha256 } from "./run.mjs";

const packageFile = "candidate.tar";
const manifestFile = "runtime-manifest.json";
const metadataFile = "candidate.json";

export async function distributionFiles(output) {
	return (await readdir(output, { withFileTypes: true }))
		.filter(
			(file) =>
				file.isFile() &&
				/\.(dmg|zip|exe|AppImage|blockmap|yml)$/.test(file.name) &&
				!file.name.startsWith("builder-"),
		)
		.map((file) => file.name);
}

async function newDirectory(path) {
	await mkdir(dirname(path), { recursive: true });
	await mkdir(path); // No stale files from a previous build or extraction.
}

export async function captureWindowsCandidate({ output, candidate, release, runtimeManifest, identity }) {
	await newDirectory(candidate);
	await writeFile(join(output, manifestFile), `${JSON.stringify(runtimeManifest, null, 2)}\n`);
	const path = join(candidate, packageFile);
	await run("tar", [
		"-cf",
		path,
		"-C",
		output,
		"--",
		"win-unpacked",
		manifestFile,
		...(await distributionFiles(output)),
	]);
	const metadata = {
		schemaVersion: 1,
		...identity,
		sourceCommit: release.sourceCommit,
		platform: "win32",
		arch: "x64",
		sdkVersion: PI_SDK_VERSION,
		release,
		package: { file: packageFile, sha256: await sha256(path), bytes: (await stat(path)).size },
		runtimeArchives: runtimeManifest.artifacts,
	};
	await writeFile(join(candidate, metadataFile), `${JSON.stringify(metadata, null, 2)}\n`);
	return metadata;
}

export async function restoreWindowsCandidate(
	candidate,
	output,
	{ expectedPackageSha, expectedRelease } = {},
) {
	const metadata = JSON.parse(await readFile(join(candidate, metadataFile), "utf8"));
	assert.ok(
		metadata.schemaVersion === 1 && metadata.platform === "win32" && metadata.arch === "x64",
		"Unsupported Windows candidate format or architecture",
	);
	assert.equal(metadata.sdkVersion, PI_SDK_VERSION, "Windows candidate SDK version");
	const release = releasePlan(metadata.release?.version, metadata.sourceCommit);
	assert.deepEqual(metadata.release, release, "Windows candidate release metadata");
	if (expectedRelease)
		assert.deepEqual(release, expectedRelease, "Windows candidate does not match this release checkout");
	const path = join(candidate, packageFile);
	assert.ok(
		metadata.package?.file === packageFile &&
			(!expectedPackageSha || metadata.package.sha256 === expectedPackageSha) &&
			(await stat(path)).size === metadata.package.bytes &&
			(await sha256(path)) === metadata.package.sha256,
		"Windows candidate package integrity check failed",
	);
	await newDirectory(output);
	await run("tar", ["-xf", path, "-C", output]);
	const runtimeManifest = JSON.parse(await readFile(join(output, manifestFile), "utf8"));
	assert.equal(
		runtimeManifest.sourceCommit,
		release.sourceCommit,
		"Candidate runtime manifest source commit",
	);
	assert.equal(runtimeManifest.releaseId, release.tag, "Candidate runtime manifest release tag");
	assert.equal(runtimeManifest.runtimeVersion, release.version, "Candidate runtime manifest release version");
	assert.equal(runtimeManifest.sdkVersion, PI_SDK_VERSION, "Candidate runtime manifest SDK version");
	assert.deepEqual(runtimeManifest.artifacts, metadata.runtimeArchives, "Candidate remote archive digests");
	return { release, runtimeManifest };
}
