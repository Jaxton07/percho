import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import catalogPin from "../../packages/desktop/build/package-catalog-pin.json" with { type: "json" };
import { sha256 } from "./run.mjs";

const catalogFile = "catalog-v1.json";
const resourcePath = `package-catalog/${catalogFile}`;
const stagedPath = join(import.meta.dirname, "../../packages/desktop/resources", resourcePath);
const fetchTimeoutMs = 30_000;
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

export async function preparePackageCatalog({
	localFile,
	destination = stagedPath,
	pin = catalogPin,
	fetchCatalog = fetch,
} = {}) {
	let bytes;
	let source;
	if (localFile !== undefined) {
		source = localFile;
		bytes = await readFile(localFile);
	} else {
		// An old staged copy may outlive a pin change. Only reuse it if it still matches.
		const stagedDigest = await sha256(destination).catch((error) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (stagedDigest === pin.sha256) return destination;
		source = `https://raw.githubusercontent.com/${pin.repository}/${pin.seedCommit}/${catalogFile}`;
		const response = await fetchCatalog(source, { signal: AbortSignal.timeout(fetchTimeoutMs) });
		if (!response.ok)
			throw new Error(`Package catalog seed download failed: HTTP ${response.status} (${source})`);
		bytes = Buffer.from(await response.arrayBuffer());
	}
	if (digest(bytes) !== pin.sha256) throw new Error(`Package catalog seed SHA-256 mismatch: ${source}`);

	const directory = dirname(destination);
	await mkdir(directory, { recursive: true });
	const staging = await mkdtemp(join(directory, ".seed-"));
	try {
		const temporaryFile = join(staging, catalogFile);
		await writeFile(temporaryFile, bytes);
		await rename(temporaryFile, destination);
	} finally {
		await rm(staging, { recursive: true, force: true });
	}
	return destination;
}

export async function verifyPackagedCatalog(app, platform, pin = catalogPin) {
	const resources = join(app, platform === "darwin" ? "Contents/Resources" : "resources");
	const seed = join(resources, resourcePath);
	if ((await sha256(seed)) !== pin.sha256) throw new Error(`Packaged catalog seed SHA-256 mismatch: ${seed}`);
}
