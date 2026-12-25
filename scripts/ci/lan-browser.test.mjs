import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { connectLanPage, navigateLanPage, verifyBrowserReport } from "./lan-browser.mjs";

test("LAN startup reports a Chrome exit instead of polling a missing port file", async () => {
	await assert.rejects(connectLanPage({ exitCode: 1, signalCode: null }, "unused"), /Chrome exited.*1/);
});

test("LAN navigation rejects Chrome error pages before waiting for chat rows", async () => {
	const origin = "http://127.0.0.1:7331";
	const cdp = {
		async send(method, params) {
			assert.equal(method, "Page.navigate");
			assert.equal(params.url, `${origin}/?t=a%2Bb`);
			return { errorText: "net::ERR_CONNECTION_REFUSED" };
		},
	};
	await assert.rejects(navigateLanPage(cdp, origin, "a+b"), /net::ERR_CONNECTION_REFUSED/);
});

const suites = ["ChatView", "FloatingComposer", "SessionDrawer"];
const report = (statuses) => ({
	success: true,
	testResults: statuses.map((status, i) => ({
		name: `/test/${suites[i]}.browser.test.mjs`,
		assertionResults: [{ status }],
	})),
});

test("LAN check requires each browser suite to run without skips", () => {
	assert.deepEqual(verifyBrowserReport(report(["passed", "passed", "passed"])), {
		passed: 3,
		skipped: 0,
		failed: 0,
	});
	assert.throws(() => verifyBrowserReport(report(["skipped", "skipped", "skipped"])), /ran no cases/);
	assert.throws(() => verifyBrowserReport(report(["passed", "passed", "pending"])), /ran no cases/);
	assert.throws(() => verifyBrowserReport(report(["passed", "passed"])), /SessionDrawer/);
	assert.throws(
		() => verifyBrowserReport({ ...report(["passed", "failed", "passed"]), success: false }),
		/not successful/,
	);
});

test("LAN launcher fails without an executable and cannot discover a personal browser session", {
	skip: !["linux", "darwin"].includes(process.platform),
}, () => {
	for (const executable of ["", "/percho-test-no-such-chrome"]) {
		const result = spawnSync(process.execPath, [fileURLToPath(new URL("lan-browser.mjs", import.meta.url))], {
			env: { ...process.env, PERCHO_LAN_CHROME: executable },
			encoding: "utf8",
		});
		assert.equal(result.status, 1);
		assert.match(result.stderr, /PERCHO_LAN_CHROME|ENOENT/);
	}
});
