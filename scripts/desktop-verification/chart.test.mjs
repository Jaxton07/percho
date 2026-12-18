import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { test } from "node:test";
import { promisify } from "node:util";

test("the public chart example executes, saves, draws, reopens and retains a real business failure", {
	skip: process.platform !== "darwin",
	timeout: 180000,
}, async () => {
	const { stdout } = await promisify(execFile)(
		process.execPath,
		["scripts/desktop-verification/chart-example.mjs"],
		{ timeout: 170000, maxBuffer: 1024 * 1024 },
	);
	const report = JSON.parse(stdout);
	assert.equal(report.ok, true);
	assert.equal(report.mode, "production-file");
	assert.equal(report.executed, true);
	assert.equal(report.saved, true);
	assert.equal(report.reopened, true);
	assert.equal(report.requests, 4);
	assert.equal(report.failure.ok, true);
	assert.equal(report.failure.business, "failed");
	assert.equal(report.cleanup.completed, true);
	assert.equal(report.modelClosed, true);
	assert.equal(report.evidenceReadableAfterStop, true);
});
