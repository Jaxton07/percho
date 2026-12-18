import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, unlink } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { finishCleanup } from "./test-cleanup.mjs";

test("a real filesystem cleanup failure cannot skip closing another owned listener", async () => {
	const base = resolve(import.meta.dirname, "../../.local/tmp/verification-cleanup-tests");
	await mkdir(base, { recursive: true });
	const directory = await mkdtemp(join(base, "case-"));
	const server = createServer((_request, response) => response.end("owned"));
	await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
	const port = server.address().port;
	let failure;
	try {
		try {
			await finishCleanup([
				() => unlink(join(directory, "absent")),
				() => new Promise((resolve, reject) => server.close((error) => (error ? reject(error) : resolve()))),
			]);
		} catch (error) {
			failure = error;
		}
		assert.equal(server.listening, false, "One real cleanup error must not strand the other service");
		assert(failure instanceof AggregateError);
		assert.equal(failure.errors[0].code, "ENOENT");
		await assert.rejects(fetch(`http://127.0.0.1:${port}/`, { signal: AbortSignal.timeout(3000) }));
	} finally {
		server.closeAllConnections();
		if (server.listening) await new Promise((resolve) => server.close(resolve));
		await rm(directory, { recursive: true });
	}
});
