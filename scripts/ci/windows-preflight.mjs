import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

async function asar(root, fault) {
	const { createPackage } = await import("@electron/asar");
	const { asarEntries, verifyAsarDependency } = await import("../release/asar-dependency.mjs");
	const source = join(root, "archive input");
	const archive = join(root, "app with space.asar");
	const dependency = "node_modules/@earendil-works/pi-coding-agent/package.json";
	const entry = `node_modules/parent with space/${dependency}`;
	const manifest = join(source, entry);
	await mkdir(dirname(manifest), { recursive: true });
	await writeFile(join(source, "package.json"), "{}");
	if (fault !== "missing") {
		await writeFile(manifest, JSON.stringify({ version: fault === "version" ? "0.0.0" : "1.2.3" }));
	}
	try {
		await createPackage(source, archive);
		const [copy] = verifyAsarDependency(archive, asarEntries(archive), dependency, "1.2.3");
		assert.equal(copy.entry, entry, "ASAR verifier must find the nested dependency");
		return copy;
	} catch (error) {
		throw new Error(`Expected ASAR entry ${entry}: ${error.message}`, { cause: error });
	}
}

try {
	const {
		positionals: [probe, ...extra],
		values: { fault },
	} = parseArgs({
		allowPositionals: true,
		options: { fault: { type: "string" } },
	});
	const faults = { asar: ["missing", "version"], pipe: ["leaf-exits", "no-inherit"] };
	assert.ok(
		!extra.length && Object.hasOwn(faults, probe) && (fault === undefined || faults[probe].includes(fault)),
		"Usage: node scripts/ci/windows-preflight.mjs asar|pipe [--fault=<missing|version|leaf-exits|no-inherit>]",
	);
	if (probe === "pipe") assert.equal(process.platform, "win32", "Pipe preflight requires native Windows");
	const parent = fileURLToPath(new URL("../../.local/tmp/windows-preflight/", import.meta.url));
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, `${probe} probe `));
	let retain = false;
	try {
		const result =
			probe === "asar"
				? await asar(root, fault)
				: await (await import("./windows-pipe-preflight.mjs")).pipe(root, fault);
		retain = Boolean(result.cleanup?.errors.length);
		console.log(JSON.stringify({ probe, platform: process.platform, ...result }));
		if (result.failure) console.error(`Windows preflight: ${result.failure}`);
		if (retain)
			console.error(
				`Windows preflight cleanup could not confirm fixture absence: ${result.cleanup.errors.join("; ")}`,
			);
		if (retain || result.failure) process.exitCode = 1;
	} finally {
		if (!retain) await rm(root, { recursive: true, force: true });
	}
} catch (error) {
	console.error(`Windows preflight: ${error.message}`);
	process.exitCode = 1;
}
