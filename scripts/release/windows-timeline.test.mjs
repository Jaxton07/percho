import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { EventEmitter, once } from "node:events";
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createWindowsTimeline } from "../ci/windows-timeline.mjs";
import { closeDebuggerSocket, connect } from "../session-rendering-cdp.mjs";
import { disconnectDebugger, expectNativeExit, requestExitAndDisconnect } from "./native-exit.mjs";

test("evidence I/O failure does not escape event callbacks, but fails acceptance after cleanup", (t) => {
	const { file } = fixture(t, "io-failure");
	// A directory cannot be appended to, even with elevated test permissions.
	mkdirSync(file);
	const timeline = createWindowsTimeline(file, "sdk-bounded");
	const events = new EventEmitter();
	let cleanupRan = false;
	events.on("exit", () => timeline.record("host-exit", "observed", "native-child"));
	events.on("exit", () => {
		cleanupRan = true;
	});
	events.emit("exit");
	assert.equal(cleanupRan, true);
	assert.doesNotThrow(() => timeline.fail("host-exit", "native-child", "original failure"));
	assert.doesNotThrow(() => timeline.cleanupFailure("native-child", "cleanup ran"));
	assert.throws(() => timeline.assertWritten(), /Windows acceptance evidence could not be written/);
	const parent = join(file, "ordinary-file");
	appendFileSync(parent, "not a directory");
	const blocked = createWindowsTimeline(join(parent, "timeline.jsonl"), "sdk-bounded");
	assert.doesNotThrow(() => blocked.record("startup", "requested", "native-child"));
	assert.throws(() => blocked.assertWritten(), /Windows acceptance evidence could not be written/);
});

test("a disconnected debugger cannot replace the original exit request failure", async () => {
	const original = new Error("exit request failed");
	const secondary = new Error("detaching failed");
	await assert.rejects(
		requestExitAndDisconnect(
			async () => {
				throw original;
			},
			async () => {
				throw secondary;
			},
		),
		(error) => error === original,
	);
	await assert.rejects(
		requestExitAndDisconnect(
			async () => {},
			async () => {
				throw secondary;
			},
		),
		(error) => error === secondary,
	);
});

const temp = fileURLToPath(new URL("../../.local/tmp/windows-timeline-tests/", import.meta.url));
const cli = fileURLToPath(new URL("../ci/windows-summary.mjs", import.meta.url));

function fixture(t, name) {
	mkdirSync(temp, { recursive: true });
	const dir = mkdtempSync(join(temp, "case-"));
	t.after(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "timeline.jsonl");
	return {
		dir,
		file,
		timeline: createWindowsTimeline(file, name),
		summary: () =>
			execFileSync(process.execPath, [cli, "--timeline", file], {
				encoding: "utf8",
				env: {
					PERCHO_WINDOWS_REPORT_KIND: "pr",
					PERCHO_WINDOWS_SOURCE_RUN: "718/2",
					PERCHO_WINDOWS_PACKAGE_SHA: "cafe",
					PERCHO_WINDOWS_SCRIPT_SHA: "beef",
					PERCHO_WINDOWS_TIMELINE_URL: "https://github.com/org/repo/actions/runs/718/artifacts/16",
				},
			}),
	};
}

test("early leaf exit identifies the fixture as first failure before any SDK close", (t) => {
	const { file, timeline, summary } = fixture(t, "sdk-bounded");
	timeline.record("wrapper-exit", "observed", "identity-probe");
	assert.equal(JSON.parse(readFileSync(file, "utf8")).phase, "wrapper-exit");
	timeline.fail("fixture-leaf-survival", "identity-probe", "Fixture leaf exited before the close request");
	timeline.record("sdk-close-ipc", "not-run", "renderer-ipc");
	timeline.record("before-cleanup", "observed", "identity-probe", { wrapper: "missing", leaf: "missing" });
	const report = summary();
	assert.match(report, /PR self-reported/);
	assert.match(report, /First failure:.*Fixture leaf exited before the close request/);
	assert.match(report, /SDK close IPC dispatch: not run/);
	assert.match(report, /Last success:.*wrapper-exit.*gap.*\d+ ms/);
	assert.match(report, /Before cleanup:.*wrapper=missing.*leaf=missing/);
	assert.match(report, /718\/2.*cafe.*beef/s);
	assert.match(report, /https:\/\/github.com\/org\/repo\/actions\/runs\/718\/artifacts\/16/);
});

test("sending the renderer CDP command does not confirm an SDK IPC dispatch", (t) => {
	const { timeline, summary } = fixture(t, "sdk-bounded");
	timeline.record("sdk-close-cdp", "requested", "renderer-cdp");
	timeline.record("sdk-close-ipc", "unknown", "renderer-ipc");
	assert.match(summary(), /SDK close CDP: request sent.*SDK close IPC dispatch: unknown/s);
	assert.doesNotMatch(summary(), /SDK close IPC: .* ms/);
	timeline.record("sdk-close-ipc", "observed", "renderer-ipc");
	timeline.record("sdk-close-return", "observed", "renderer-ipc", { durationMs: 30 });
	assert.match(summary(), /SDK close IPC dispatch: confirmed by renderer reply.*SDK close IPC: 30 ms/s);
});

