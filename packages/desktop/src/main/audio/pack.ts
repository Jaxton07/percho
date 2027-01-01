import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { isDeepStrictEqual, promisify } from "node:util";
import { type AudioPackInfo, compareRuntimeReleaseIds } from "@percho/shared";
import {
	type Asset,
	type Download,
	type Feature,
	latestRelease,
	parseRelease,
	type Release,
	releases,
} from "./release";
import legacy from "./release.json";

export type { Feature } from "./release";

interface Pack extends Asset {
	dir: string;
}
export interface AudioPaths {
	tag: string;
	runtime: Pack;
	model: Pack;
	binary: string;
}

const platform = `${process.platform}-${process.arch}`;

export function audioPaths(
	root: string,
	kind: Feature,
	target = platform,
	release: Release = legacy,
): AudioPaths {
	const pack = (key: string) => {
		const meta = release.assets[key];
		if (!meta || release.protocol !== 1) throw new Error("Unsupported audio runtime or model");
		return { ...meta, dir: join(root, "audio", `${meta.name}-${meta.digest.slice(0, 16)}`) };
	};
	const runtime = pack(`runtime-${target}`);
	const model = pack(release.models?.[kind] ?? (kind === "tts" ? "matcha-calibrated8" : "x-asr-480"));
	const executable = target.startsWith("win32-") ? "percho-audio.exe" : "percho-audio";
	if (!runtime.files[executable]) throw new Error("Missing audio binary");
	return { tag: release.tag, runtime, model, binary: join(runtime.dir, executable) };
}

function receipt(root: string, kind: Feature) {
	return join(root, "audio", `${kind}.json`);
}

// Before per-feature receipts, installations used the bundled v0.1.0 content hashes.
export async function installedPaths(root: string, kind: Feature) {
	try {
		const release = parseRelease(await readFile(receipt(root, kind), "utf8"));
		return audioPaths(root, kind, platform, release);
	} catch (error) {
		// A newly supported architecture need not exist in the legacy index.
		if (
			(error as NodeJS.ErrnoException).code === "ENOENT" &&
			Object.hasOwn(legacy.assets, `runtime-${platform}`)
		)
			return audioPaths(root, kind);
		return undefined;
	}
}

export function packInfo(paths: AudioPaths): AudioPackInfo {
	return { version: paths.tag, model: paths.model.name, modelBytes: paths.model.bytes };
}

export async function availablePack(root: string, kind: Feature, download: Download) {
	const latest = await latestRelease(download);
	return packInfo(audioPaths(root, kind, platform, latest));
}

async function valid(pack: Pack, dir = pack.dir) {
	try {
		if (!(await lstat(dir)).isDirectory()) return false;
		for (const [file, hash] of Object.entries(pack.files)) {
			const path = join(dir, file);
			const stat = await lstat(path);
			if (!stat.isFile() || (file === "percho-audio" && !(stat.mode & 0o100))) return false;
			const sum = createHash("sha256");
			for await (const chunk of createReadStream(path)) sum.update(chunk);
			if (sum.digest("hex") !== hash) return false;
		}
		return true;
	} catch {
		return false;
	}
}

export async function verified(paths: AudioPaths) {
	return (await valid(paths.runtime)) && (await valid(paths.model));
}

