import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { audioPaths, installPack, verified } from "./pack";
import release from "./release.json";

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "percho-audio-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it.each(["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "win32-x64"])(
	"shares only the pinned runtime on %s",
	(target) => {
		const tts = audioPaths(root, "tts", target);
		const asr = audioPaths(root, "asr", target);
		expect(tts.runtime.dir).toBe(asr.runtime.dir);
		expect(tts.model.dir).not.toBe(asr.model.dir);
		expect(tts.binary.endsWith(".exe")).toBe(target.startsWith("win32"));
		for (const asset of [tts.runtime, tts.model, asr.model]) {
			expect(asset.digest).toMatch(/^[0-9a-f]{64}$/);
			expect(asset.bytes).toBeGreaterThan(1000000);
			expect(Object.keys(asset.files)).toContain("NOTICE.md");
			expect(Object.values(asset.files).every((x) => /^[0-9a-f]{64}$/.test(x))).toBe(true);
		}
	},
);
it("fails closed on an unsupported platform", () => {
	expect(() => audioPaths(root, "tts", "unknown")).toThrow("Unsupported");
});
it("rejects truncated, oversized and wrong digest archives without publishing and cleans up", async () => {
	const paths = audioPaths(root, "tts", "darwin-arm64");
	paths.runtime.bytes = 2;
	await mkdir(paths.runtime.dir, { recursive: true });
	const original = join(paths.runtime.dir, "percho-audio");
	await writeFile(original, "old");
	expect(await verified(paths)).toBe(false);
	for (const size of [1, 2, 3]) {
		async function* body() {
			yield new Uint8Array(size);
		}
		const download = vi.fn(async () => ({ ok: true, body: body() }));
		await expect(installPack(paths, download, new AbortController().signal, () => {})).rejects.toThrow(
			/audio pack/,
		);
		expect(download).toHaveBeenCalledWith(
			`https://github.com/Jaxton07/percho-audio/releases/download/${release.tag}/runtime-darwin-arm64.tar.gz`,
			expect.objectContaining({ credentials: "omit" }),
		);
		expect(await readFile(original, "utf8")).toBe("old");
		expect(await readdir(join(root, "audio"))).toHaveLength(1);
	}
});
it("skips intact assets and detects a later change before spawning", async () => {
	const paths = audioPaths(root, "tts", "darwin-arm64");
	for (const pack of [paths.runtime, paths.model]) {
		await mkdir(pack.dir, { recursive: true });
		pack.files = { data: createHash("sha256").update("verified").digest("hex") };
		await writeFile(join(pack.dir, "data"), "verified");
	}
	const download = vi.fn();
	expect(await verified(paths)).toBe(true);
	await installPack(paths, download, new AbortController().signal, () => {});
	expect(download).not.toHaveBeenCalled();
	await writeFile(join(paths.runtime.dir, "data"), "changed");
	expect(await verified(paths)).toBe(false);
	const abort = new AbortController();
	abort.abort();
	await expect(installPack(paths, download, abort.signal, () => {})).rejects.toThrow();
	expect(download).not.toHaveBeenCalled();
});
