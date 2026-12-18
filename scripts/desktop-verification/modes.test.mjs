import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { check } from "./check.mjs";
import { start, status, stop } from "./instance.mjs";
import { prepare } from "./prepare.mjs";
import { finishCleanup } from "./test-cleanup.mjs";

test("explicit file and live-development modes use their prepared artifacts and keep other owned instances intact", {
	skip: process.platform !== "darwin",
	timeout: 360000,
}, async (context) => {
	const instances = [];
	try {
		const production = await prepare({ signal: context.signal });
		assert.equal(production.ok, true, JSON.stringify(production.failure));
		assert.equal(production.command.result.code, 0);
		const file = await start({ preparation: production.preparation, signal: context.signal });
		instances.push(file);
		assert.equal(file.ok, true, JSON.stringify(file.failure));
		assert.equal(file.build.sha256, production.build.sha256);
		assert.equal(file.build.preparation, production.preparation);
		assert.match(file.page.url, /^file:/);
		const before = (await status(file.handle)).page.url;
		const development = await prepare({ mode: "development", signal: context.signal });
		assert.equal(development.ok, true, JSON.stringify(development.failure));
		assert.equal((await status(file.handle)).page.url, before);
		assert.equal((await status(file.handle)).build.sha256, production.build.sha256);
		const dev = await start({
			mode: "development",
			preparation: development.preparation,
			signal: context.signal,
		});
		instances.push(dev);
		assert.equal(dev.ok, true, JSON.stringify(dev.failure));
		assert.equal(dev.build.preparation, development.preparation);
		assert.equal(dev.build.sha256, development.build.sha256);
		assert.match(dev.build.note, /live source/i);
		assert.equal(dev.page.url, `http://127.0.0.1:${dev.server.port}/`);
		for (const instance of [file, dev]) {
			const result = await check(instance.handle, {
				reload: true,
				viewport: { width: 600, height: 640 },
				reducedMotion: true,
				expression: `(async()=>{const storage=await window.pi.storageStartupGet();
document.querySelector('[data-session-search-toggle]').click();
await new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)));
const input=document.querySelector('input[role=combobox]');
return {pass:storage.phase==='launching'&&storage.target===${JSON.stringify(instance.agentDir)}&&!!input&&input.getBoundingClientRect().width>0,storage:storage.phase}})()`,
			});
			assert.equal(result.business, "passed", JSON.stringify(result));
			const evidence = JSON.parse(
				await readFile(join(instance.directory, "evidence", `${result.evidence}.json`), "utf8"),
			);
			assert.equal(evidence.page.url, instance.page.url);
			assert(
				evidence.diagnostics.network.some(
					(request) => request.type === "Document" && request.url === instance.page.url,
				),
			);
		}
		const anotherFile = await start({ preparation: production.preparation });
		instances.push(anotherFile);
		assert.equal(anotherFile.ok, true, JSON.stringify(anotherFile.failure));
		assert.equal((await stop(anotherFile.handle)).cleanup.completed, true);
		assert.equal((await status(dev.handle)).page.url, dev.page.url);
		assert.equal((await stop(dev.handle)).cleanup.completed, true);
		await assert.rejects(fetch(`http://127.0.0.1:${dev.server.port}/`));
		assert.equal((await status(file.handle)).phase, "ready");
	} finally {
		await finishCleanup(
			instances.map(
				(instance) => async () => assert.equal((await stop(instance.handle)).cleanup.completed, true),
			),
		);
	}
});
