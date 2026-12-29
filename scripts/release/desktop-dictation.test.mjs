import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { verifyDesktopDictation } from "./desktop-dictation.mjs";
import { root } from "./plan.mjs";

test("requires the speech wrapper and the target native addon outside the asar", async (t) => {
	const parent = join(root, ".local/tmp");
	await mkdir(parent, { recursive: true });
	const app = await mkdtemp(join(parent, "dictation-test-"));
	t.after(() => rm(app, { recursive: true, force: true }));
	const dir = join(app, "Contents", "Resources", "dictation-runtime");
	const module = join(dir, "sherpa-onnx-darwin-arm64");
	await mkdir(module, { recursive: true });
	await writeFile(join(module, "sherpa-onnx.node"), "fixture");
	await assert.rejects(verifyDesktopDictation(app, "darwin", "arm64"), /sherpa-onnx.js/);
	await mkdir(join(dir, "sherpa-onnx-node"));
	await writeFile(join(dir, "sherpa-onnx-node", "sherpa-onnx.js"), "fixture");
	await verifyDesktopDictation(app, "darwin", "arm64");
	await assert.rejects(verifyDesktopDictation(app, "darwin", "x64"), /sherpa-onnx-darwin-x64/);
});
