import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { audioPaths, availablePack, installedPaths, installLatest, verified } from "./pack";
import { type Download, latestRelease, parseRelease, type Release, releases } from "./release";
import legacy from "./release.json";

function response(data: unknown) {
	async function* body() {
		const bytes = Buffer.from(JSON.stringify(data));
		yield bytes.subarray(0, 12);
		yield bytes.subarray(12);
	}
	return { ok: true, body: body() };
}

it("coalesces settings queries and never downloads binaries on a version check", async () => {
	const download = vi.fn(async () => response(legacy));
	const [tts, asr] = await Promise.all([
		availablePack("/unused", "tts", download),
		availablePack("/unused", "asr", download),
	]);
	expect(tts).toEqual({ version: legacy.tag, model: "matcha-calibrated8", modelBytes: 30143847 });
	expect(asr.model).toBe("x-asr-480");
	expect(download).toHaveBeenCalledExactlyOnceWith(
		`${releases}/latest/download/index.json`,
		expect.objectContaining({ credentials: "omit", cache: "no-store" }),
	);
});

it.each([
	{ tag: "v1.2.3-beta.1" },
	{ tag: "../v1.2.3" },
	{ tag: "v01.2.3" },
	{ protocol: 2 },
	{ models: { tts: "absent" } },
	{ models: { asr: "runtime-linux-x64" } },
])("rejects incompatible indexes %j", (invalid) => {
	expect(() => parseRelease(JSON.stringify({ ...legacy, ...invalid }))).toThrow();
});

it.each([
	{ name: "../../archive" },
	{ bytes: -1 },
	{ bytes: 2 ** 32 },
	{ digest: "1234" },
	{ files: {} },
	{ files: { "model.bin": "wrong" } },
	...["../file", "nested/file", "C:\\path", "--flag", "CON.txt", "name*"].map((file) => ({
		files: { [file]: "a".repeat(64) },
	})),
])("rejects unsafe archive metadata %j", (invalid) => {
	const asset = { ...legacy.assets["x-asr-480"], ...invalid };
	expect(() => parseRelease(JSON.stringify({ ...legacy, assets: { "x-asr-480": asset } }))).toThrow();
});
it("bounds streamed metadata before attempting to parse it", async () => {
	await expect(
		latestRelease(async () => response("x".repeat(256 * 1024)), new AbortController().signal),
	).rejects.toThrow("Oversized");
});

const target = `${process.platform}-${process.arch}`;
const runtime = `runtime-${target}`;
const exe = process.platform === "win32" ? "percho-audio.exe" : "percho-audio";
const digest = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture(tag: string): Release {
	function asset(name: string, file: string) {
		const hash = digest(name + tag);
		return { name, digest: hash, files: { [file]: hash }, bytes: 20 };
	}
	return {
		protocol: 1,
		tag,
		models: { tts: "reader", asr: "recognizer" },
		assets: {
			[runtime]: asset(runtime, exe),
			reader: asset("reader", "reader.onnx"),
			recognizer: asset("recognizer", "recognizer.onnx"),
		},
	};
}

let root: string;
beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "audio-release-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

async function stage(release: Release, kind: "tts" | "asr") {
	const paths = audioPaths(root, kind, target, release);
	for (const pack of [paths.runtime, paths.model]) {
		await mkdir(pack.dir, { recursive: true });
		for (const file of Object.keys(pack.files)) {
			await writeFile(join(pack.dir, file), pack.name + release.tag, { mode: 0o755 });
		}
	}
}

function install(kind: "tts" | "asr", download: Download, signal = new AbortController().signal) {
	return installLatest(root, kind, download, signal, () => {});
}

it("uses the tag from latest for both archive URLs, reuses verified content, and switches each feature separately", async () => {
	const initial = fixture("v0.9.0");
	const download = vi.fn(async (url: string) =>
		url.endsWith("index.json") ? response(initial) : response("bad"),
	);
	expect((await installedPaths(root, "tts"))?.tag).toBe(legacy.tag);
	await expect(install("tts", download)).rejects.toThrow("audio pack");
	expect(download.mock.calls[1]?.[0]).toBe(`${releases}/download/v0.9.0/${runtime}.tar.gz`);
	await stage(initial, "asr");
	await install("asr", download);
	await expect(install("tts", download)).rejects.toThrow("audio pack");
	expect(download.mock.calls.at(-1)?.[0]).toBe(`${releases}/download/v0.9.0/reader.tar.gz`);
	await stage(initial, "tts");
	await install("tts", download);
	const newer = fixture("v0.10.0");
	await stage(newer, "tts");
	const latest = vi.fn(async () => response(newer));
	await install("tts", latest);
	expect(latest).toHaveBeenCalledOnce();
	const reader = await installedPaths(root, "tts");
	const decoder = await installedPaths(root, "asr");
	if (!reader || !decoder) throw new Error("Missing installation");
	expect(reader.tag).toBe(newer.tag);
	expect(decoder.tag).toBe(initial.tag);
	expect(await verified(reader)).toBe(true);
	expect(await verified(decoder)).toBe(true);
	const oldReader = audioPaths(root, "tts", target, initial);
	await expect(readdir(oldReader.model.dir)).rejects.toMatchObject({ code: "ENOENT" });
	await stage(newer, "asr");
	await install("asr", latest);
	await expect(readdir(decoder.runtime.dir)).rejects.toMatchObject({ code: "ENOENT" });
	expect(await verified(reader)).toBe(true);
	await expect(install("tts", download)).rejects.toThrow("downgrade");
	expect((await installedPaths(root, "tts"))?.tag).toBe(newer.tag);
});

it("retains the usable pair on cancellation, failed verification or incompatible releases", async () => {
	const first = fixture("v1.0.0");
	await stage(first, "tts");
	await install("tts", async () => response(first));
	const newer = fixture("v1.1.0");
	await stage(newer, "asr");
	const cancel = new AbortController();
	await expect(
		install(
			"tts",
			async (url) => {
				if (url.endsWith("index.json")) return response(newer);
				cancel.abort();
				return response("cancel");
			},
			cancel.signal,
		),
	).rejects.toThrow();
	await expect(
		install("tts", async (url) => (url.endsWith("index.json") ? response(newer) : response("bad"))),
	).rejects.toThrow();
	await expect(install("tts", async () => response({ ...newer, protocol: 2 }))).rejects.toThrow();
	await expect(install("tts", async () => response({ ...newer, tag: first.tag }))).rejects.toThrow(
		"same tag",
	);
	const active = await installedPaths(root, "tts");
	if (!active) throw new Error("Missing installation");
	expect(active.tag).toBe(first.tag);
	expect(await verified(active)).toBe(true);
	expect(
		(await readdir(join(root, "audio"))).some(
			(name) => name.startsWith(".download-") || name.endsWith(".tmp"),
		),
	).toBe(false);
});
