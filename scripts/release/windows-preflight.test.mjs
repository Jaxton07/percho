import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

const cli = fileURLToPath(new URL("../ci/windows-preflight.mjs", import.meta.url));
const run = (...args) => promisify(execFile)(process.execPath, [cli, ...args], { timeout: 420000 });

const manifest = "node_modules/parent with space/node_modules/@earendil-works/pi-coding-agent/package.json";

test("ASAR preflight reads the version from a real, deep archive entry", async () => {
	const { stdout } = await run("asar");
	const result = JSON.parse(stdout);
	assert.equal(result.probe, "asar");
	assert.equal(result.entry, manifest);
	assert.equal(result.version, "1.2.3");
});

for (const [fault, reason] of [
	["missing", /Missing packaged SDK dependency/],
	["version", /0\.0\.0[\s\S]*1\.2\.3/],
]) {
	test(`ASAR preflight names the exact deep entry when its manifest fault is ${fault}`, async () => {
		await assert.rejects(run("asar", `--fault=${fault}`), (error) => {
			assert.equal(error.code, 1);
			assert.equal(error.stdout, "");
			assert.ok(error.stderr.includes(manifest));
			assert.match(error.stderr, reason);
			return true;
		});
	});
}

test("pipe preflight rejects non-Windows hosts instead of reporting a pass", {
	skip: process.platform === "win32",
}, async () => {
	await assert.rejects(run("pipe"), (error) => {
		assert.equal(error.code, 1);
		assert.match(error.stderr, /requires native Windows/);
		return true;
	});
});

const nativeWindows = { skip: process.platform !== "win32" };
const absent = /^(missing|reused)$/;
function assertClean(result) {
	assert.match(result.cleanup.wrapper, absent);
	assert.match(result.cleanup.leaf, absent);
	assert.deepEqual(result.cleanup.errors, []);
}

test("pipe preflight proves the original leaf answers after its parent exits", nativeWindows, async () => {
	const { stdout, stderr } = await run("pipe");
	const result = JSON.parse(stdout);
	assert.equal(stderr, "");
	assert.equal(result.probe, "pipe");
	assert.equal(result.wrapperExitCode, 0);
	assert.equal(result.leaf.parentPid, result.wrapper.pid);
	assert.notEqual(result.leaf.pid, result.wrapper.pid);
	assert.equal(result.leafAfterWrapperExit, "owned");
	assert.equal(result.handshake, "observed");
	assertClean(result);
});

for (const [fault, reason] of [
	["leaf-exits", /original leaf did not survive wrapper exit/],
	["no-inherit", /no MCP handshake over inherited stdio after wrapper exit/],
]) {
	test(`pipe diagnoses ${fault} without treating cleanup as success`, nativeWindows, async () => {
		await assert.rejects(run("pipe", `--fault=${fault}`), (error) => {
			assert.equal(error.code, 1);
			assert.match(error.stderr, /Fixture precondition not met/);
			assert.match(error.stderr, reason);
			const result = JSON.parse(error.stdout);
			assert.equal(result.wrapperExitCode, 0);
			assert.equal(result.leaf.parentPid, result.wrapper.pid);
			assert.match(result.leafAfterWrapperExit, fault === "leaf-exits" ? absent : /^owned$/);
			assert.equal(result.handshake, "not-observed");
			assertClean(result);
			return true;
		});
	});
}