test("a close request without a debugger handshake does not prove debugger or host exit", async (t) => {
	const { timeline, summary } = fixture(t, "sdk-abnormal");
	const socket = new EventTarget();
	socket.close = () => {};
	assert.equal(
		await disconnectDebugger({ closeAndWait: () => closeDebuggerSocket(socket, 10) }, timeline),
		false,
	);
	timeline.fail("debugger-disconnect", "main-inspector", "Debugger close handshake not confirmed");
	timeline.record("host-exit", "unknown", "native-child", { expected: 79 });
	const report = summary();
	assert.match(report, /First failure:.*Debugger close handshake not confirmed/);
	assert.match(report, /Native exit: expected=79; actual=unknown/);
	assert.doesNotMatch(report, /Last success:.*debugger-disconnect/);
});

test("identity timeout with interrupted evidence does not imply the tree is gone", (t) => {
	const { file, timeline, summary } = fixture(t, "sdk-abnormal");
	timeline.record("fixture-identity", "requested", "identity-probe");
	timeline.fail("fixture-identity", "identity-probe", "Windows identity probe timed out");
	appendFileSync(file, '{"scenario":"sdk-abnormal","phase":"before-cleanu');
	const report = summary();
	assert.match(report, /First failure:.*Windows identity probe timed out/);
	assert.match(report, /Before cleanup: unknown \(not recorded\)/);
	assert.match(report, /Timeline incomplete/);
	assert.doesNotMatch(report, /leaf=missing|wrapper=missing/);
});

test("cleanup failure cannot replace the first cause or overwrite earlier state or leak stderr", (t) => {
	const { file, timeline, summary } = fixture(t, "sdk-bounded");
	timeline.record("sdk-close-return", "observed", "renderer-ipc", { durationMs: 42 });
	timeline.fail("session-closed", "renderer-ipc", "Closed session remained active");
	timeline.fail("host-exit", "native-child", "Secondary failure");
	timeline.record("before-cleanup", "observed", "identity-probe", { wrapper: "missing", leaf: "owned" });
	timeline.record("cleanup", "requested", "identity-probe");
	timeline.cleanupFailure("identity-probe", "Owned fixture cleanup could not be verified");
	timeline.record("after-cleanup", "unknown", "identity-probe", { leaf: "unknown" });
	timeline.stderr(
		"Debugger listening on ws://127.0.0.1:789/private-marker\nTOKEN=secret-marker\nWaiting for the debugger to disconnect...",
		"native-stderr",
	);
	const report = summary();
	assert.match(report, /First failure:.*Closed session remained active/);
	assert.match(report, /Cleanup error:.*Owned fixture cleanup could not be verified/);
	assert.match(report, /Before cleanup:.*wrapper=missing.*leaf=owned/);
	assert.match(report, /SDK close IPC: 42 ms/);
	assert.match(report, /stderr tail:.*Debugger listening.*redacted.*Waiting for the debugger to disconnect/);
	assert.doesNotMatch(report, /Secondary failure|private-marker|secret-marker/);
	assert.doesNotMatch(readFileSync(file, "utf8"), /private-marker|secret-marker/);
});

test("an owned Node inspector confirms its close handshake and the separate native exit", {
	timeout: 6000,
}, async (t) => {
	const { dir, timeline, summary } = fixture(t, "sdk-abnormal");
	const child = spawn(process.execPath, ["--inspect=127.0.0.1:0", "-e", "process.stdin.resume()"], {
		cwd: dir,
		env: {},
		stdio: ["pipe", "ignore", "pipe"],
	});
	const exited = once(child, "exit");
	try {
		const [data] = await once(child.stderr, "data", { signal: AbortSignal.timeout(3000) });
		const port = Number(String(data).match(/Debugger listening on ws:\/\/127\.0\.0\.1:(\d+)/)?.[1]);
		assert.ok(port);
		const main = await connect(port, { select: (target) => target.type === "node", timeoutMs: 3000 });
		try {
			assert.equal(await main.eval("process.pid"), child.pid);
			child.once("exit", (actual) =>
				timeline.record("host-exit", "observed", "native-child", { expected: 79, actual }),
			);
			let detaching;
			await expectNativeExit(
				child,
				async () => {
					await main.eval("setImmediate(()=>process.exit(79));true");
					detaching = disconnectDebugger(main, timeline);
				},
				{ exitCode: 79, timeoutMs: 4000 },
			);
			assert.equal(await detaching, true);
		} finally {
			main.close();
		}
		assert.match(summary(), /Debugger disconnect: handshake confirmed/);
		assert.match(summary(), /Native exit: expected=79; actual=79/);
	} finally {
		if (child.exitCode === null && child.signalCode === null) child.kill();
		await exited;
	}
});
