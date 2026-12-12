import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { releasePlan, root } from "./plan.mjs";
import { captureWindowsCandidate, restoreWindowsCandidate } from "./windows-candidate.mjs";

async function fixture(t) {
	const parent = join(root, ".local/tmp/windows-candidate-test");
	await mkdir(parent, { recursive: true });
	const dir = await mkdtemp(join(parent, "fixture-"));
	t.after(() => rm(dir, { recursive: true, force: true }));
	const output = join(dir, "build output");
	const candidate = join(dir, "candidate artifact");
	const restored = join(dir, "acceptance output");
	const sourceCommit = "a".repeat(40);
	const release = releasePlan("1.2.3-beta.4", sourceCommit);
	const identity = {
		repository: "owner/percho",
		runId: "123",
		runAttempt: "2",
		pr: 42,
		headSha: "b".repeat(40),
		baseSha: "c".repeat(40),
	};
	const files = {
		"win-unpacked/Percho Beta.exe": "test executable",
		"win-unpacked/swiftshader.dll": "test adjacent dependency",
		"win-unpacked/resources/app.asar": "test archive",
		"win-unpacked/resources/app.asar.unpacked/node_modules/test.node": "test unpacked module",
		"percho-beta-1.2.3-beta.4-windows-x64.exe": "test installer",
	};
	await mkdir(join(output, "win-unpacked/resources/app.asar.unpacked/node_modules"), { recursive: true });
	for (const [path, content] of Object.entries(files)) await writeFile(join(output, path), content);
	const { PI_SDK_VERSION: sdkVersion } = await import("../pi-sdk-version.mjs");
	const runtimeManifest = {
		sourceCommit,
		sdkVersion,
		releaseId: release.tag,
		runtimeVersion: release.version,
		artifacts: Object.fromEntries(
			["x64", "arm64"].map((arch, i) => [
				arch,
				{
					asset: `percho-runtime-linux-${arch}.tar.gz`,
					url: `https://example.test/runtime-${arch}`,
					sha256: String(i).repeat(64),
					bytes: 100,
				},
			]),
		),
	};
	return { candidate, restored, files, capture: { output, candidate, release, runtimeManifest, identity } };
}

test("a frozen unverified Windows candidate restores the complete package and original verifier inputs", async (t) => {
	const { capture, candidate, restored, files } = await fixture(t);
	await captureWindowsCandidate(capture);
	const metadata = JSON.parse(await readFile(join(candidate, "candidate.json"), "utf8"));
	assert.deepEqual(Object.keys(metadata).sort(), [
		"arch",
		"baseSha",
		"headSha",
		"package",
		"platform",
		"pr",
		"release",
		"repository",
		"runAttempt",
		"runId",
		"runtimeArchives",
		"schemaVersion",
		"sdkVersion",
		"sourceCommit",
	]);
	assert.deepEqual(metadata.runtimeArchives, capture.runtimeManifest.artifacts);
	assert.equal(metadata.pr, 42);
	assert.equal(metadata.sourceCommit, "a".repeat(40));
	assert.equal(metadata.headSha, "b".repeat(40));
	const { runtimeManifest } = await restoreWindowsCandidate(candidate, restored);
	assert.deepEqual(runtimeManifest, capture.runtimeManifest);
	for (const [path, content] of Object.entries(files))
		assert.equal(await readFile(join(restored, path), "utf8"), content);
	await assert.rejects(readFile(join(restored, "artifacts/release-win32.json")), { code: "ENOENT" });
});

test("a corrupted Windows candidate is rejected before its files are extracted", async (t) => {
	const { capture, candidate, restored } = await fixture(t);
	await captureWindowsCandidate(capture);
	const archive = join(candidate, "candidate.tar");
	const contents = await readFile(archive);
	contents[0] ^= 1; // Keep the size unchanged; the digest must detect tampering.
	await writeFile(archive, contents);
	await assert.rejects(restoreWindowsCandidate(candidate, restored), /candidate package integrity/i);
	await assert.rejects(readFile(join(restored, "win-unpacked/Percho Beta.exe")), { code: "ENOENT" });
});
