import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { cleanOwnedGroup } from "../performance/process.mjs";
import { start, stop } from "./instance.mjs";
import { prepare, readPreparation } from "./prepare.mjs";
import { finishCleanup } from "./test-cleanup.mjs";

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, "../..");
const cli = join(repo, "scripts/desktop-verification.mjs");
async function command(operation, options) {
	const result = await exec(process.execPath, [cli, operation, JSON.stringify(options)], {
		cwd: repo,
		timeout: 30000,
	}).catch((error) => {
		if (error.stdout) return error;
		throw error;
	});
	return JSON.parse(result.stdout);
}
async function fixture(script) {
	const base = join(repo, ".local/tmp/desktop-verification-build-tests");
	await mkdir(base, { recursive: true });
	const directory = await mkdtemp(join(base, "build-"));
	await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { build: "node build.cjs" } }));
	await writeFile(join(directory, "build.cjs"), script);
	return directory;
}

test("failed explicit preparation retains the actual command result and never accepts old output", async () => {
	const directory = await fixture("console.error('controlled build failure'); process.exit(17)");
	await mkdir(join(directory, "packages/desktop/out"), { recursive: true });
	await writeFile(join(directory, "packages/desktop/out/old.txt"), "old output must remain unaccepted");
	const result = await command("prepare", { repo: directory });
	assert.equal(result.ok, false);
	assert.equal(result.phase, "failed");
	assert.equal(result.failure.phase, "building");
	assert.equal(result.command.result.code, 17);
	assert.equal(result.build, undefined);
	assert.match(await readFile(result.command.log, "utf8"), /controlled build failure/);
	const launch = await command("start", { repo: directory, preparation: result.preparation });
	assert.equal(launch.ok, false);
	assert.match(launch.message, /successful preparation/i);
});

test("invalid modes are rejected without preparing or launching", async () => {
	const directory = await fixture("process.exit(0)");
	for (const operation of ["prepare", "start"]) {
		const result = await command(operation, { repo: directory, mode: "auto" });
		assert.equal(result.phase, "rejected");
		assert.match(result.message, /mode/i);
	}
	const result = await command("start", { repo: directory, mode: "development" });
	assert.equal(result.phase, "rejected");
	assert.match(result.message, /preparation/i);
});

test("overlapping public preparations and legacy freezes report busy while the command is actually running", {
	timeout: 20000,
}, async () => {
	const directory = await fixture(`const http=require('node:http');
const server=http.createServer((req,res)=>{res.end('released');server.close(()=>process.exit(17));});
server.listen(0,'127.0.0.1',()=>console.log('HOLD '+server.address().port));`);
	let settled = false;
	const first = prepare({ repo: directory, timeoutMs: 10000 }).then((value) => {
		settled = true;
		return value;
	});
	const base = join(directory, ".local/tmp/desktop-verification");
	let port;
	try {
		const deadline = Date.now() + 8000;
		while (!port && Date.now() < deadline) {
			assert.equal(settled, false, "First build ended before its external barrier");
			try {
				const [id] = await readdir(join(base, "prepared"));
				const log = await readFile(join(base, "prepared", id, "build.log"), "utf8");
				port = Number(log.match(/HOLD (\d+)/)?.[1]);
			} catch (error) {
				if (error.code !== "ENOENT") throw error;
			}
			if (!port) await new Promise((resolveWait) => setTimeout(resolveWait, 20));
		}
		assert(port, "Controlled build did not listen");
		const busy = await prepare({ repo: directory });
		assert.equal(busy.phase, "busy");
		assert.equal(busy.failure.code, "OUTPUT_BUSY");
		const launch = await start({ repo: directory });
		try {
			assert.equal(launch.ok, false);
			assert.equal(launch.failure.code, "OUTPUT_BUSY");
			assert.equal(launch.pid, null);
		} finally {
			await stop(launch.handle, { repo: directory });
		}
		assert.equal(settled, false);
	} finally {
		await finishCleanup([
			async () => {
				if (port) await fetch(`http://127.0.0.1:${port}/release`);
			},
			async () => {
				const failed = await first;
				assert.equal(failed.command.result.code, 17);
			},
		]);
	}
	await assert.rejects(stat(join(base, "output.lock")), { code: "ENOENT" });
});

test("a successful command freezes verifiable artifacts; tampering and mode mismatches cannot launch", async () => {
	const directory = await fixture(`const fs=require('node:fs');
for(const part of ['out/main','out/preload','out/renderer','build','resources'])fs.mkdirSync('packages/desktop/'+part,{recursive:true});
for(const name of ['main/index.js','preload/index.cjs','renderer/index.html'])fs.writeFileSync('packages/desktop/out/'+name,'controlled '+name);`);
	const result = await prepare({ repo: directory });
	assert.equal(result.ok, true);
	assert.equal(result.command.result.code, 0);
	assert.match(result.build.sha256, /^[a-f0-9]{64}$/);
	assert.equal(result.build.sourceCommit, null);
	assert.deepEqual(await readPreparation(result.preparation, { repo: directory }), result);
	await assert.rejects(
		start({ repo: directory, mode: "development", preparation: result.preparation }),
		/mode mismatch/i,
	);
	await writeFile(join(result.host, "out/main/index.js"), "changed after preparation");
	const launch = await start({ repo: directory, preparation: result.preparation });
	assert.equal(launch.pid, null);
	assert.equal(launch.cleanup.completed, true);
	assert.match(launch.failure.message, /prepared output changed/i);
});

test("a bounded build timeout stops its owned command and releases the public output", async () => {
	const directory = await fixture("setInterval(()=>{},1000)");
	const result = await prepare({ repo: directory, timeoutMs: 200 });
	assert.equal(result.ok, false);
	assert.equal(result.failure.phase, "building");
	assert.match(result.failure.message, /timed out/i);
	assert(result.command.result.signal);
	await assert.rejects(stat(join(directory, ".local/tmp/desktop-verification/output.lock")), {
		code: "ENOENT",
	});
});

test("an OS cleanup failure keeps the public output locked while an actual build descendant still lives", {
	skip: process.platform !== "darwin",
	timeout: 15000,
}, async () => {
	const directory = await fixture(`const c=require('node:child_process').spawn(process.execPath,
['-e','setInterval(()=>{},1000)','owned-cleanup-fixture'],{stdio:'ignore'});c.unref();`);
	const kill = process.kill;
	const groups = new Set();
	// Fault only the external OS signal, leaving the actual command and production cleanup intact.
	process.kill = (pid, signal) => {
		if (pid < 0) {
			groups.add(-pid);
			throw Object.assign(new Error("controlled OS signal refusal"), { code: "EPERM" });
		}
		return kill.call(process, pid, signal);
	};
	try {
		const result = await prepare({ repo: directory });
		assert.equal(result.ok, false);
		assert.equal(result.cleanup.completed, false);
		assert(groups.size);
		assert(
			groups.has(result.cleanup.pid),
			"Cleanup diagnostics must identify the actual surviving command group",
		);
		const next = await prepare({ repo: directory });
		assert.equal(next.phase, "busy", "A live old build must not overlap the next preparation");
	} finally {
		process.kill = kill;
		await finishCleanup([...groups].map((pid) => () => cleanOwnedGroup({ pid })));
	}
});