async function unpack(
	tag: string,
	pack: Pack,
	download: Download,
	signal: AbortSignal,
	progress: (bytes: number) => void,
) {
	const { name, bytes, digest, files } = pack;
	const parent = join(pack.dir, "..");
	await mkdir(parent, { recursive: true });
	const stage = await mkdtemp(join(parent, ".download-"));
	const archive = join(stage, "pack.tar.gz");
	const dir = join(stage, name);
	try {
		const response = await download(`${releases}/download/${tag}/${name}.tar.gz`, {
			signal,
			credentials: "omit",
		});
		const body = response.body;
		if (!response.ok || !body) throw new Error("Audio download failed");
		const hash = createHash("sha256");
		let received = 0;
		async function* checked(stream: AsyncIterable<Uint8Array>) {
			for await (const chunk of stream) {
				received += chunk.length;
				if (received > bytes) throw new Error("Oversized audio pack");
				hash.update(chunk);
				progress(received);
				yield chunk;
			}
		}
		await pipeline(checked(body), createWriteStream(archive), { signal });
		if (received !== bytes || hash.digest("hex") !== digest) throw new Error("Invalid audio pack");
		const tar =
			process.platform === "win32"
				? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
				: "/usr/bin/tar";
		await promisify(execFile)(
			tar,
			["-xzf", archive, "-C", stage, ...Object.keys(files).map((file) => `${name}/${file}`)],
			{
				signal,
				windowsHide: true,
				timeout: 180_000,
				env: { ...process.env, TAR_OPTIONS: "" },
			},
		);
		if (files["percho-audio"]) {
			const executable = join(dir, "percho-audio");
			if (!(await lstat(dir)).isDirectory() || !(await lstat(executable)).isFile())
				throw new Error("Invalid audio executable");
			await chmod(executable, 0o755);
		}
		if (!(await valid(pack, dir))) throw new Error("Audio file verification failed");
		if (name.startsWith("runtime-")) {
			const exe = join(dir, process.platform === "win32" ? "percho-audio.exe" : "percho-audio");
			const info = await promisify(execFile)(exe, ["version"], { signal, windowsHide: true, timeout: 10000 });
			if (info.stdout.trim() !== `percho-audio ${tag.slice(1)} protocol 1`)
				throw new Error("Incompatible runtime");
		}
		signal.throwIfAborted();
		await rm(pack.dir, { recursive: true, force: true });
		await rename(dir, pack.dir);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}

// Serialize only the common runtime. Either feature may finish or cancel independently.
let runtimeInstall = Promise.resolve();
export async function installPack(
	paths: AudioPaths,
	download: Download,
	signal: AbortSignal,
	progress: (percent: number) => void,
) {
	const { runtime, model } = paths;
	const needRuntime = !(await valid(runtime));
	const needModel = !(await valid(model));
	const total = (needRuntime ? runtime.bytes : 0) + (needModel ? model.bytes : 0);
	let completed = 0;
	const report = (bytes: number) => progress(Math.floor((99 * (completed + bytes)) / total));
	if (needRuntime) {
		const install = runtimeInstall.then(async () => {
			signal.throwIfAborted();
			if (!(await valid(runtime))) await unpack(paths.tag, runtime, download, signal, report);
		});
		runtimeInstall = install.catch(() => {});
		await install;
		completed += runtime.bytes;
		report(0);
	}
	signal.throwIfAborted();
	if (needModel) await unpack(paths.tag, model, download, signal, report);
	signal.throwIfAborted();
}

// Switch only this feature after both content-addressed packages have passed verification.
// Never let a failed or cancelled update select a half-installed runtime/model pair.
export async function installLatest(
	root: string,
	kind: Feature,
	download: Download,
	signal: AbortSignal,
	progress: (percent: number) => void,
) {
	const release = await latestRelease(download, signal);
	const paths = audioPaths(root, kind, platform, release);
	const current = await installedPaths(root, kind);
	signal.throwIfAborted();
	if (current) {
		const order = compareRuntimeReleaseIds(paths.tag, current.tag);
		if (order < 0) throw new Error("Audio downgrade refused");
		if (order === 0 && !isDeepStrictEqual(current, paths))
			throw new Error("Audio release changed under the same tag");
	}
	await installPack(paths, download, signal, progress);
	const active = receipt(root, kind);
	const temp = `${active}.${randomUUID()}.tmp`;
	try {
		await writeFile(temp, JSON.stringify(release), { flag: "wx", signal });
		signal.throwIfAborted();
		await rename(temp, active);
	} catch (error) {
		await rm(temp, { force: true });
		throw error;
	}
	if (current && current.tag !== paths.tag) {
		const other = await installedPaths(root, kind === "tts" ? "asr" : "tts");
		const keep = [paths.runtime.dir, paths.model.dir, other?.runtime.dir, other?.model.dir];
		for (const pack of [current.runtime, current.model]) {
			if (!keep.includes(pack.dir)) await retire(pack).catch(() => {});
		}
	}
	progress(100);
	return paths;
}

// Never prune a shared runtime or unrelated files added to a package directory.
async function retire(pack: Pack) {
	const files = await readdir(pack.dir);
	if (
		files.length !== Object.keys(pack.files).length ||
		files.some((name) => !Object.hasOwn(pack.files, name))
	)
		return;
	if (await valid(pack)) await rm(pack.dir, { recursive: true, force: true });
}
