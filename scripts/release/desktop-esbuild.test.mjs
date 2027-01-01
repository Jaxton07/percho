import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { verifyDesktopEsbuild } from "./desktop-esbuild.mjs";
import { root } from "./plan.mjs";

test("acceptance rejects an Intel package without its own unpacked x64 compiler", async (t) => {
	const cases = join(root, ".local/tmp/desktop-esbuild-tests");
	await mkdir(cases, { recursive: true });
	const fixture = await mkdtemp(join(cases, "case-"));
	t.after(() => rm(fixture, { recursive: true, force: true }));
	const app = join(fixture, "Percho.app");
	const executable = join(app, "Contents/Resources/ui-plugin-compiler/esbuild");
	const verify = (arch) => verifyDesktopEsbuild(app, "darwin", arch);

	await assert.rejects(verify("x64"), /Missing or inaccessible UI plugin compiler for darwin-x64/);
	await mkdir(dirname(executable), { recursive: true });
	const header = Buffer.alloc(8);
	header.writeUInt32LE(0xfeedfacf, 0);
	header.writeUInt32LE(0x0100000c, 4);
	await writeFile(executable, header, { mode: 0o755 });
	await verify("arm64");
	await assert.rejects(verify("x64"), /Incorrect Mach-O architecture for UI plugin compiler for darwin-x64/);

	header.writeUInt32LE(0x01000007, 4);
	await writeFile(executable, header);
	await verify("x64");
	await assert.rejects(
		verify("arm64"),
		/Incorrect Mach-O architecture for UI plugin compiler for darwin-arm64/,
	);
});
