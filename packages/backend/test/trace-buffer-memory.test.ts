import { execFile } from "node:child_process";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { build } from "esbuild";
import { expect, it } from "vitest";

it("does not retain queue metadata as accepted event count grows during a permanent disk stall", async () => {
	const base = fileURLToPath(new URL("../../../.local/tmp/trace-buffer-memory/", import.meta.url));
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	try {
		const script = join(root, "stress.mjs");
		await build({
			entryPoints: [fileURLToPath(new URL("./fixtures/trace-buffer-stress.ts", import.meta.url))],
			bundle: true,
			platform: "node",
			format: "esm",
			outfile: script,
		});
		const { stdout } = await promisify(execFile)(process.execPath, ["--expose-gc", script, root], {
			timeout: 20000,
		});
		const usage = JSON.parse(stdout);
		expect(usage.dropped).toBeGreaterThan(900000);
		expect(usage.payload).toBeLessThanOrEqual(8192);
		// A million discarded events must not leave a growing container behind the payload budget.
		expect(usage.growth).toBeLessThan(4 * 1024 ** 2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
}, 25000);
