import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, readdir, readFile, symlink, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { desktopShellBundle } from "./desktop-shell.mjs";
import { start, stop } from "./desktop-verification/instance.mjs";
import { finishCleanup } from "./desktop-verification/test-cleanup.mjs";

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, "..");
async function command(...args) {
	const { stdout } = await exec(process.execPath, ["scripts/desktop-verification.mjs", ...args], {
		cwd: repo,
		timeout: 120000,
	}).catch((error) => {
		if (error.stdout) return error;
		throw error;
	});
	return JSON.parse(stdout);
}

test("private production desktop is usable, queryable and stopped by its handle", {
	skip: process.platform !== "darwin",
	timeout: 150000,
}, async () => {
	let instance;
	let existing;
	try {
		existing = await command("start");
		assert.equal(existing.ok, true);
		instance = await command("start");
		assert.equal(instance.ok, true);
		assert.equal(instance.phase, "ready");
		assert.equal(instance.mode, "production-file");
		assert.equal(instance.business, "not-checked");
		assert.equal(instance.page.ready, true);
		assert.equal(instance.page.splash, false);
		assert.match(instance.page.url, /^file:\/\//);
		assert(instance.agentDir.startsWith(join(repo, ".local/tmp/desktop-verification/")));
		assert.equal(instance.identity.agentDir, instance.agentDir);
		assert.equal(instance.identity.userData, instance.userDataDir);
		const marker = JSON.parse(await readFile(join(instance.agentDir, ".percho-local-storage.json")));
		assert(marker);
		assert.equal(instance.build.sourceCommit, null);
		assert.match(instance.build.sha256, /^[a-f0-9]{64}$/);
		const state = await command("status", instance.handle);
		assert.equal(state.phase, "ready");
		assert.equal(state.identity.pid, instance.identity.pid);
		const stopped = await command("stop", instance.handle);
		assert.equal(stopped.cleanup.completed, true);
		assert.equal(stopped.phase, "stopped");
		assert.deepEqual((await readdir(instance.directory)).sort(), ["desktop.log", "instance.json"]);
		assert.equal((await command("status", instance.handle)).phase, "stopped");
		assert.equal((await command("stop", instance.handle)).cleanup.completed, true);
		await assert.rejects(fetch(`http://127.0.0.1:${instance.cdpPort}/json/list`));
		const preserved = await command("status", existing.handle);
		assert.equal(preserved.phase, "ready");
		assert.equal(preserved.identity.pid, existing.identity.pid);
		assert.equal(preserved.page.url, existing.page.url);
		// A hung owned main process must not make its inspector a prerequisite for cleanup.
		process.kill(existing.pid, "SIGSTOP");
		const hung = await command("stop", existing.handle);
		assert.equal(hung.cleanup?.completed, true);
	} finally {
		await finishCleanup(
			[instance, existing].map((instance) => async () => {
				if (instance?.handle) assert.equal((await command("stop", instance.handle)).cleanup.completed, true);
			}),
		);
	}
});

test("stop refuses a redirected shell and preserves evidence across a retry", {
	skip: process.platform !== "darwin",
}, async () => {
	const instance = await start({ signal: AbortSignal.abort() });
	const shell = join(instance.directory, "shell");
	const evidence = join(instance.directory, "evidence");
	const protectedBundle = desktopShellBundle(evidence);
	await mkdir(protectedBundle, { recursive: true });
	await symlink(evidence, shell, "dir");
	try {
		const failed = await stop(instance.handle);
		assert.equal(failed.phase, "cleanup-failed");
		assert.match(failed.cleanup.errors.join(" "), /changed ownership/);
		await access(protectedBundle);
	} finally {
		await unlink(shell);
	}
	assert.equal((await stop(instance.handle)).cleanup.completed, true);
	await access(protectedBundle);
});

test("unknown and path-like handles are rejected without a default connection", async () => {
	for (const handle of ["../outside", "00000000-0000-0000-0000-000000000000"]) {
		const result = await command("stop", handle);
		assert.equal(result.ok, false);
		assert.equal(result.phase, "rejected");
	}
});

test("a bounded preparation timeout leaves no running instance and preserves the failure", async () => {
	const result = await start({ timeoutMs: 1 });
	try {
		assert.equal(result.ok, false);
		assert.equal(result.phase, "failed");
		assert.equal(result.failure.phase, "preparing");
		assert.equal(result.pid, null);
		assert.equal(result.cleanup.completed, true);
	} finally {
		await stop(result.handle);
	}
});

test("an explicitly cancelled launch preserves cancellation and does not start Electron", async () => {
	const result = await start({ signal: AbortSignal.abort(new Error("Caller cancelled verification")) });
	assert.equal(result.ok, false);
	assert.equal(result.failure.message, "Caller cancelled verification");
	assert.equal(result.pid, null);
	assert.equal(result.cleanup.completed, true);
});

test("missing output fails before launch with retained diagnostics and successful cleanup", async () => {
	const base = join(repo, ".local/tmp/desktop-verification-tests");
	await mkdir(base, { recursive: true });
	const source = await mkdtemp(join(base, "missing-output-"));
	const result = await start({ repo: source });
	assert.equal(result.ok, false);
	assert.equal(result.phase, "failed");
	assert.equal(result.failure.phase, "preparing");
	assert.match(result.failure.message, /missing.*built output/i);
	assert.equal(result.pid, null);
	assert.equal(result.cleanup.completed, true);
	assert.equal(JSON.parse(await readFile(join(result.directory, "instance.json"))).phase, "failed");
});
