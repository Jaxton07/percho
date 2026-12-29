import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const name = "sherpa-onnx-x-asr-480ms-streaming-zipformer-transducer-zh-en-punct-int8-2026-06-05";
export const PACK_URL = `https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/${name}.tar.bz2`;
const bytes = 133895136;
const digest = "fa5f63d618e5a01526e275a358bb7772e403f84808a4769fba52cffd8160bf74";
const files = {
	"encoder.int8.onnx": "908596dcc137a73b95be908ca55e88caa1b3dbbe8027c171615f4b0609c5eb1e",
	"decoder.onnx": "a1cbc9eac2d5e3fb6617a218c67ad6daaa7f4e0fd225f08b2c22ab0413c8c257",
	"joiner.int8.onnx": "aedb7fa697b2ab43f20499826fff7c997eea7d67db77be97769aeeeb726e63b3",
	"tokens.txt": "b818a60878b9aae978cbb8ad594acbd403d76d1af2e31ef4197c84e2dbdba27c",
};

export interface SpeechPack {
	folder: string;
	key: string;
	name: string;
	bytes: number;
	digest: string;
	files: Record<string, string>;
}

const dictationPack: SpeechPack = { folder: "dictation", key: "x-asr-480", name, bytes, digest, files };

export function packDirectory(root: string, pack = dictationPack) {
	return join(root, pack.folder, `${pack.key}-${pack.digest.slice(0, 10)}`);
}

export async function verified(dir: string, pack = dictationPack) {
	try {
		for (const [file, hash] of Object.entries(pack.files)) {
			const sum = createHash("sha256");
			for await (const chunk of createReadStream(join(dir, file))) sum.update(chunk);
			if (sum.digest("hex") !== hash) return false;
		}
		return true;
	} catch {
		return false;
	}
}

/** Only fetch after consent. Bound the stream before unpacking and publish verified files together. */
export async function installPack(
	root: string,
	body: AsyncIterable<Uint8Array>,
	signal: AbortSignal,
	progress: (percent: number) => void,
	pack = dictationPack,
) {
	const { name, bytes, digest, files } = pack;
	const parent = join(root, pack.folder);
	await mkdir(parent, { recursive: true });
	const stage = await mkdtemp(join(parent, ".download-"));
	const archive = join(stage, "pack.tar.bz2");
	const dir = join(stage, "files");
	try {
		const hash = createHash("sha256");
		let received = 0;
		async function* checked() {
			for await (const chunk of body) {
				received += chunk.length;
				if (received > bytes) throw new Error("Oversized speech pack");
				hash.update(chunk);
				progress(Math.floor((received * 99) / bytes));
				yield chunk;
			}
		}
		await pipeline(checked(), createWriteStream(archive), { signal });
		if (received !== bytes || hash.digest("hex") !== digest) throw new Error("Invalid speech pack");
		progress(100);
		await mkdir(dir);
		const tar =
			process.platform === "win32"
				? join(process.env.SystemRoot ?? "C:\\Windows", "System32", "tar.exe")
				: "/usr/bin/tar";
		await promisify(execFile)(
			tar,
			[
				"-xjf",
				archive,
				"-C",
				dir,
				"--strip-components=1",
				...Object.keys(files).map((file) => `${name}/${file}`),
			],
			{ signal, windowsHide: true, timeout: 180_000, env: { ...process.env, TAR_OPTIONS: "" } },
		);
		if (!(await verified(dir, pack))) throw new Error("Speech pack verification failed");
		signal.throwIfAborted();
		const dest = packDirectory(root, pack);
		if (await verified(dest, pack)) return;
		await rm(dest, { recursive: true, force: true });
		await rename(dir, dest);
	} finally {
		await rm(stage, { recursive: true, force: true });
	}
}
