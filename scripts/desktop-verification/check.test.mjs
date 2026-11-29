import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";

const exec = promisify(execFile);
const repo = resolve(import.meta.dirname, "../..");
async function command(...args) {
	const result = await exec(process.execPath, ["scripts/desktop-verification.mjs", ...args], {
		cwd: repo,
		timeout: 120000,
	}).catch((error) => {
		if (error.stdout) return error;
		throw error;
	});
	return JSON.parse(result.stdout);
}

async function evidenceOf(handle, reference) {
	let offset = 0,
		text = "";
	for (;;) {
		const part = await command("read", handle, reference, String(offset));
		assert.equal(part.ok, true);
		text += part.text;
		if (!part.hasMore) return JSON.parse(text);
		offset = part.next;
	}
}

test("owned page checks capture real interaction, viewport and screenshot evidence without rerunning", {
	skip: process.platform !== "darwin",
	timeout: 150000,
}, async () => {
	const instance = await command("start");
	try {
		assert.equal(instance.ok, true);
		const result = await command(
			"check",
			instance.handle,
			JSON.stringify({
				viewport: { width: 720, height: 650 },
				theme: "dark",
				reducedMotion: true,
				commands: [
					{
						method: "Runtime.evaluate",
						params: { expression: `document.querySelector('[contenteditable="true"]').focus()` },
					},
					{ method: "Input.insertText", params: { text: "C03 private verification" } },
				],
				expression: `(()=>{
				const field=document.querySelector('[contenteditable="true"]');
				if(!field)throw new Error('Composer unavailable');
				const rect=field.getBoundingClientRect();
				window.__c03Count=(window.__c03Count||0)+1;
				return {pass:field.textContent.includes('C03 private verification')&&rect.width>0&&rect.right<=innerWidth,
					text:field.textContent, count:window.__c03Count};
			})()`,
			}),
		);
		assert.equal(result.ok, true);
		assert.equal(result.business, "passed");
		const first = await command("read", instance.handle, result.evidence, "0", "80");
		const second = await command("read", instance.handle, result.evidence, String(first.next), "80");
		assert.equal(first.offset, 0);
		assert.equal(second.offset, first.next);
		assert.notEqual(first.text, second.text);
		const full = await command("read", instance.handle, result.evidence);
		const evidence = JSON.parse(full.text);
		assert.equal(evidence.result.count, 1);
		assert.equal(evidence.page.splash, false);
		assert.equal(evidence.preferences.viewport.width, 720);
		assert.equal(evidence.preferences.theme, "dark");
		const png = await readFile(result.screenshot);
		assert.equal(png.subarray(0, 8).toString("hex"), "89504e470d0a1a0a");
		const check = await command(
			"check",
			instance.handle,
			JSON.stringify({ expression: "({pass:window.__c03Count===1})" }),
		);
		assert.equal(check.business, "passed");
		const reloaded = await command(
			"check",
			instance.handle,
			JSON.stringify({
				reload: true,
				expression: "({pass:window.__c03Count===undefined})",
			}),
		);
		assert.equal(reloaded.business, "passed");
		const reloadEvidence = await evidenceOf(instance.handle, reloaded.evidence);
		assert.notEqual(reloadEvidence.document.beforeLoaderId, reloadEvidence.document.loaderId);
		assert(reloadEvidence.diagnostics.network.some((request) => request.url.startsWith("file://")));
		assert.equal(reloadEvidence.diagnostics.scope, "from-check-connection");
		const navigation = await command(
			"check",
			instance.handle,
			JSON.stringify({
				expression: "(()=>{location.reload();return {pass:true}})()",
			}),
		);
		// The production will-navigate guard blocks renderer-initiated reloads.
		assert.equal(navigation.business, "passed");
		const blocked = await evidenceOf(instance.handle, navigation.evidence);
		assert.equal(blocked.evaluation.loaderId, blocked.document.loaderId);
	} finally {
		await command("stop", instance.handle);
	}
});

test("business failures retain private diagnostics, while a hung check is bounded and cleaned", {
	skip: process.platform !== "darwin",
	timeout: 150000,
}, async () => {
	const instance = await command("start");
	try {
		assert.equal(instance.ok, true);
		const failure = await command(
			"check",
			instance.handle,
			JSON.stringify({
				expression:
					"(()=>{for(let i=0;i<600;i++)console.error('Bearer C03-private-fixture'); throw new Error('Bearer C03-private-fixture')})()",
			}),
		);
		assert.equal(failure.ok, true);
		assert.equal(failure.business, "failed");
		assert(failure.screenshot);
		const record = await evidenceOf(instance.handle, failure.evidence);
		assert(record.diagnostics.console.some((event) => event.type === "error"));
		assert(record.diagnostics.console.length <= 128);
		assert(record.diagnostics.omitted.console >= 472);
		assert(!JSON.stringify(record).includes("C03-private-fixture"));
		assert.equal((await command("status", instance.handle)).phase, "ready");
		const privateUrl = await command(
			"check",
			instance.handle,
			JSON.stringify({
				expression:
					"(()=>{const url=new URL(location.href);url.searchParams.set('token','C03-query-private');url.hash='access_token=C03-fragment-private';history.replaceState({},'',url);return {pass:false}})()",
			}),
		);
		const urlEvidence = await evidenceOf(instance.handle, privateUrl.evidence);
		assert.equal(privateUrl.ok, true);
		assert(!JSON.stringify(urlEvidence).includes("C03-query-private"));
		assert(!JSON.stringify(urlEvidence).includes("C03-fragment-private"));
		assert(!JSON.stringify(await command("status", instance.handle)).includes("C03-query-private"));
		assert.equal((await command("read", instance.handle, "../instance")).ok, false);
		const cancelled = await command(
			"check",
			instance.handle,
			JSON.stringify({
				timeoutMs: 10000,
				expression: "new Promise(()=>{})",
			}),
		);
		assert.equal(cancelled.ok, false);
		assert.equal(cancelled.phase, "cancelled");
		assert.equal(cancelled.cleanup.completed, true);
		assert.equal((await command("status", instance.handle)).phase, "stopped");
		const cancelledEvidence = await evidenceOf(instance.handle, cancelled.evidence);
		assert.equal(cancelledEvidence.phase, "cancelled");
		assert.equal(cancelledEvidence.failure.phase, "evaluating");
	} finally {
		await command("stop", instance.handle);
	}
});
