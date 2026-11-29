import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cp, lstat, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

export const defaultRepo = resolve(import.meta.dirname, "../..");
export const verificationBase = (repo) => join(repo, ".local/tmp/desktop-verification");
export const pageUrl = (state) =>
	state.mode === "development"
		? `http://127.0.0.1:${state.server.port}/`
		: pathToFileURL(join(state.host, "out/renderer/index.html")).href;
export function validateMode(mode) {
	assert(["production-file", "development"].includes(mode), "Invalid verification mode");
}

/** Only participating verification operations share this short public-output lock. */
export async function withOutputLock(repo, work) {
	const base = verificationBase(repo);
	await mkdir(base, { recursive: true, mode: 0o700 });
	const lock = join(base, "output.lock");
	try {
		await mkdir(lock, { mode: 0o700 });
	} catch (error) {
		if (error.code === "EEXIST")
			throw Object.assign(new Error("Verification output is busy; another preparation or freeze owns it"), {
				code: "OUTPUT_BUSY",
			});
		throw error;
	}
	let release = true;
	try {
		await writeFile(join(lock, "owner.json"), JSON.stringify({ pid: process.pid }), { mode: 0o600 });
		return await work();
	} catch (error) {
		if (error.cleanupResult?.completed === false) release = false;
		throw error;
	} finally {
		if (release) await rm(lock, { recursive: true });
	}
}

async function hashTree(directory, hash = createHash("sha256"), prefix = "") {
	for (const name of (await readdir(directory)).sort()) {
		const path = join(directory, name);
		const stat = await lstat(path);
		assert(!stat.isSymbolicLink(), "Built output must not contain symlinks");
		if (stat.isDirectory()) await hashTree(path, hash, `${prefix}${name}/`);
		else {
			hash.update(`${prefix}${name}\0`);
			hash.update(await readFile(path));
		}
	}
	return hash;
}
export async function outputDigest(host) {
	return (await hashTree(join(host, "out"))).digest("hex");
}
export async function freezeOutput(repo, host) {
	const source = join(repo, "packages/desktop");
	await Promise.all(
		["main/index.js", "preload/index.cjs", "renderer/index.html"].map((file) =>
			readFile(join(source, "out", file)),
		),
	).catch((error) => {
		if (error.code === "ENOENT")
			throw new Error("Missing built output; run explicit preparation or npm run build before starting");
		throw error;
	});
	const before = await outputDigest(source);
	await mkdir(host);
	for (const part of ["out", "build", "resources"])
		await cp(join(source, part), join(host, part), { recursive: true });
	const sha256 = await outputDigest(host);
	assert.equal(sha256, before, "Built output changed while freezing; prepare again");
	return {
		sha256,
		sourceCommit: null,
		source: join(source, "out"),
		note: "Frozen output digest; source revision not attested",
	};
}
