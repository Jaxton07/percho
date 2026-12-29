import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { chmod, lstat, mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import release from "./release.json";

export type Feature = "asr" | "tts";
interface Asset {
	name: string;
	bytes: number;
	digest: string;
	files: Record<string, string>;
}
interface Pack extends Asset {
	dir: string;
}
export interface AudioPaths {
	runtime: Pack;
	model: Pack;
	binary: string;
}
const assets: Record<string, Asset> = release.assets;
const origin = `https://github.com/Jaxton07/percho-audio/releases/download/${release.tag}`;

export function audioPaths(
	root: string,
	kind: Feature,
	target = `${process.platform}-${process.arch}`,
): AudioPaths {
	const pack = (key: string) => {
		const meta = assets[key];
		if (!meta || release.protocol !== 1) throw new Error("Unsupported audio runtime");
		return { ...meta, dir: join(root, "audio", `${meta.name}-${meta.digest.slice(0, 16)}`) };
	};
	const runtime = pack(`runtime-${target}`);
	const model = pack(kind === "tts" ? "matcha-calibrated8" : "x-asr-480");
	const binary = join(runtime.dir, target.startsWith("win32-") ? "percho-audio.exe" : "percho-audio");
	return { runtime, model, binary };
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

type Download = (
	url: string,
	init: { signal: AbortSignal; credentials: "omit" },
) => Promise<{ ok: boolean; body: AsyncIterable<Uint8Array> | null }>;

async function unpack(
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
		const response = await download(`${origin}/${name}.tar.gz`, { signal, credentials: "omit" });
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
		if (files["percho-audio"]) await chmod(join(dir, "percho-audio"), 0o755);
		if (!(await valid(pack, dir))) throw new Error("Audio file verification failed");
		if (name.startsWith("runtime-")) {
			const exe = join(dir, process.platform === "win32" ? "percho-audio.exe" : "percho-audio");
			const info = await promisify(execFile)(exe, ["version"], { signal, windowsHide: true, timeout: 10000 });
			if (info.stdout.trim() !== `percho-audio ${release.tag.slice(1)} protocol 1`)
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
			if (!(await valid(runtime))) await unpack(runtime, download, signal, report);
		});
		runtimeInstall = install.catch(() => {});
		await install;
		completed += runtime.bytes;
		report(0);
	}
	signal.throwIfAborted();
	if (needModel) await unpack(model, download, signal, report);
	signal.throwIfAborted();
	progress(100);
}
