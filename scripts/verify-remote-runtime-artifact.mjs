/** Mount only /runtime (unpacked artifact), /verify (these scripts), /artifacts and isolated /state. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { promisify } from "node:util";
import { PI_SDK_PACKAGES, PI_SDK_VERSION as sdkVersion } from "./pi-sdk-version.mjs";

const entry = process.env.PERCHO_RUNTIME_TEST_ENTRY;
if (process.platform !== "linux" || entry !== "/runtime/entry.mjs")
	throw new Error("Standalone artifact fixture required");
const exec = promisify(execFile);
assert.equal(homedir(), "/state/home");
assert.equal(tmpdir(), "/state/tmp");
const published = JSON.parse(await readFile(`/artifacts/runtime-linux-${process.arch}.json`, "utf8"));
const asset = `percho-runtime-linux-${process.arch}.tar.gz`;
assert.equal(published.asset, asset);
assert.equal(published.arch, process.arch);
assert.equal(published.sdkVersion, sdkVersion);
const artifact = await readFile(`/artifacts/${asset}`);
assert.equal(artifact.length, published.bytes);
assert.equal(createHash("sha256").update(artifact).digest("hex"), published.sha256);
for (const path of ["/work/packages", "/source/packages", "/work/node_modules", "/source/node_modules"]) {
	await assert.rejects(access(path), { code: "ENOENT" });
}
// Resolve from the unpacked package so checkout dependencies cannot hide an unpatched SDK.
for (const name of PI_SDK_PACKAGES) {
	const pkg = JSON.parse(
		await readFile(`/runtime/node_modules/@earendil-works/${name}/package.json`, "utf8"),
	);
	assert.equal(pkg.version, sdkVersion, `${name} resolved artifact version`);
}
assert.equal(process.env.PI_CODING_AGENT_DIR, "/state/sdk-smoke-agent");
const { getAgentDir, getSessionsDir } = await import(
	"/runtime/node_modules/@earendil-works/pi-coding-agent/dist/config.js"
);
assert.equal(getAgentDir(), "/state/sdk-smoke-agent");
assert.equal(getSessionsDir(), "/state/sdk-smoke-agent/sessions");
const { Agent } = await import("/runtime/node_modules/@earendil-works/pi-agent-core/dist/index.js");
const { AgentSession } = await import("/runtime/node_modules/@earendil-works/pi-coding-agent/dist/index.js");
assert.equal(typeof AgentSession.prototype.setCompactionPolicy, "function", "coding-agent host policy patch");
assert.equal(
	typeof AgentSession.prototype.retryLastFailedTurn,
	"function",
	"coding-agent manual retry patch",
);
assert.equal(typeof AgentSession.prototype.tryAcquireIdleLease, "function", "exclusive idle lease patch");
const pendingMethods = [
	"getQueuedMessages",
	"orderPendingMessages",
	"retainPendingMessages",
	"commitPendingMessages",
];
for (const name of pendingMethods)
	assert.equal(typeof Agent.prototype[name], "function", `agent-core ${name} patch`);
const sessionTypes = await readFile(
	"/runtime/node_modules/@earendil-works/pi-coding-agent/dist/core/agent-session.d.ts",
	"utf8",
);
const rootTypes = await readFile(
	"/runtime/node_modules/@earendil-works/pi-coding-agent/dist/index.d.ts",
	"utf8",
);
const agentTypes = await readFile(
	"/runtime/node_modules/@earendil-works/pi-agent-core/dist/agent.d.ts",
	"utf8",
);
assert.match(
	sessionTypes,
	/tryAcquireIdleLease\(options\?:\s*\{\s*cancelCacheWarming\?:\s*boolean\s*\}\): SessionIdleLease \| undefined/,
);
assert.match(sessionTypes, /setCompactionPolicy\(policy: CompactionRequestPolicy \| undefined\)/);
assert.match(sessionTypes, /type: "agent_settled"/);
assert.match(rootTypes, /type SessionIdleLease/);
for (const name of pendingMethods) assert.match(agentTypes, new RegExp(`${name}\\(`));
const agent = new Agent();
const pending = { role: "user", content: "isolated pending input", timestamp: 1 };
agent.followUp(pending);
assert.deepEqual(agent.getQueuedMessages(), [pending]);
agent.commitPendingMessages([pending]);
assert.deepEqual(agent.getQueuedMessages(), []);
const checked = JSON.parse(
	(
		await exec(process.execPath, [entry, "check", "--root", "/state/check-must-not-exist"], {
			env: { ...process.env, PI_PACKAGE_DIR: "/unrelated-existing-cli" },
			timeout: 90000,
		})
	).stdout,
);
assert.equal(checked.ok, true);
assert.equal(checked.sdkVersion, sdkVersion);
assert.equal(checked.releaseId, published.releaseId);
assert.equal(checked.version, published.runtimeVersion);
const packaged = JSON.parse(await readFile("/runtime/package.json", "utf8"));
assert.equal(packaged.perchoRuntime.sourceCommit, published.sourceCommit);
assert.equal(packaged.dependencies["@earendil-works/pi-coding-agent"], sdkVersion);
await assert.rejects(access("/state/check-must-not-exist"), { code: "ENOENT" });
for (const root of ["r", "i", "c", "t", "a", "s"])
	await mkdir(`/state/${root}`, { recursive: true, mode: 0o700 });
const cases = [
	"linux",
	"images",
	"artifact-worker",
	"reconnect",
	"settings",
	"artifact-tools",
	"startup-dialog",
	"paths",
	"half-open",
	"shutdown",
];
for (const name of cases) {
	const result = await exec(process.execPath, [`/verify/verify-remote-runtime-${name}.mjs`], {
		env: { ...process.env, PERCHO_RUNTIME_TEST_PROJECTION: "/artifacts/recovery-projection.mjs" },
		timeout: 240000,
		maxBuffer: 4 * 1024 * 1024,
	});
	process.stdout.write(`${name}: ${result.stdout}`);
}
console.log(
	JSON.stringify({
		passed: true,
		arch: process.arch,
		sdkVersion,
		asset,
		sha256: published.sha256,
		sourceCommit: packaged.perchoRuntime.sourceCommit,
		noRepositoryDependencies: true,
		offlinePackageCheck: true,
		cases,
	}),
);
