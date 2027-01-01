// Run from any cwd: node scripts/performance/chat-stream.mjs
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";

// This CPU-only benchmark bundles pure reducer/projection code, no SDK or user services.
const root = fileURLToPath(new URL("../../.local/tmp/general-optimization/stream/", import.meta.url));
await mkdir(root, { recursive: true, mode: 0o700 });
const instance = await mkdtemp(join(root, "chat-stream-"));
try {
	const bundle = join(instance, "workload.mjs");
	await build({
		entryPoints: [fileURLToPath(new URL("./chat-stream.ts", import.meta.url))],
		outfile: bundle,
		bundle: true,
		platform: "node",
		format: "esm",
	});
	await import(pathToFileURL(bundle).href);
} finally {
	await rm(instance, { recursive: true, force: true });
}
