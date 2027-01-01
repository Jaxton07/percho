import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { preparePackageCatalog, verifyPackagedCatalog } from "./package-catalog.mjs";

const snapshot = Buffer.from('{"packages":[]}\n');
const otherSnapshot = '{"packages":[]}';
const pin = {
	repository: "fixture/catalog",
	branch: "main",
	seedCommit: "abcd".repeat(10),
	sha256: createHash("sha256").update(snapshot).digest("hex"),
};
const noFetch = () => assert.fail("Expected offline preparation");

async function scratch(t) {
	const parent = join(import.meta.dirname, "../../.local/tmp/issue-243");
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, "release-seed-"));
	t.after(() => rm(root, { recursive: true, force: true }));
	return root;
}

test("stages an explicit exact local copy, then reuses it without network access", async (t) => {
	const root = await scratch(t);
	const localFile = join(root, "sibling-copy.json");
	const destination = join(root, "package-catalog/catalog-v1.json");
	const options = { destination, pin, fetchCatalog: noFetch };
	await writeFile(localFile, snapshot);
	assert.equal(await preparePackageCatalog({ ...options, localFile }), destination);
	assert.deepEqual(await readFile(destination), snapshot);
	assert.equal(await preparePackageCatalog(options), destination);

	// An invalid explicit local file must be rejected even with a valid seed already staged.
	await writeFile(localFile, otherSnapshot);
	await assert.rejects(preparePackageCatalog({ ...options, localFile }), /SHA-256 mismatch/);
	assert.deepEqual(await readFile(destination), snapshot);
});

test("fetches only the pinned commit and preserves a prior seed if the response does not match", async (t) => {
	const root = await scratch(t);
	const destination = join(root, "catalog-v1.json");
	await writeFile(destination, otherSnapshot);
	const prepare = (respond) =>
		preparePackageCatalog({
			destination,
			pin,
			fetchCatalog: async (url, { signal }) => {
				assert.equal(
					url,
					`https://raw.githubusercontent.com/fixture/catalog/${pin.seedCommit}/catalog-v1.json`,
				);
				assert.ok(signal instanceof AbortSignal);
				return respond();
			},
		});
	await assert.rejects(
		prepare(() => new Response("not the pinned snapshot")),
		/SHA-256 mismatch/,
	);
	assert.equal(await readFile(destination, "utf8"), otherSnapshot);
	await assert.rejects(
		prepare(() => new Response(null, { status: 404 })),
		/HTTP 404/,
	);
	assert.equal(await readFile(destination, "utf8"), otherSnapshot);
	await prepare(() => new Response(snapshot));
	assert.deepEqual(await readFile(destination), snapshot);
});

test("packaged verification requires the exact seed under the platform resource directory", async (t) => {
	const root = await scratch(t);
	for (const platform of ["darwin", "win32", "linux"]) {
		const app = join(root, platform);
		const resources = platform === "darwin" ? "Contents/Resources" : "resources";
		const seed = join(app, resources, "package-catalog/catalog-v1.json");
		await assert.rejects(verifyPackagedCatalog(app, platform, pin), { code: "ENOENT" });
		await mkdir(dirname(seed), { recursive: true });
		await writeFile(seed, snapshot);
		await verifyPackagedCatalog(app, platform, pin);
		await writeFile(seed, otherSnapshot);
		await assert.rejects(verifyPackagedCatalog(app, platform, pin), /SHA-256 mismatch/);
	}
});
