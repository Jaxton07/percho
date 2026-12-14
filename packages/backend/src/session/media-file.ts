import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { type MediaInfo, mediaType } from "@percho/shared";
import { resolvePathTarget } from "../path-target";

function matches(mime: string, bytes: Buffer) {
	const text = bytes.toString("latin1");
	switch (mime) {
		case "image/png":
			return text.startsWith("\x89PNG\r\n\x1a\n");
		case "image/jpeg":
			return text.startsWith("\xff\xd8\xff");
		case "image/gif":
			return /^GIF8[79]a/.test(text);
		case "image/webp":
			return text.startsWith("RIFF") && text.slice(8, 12) === "WEBP";
		case "audio/wav":
			return text.startsWith("RIFF") && text.slice(8, 12) === "WAVE";
		case "audio/ogg":
			return text.startsWith("OggS");
		case "audio/flac":
			return text.startsWith("fLaC");
		case "audio/mpeg":
		case "audio/aac":
			return text.startsWith("ID3") || (bytes[0] === 255 && ((bytes[1] ?? 0) & 224) === 224);
		case "video/webm":
		case "video/x-matroska":
			return text.startsWith("\x1aE\xdf\xa3");
		default:
			return ["ftyp", "moov", "mdat", "wide"].includes(text.slice(4, 8));
	}
}

export interface FileRequest {
	target: string;
	version?: string;
	offset?: number;
}
export async function mediaBytes(
	cwd: string | null,
	{ target, version, offset }: FileRequest,
	limit = 512 * 1024,
) {
	const path = cwd ? resolvePathTarget(target, cwd) : target;
	if (!isAbsolute(path) || /^[\\/]{2}/.test(path)) throw Error("Denied");
	const root = cwd ? await realpath(cwd) : null;
	const file = await realpath(path);
	if (root) {
		const rel = relative(root, file);
		if (isAbsolute(rel) || rel === ".." || rel.startsWith(`..${sep}`)) throw Error("Denied");
	}
	const mime = mediaType(file);
	if (!mime || mime !== mediaType(path)) throw Error("Unsupported");
	const before = await stat(file, { bigint: true });
	if (!before.isFile()) throw Error("Denied");
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const meta = await handle.stat({ bigint: true });
		if (meta.dev !== before.dev || meta.ino !== before.ino || (await realpath(path)) !== file)
			throw Error("Changed");
		const size = Number(meta.size);
		const id = createHash("sha256")
			.update(
				JSON.stringify([
					file,
					String(meta.dev),
					String(meta.ino),
					String(meta.ctimeNs),
					String(meta.mtimeNs),
					size,
				]),
			)
			.digest("hex");
		if (version !== undefined && version !== id) throw Error("Changed");
		const info: MediaInfo = { version: id, size, mime };
		if (offset === undefined) {
			const head = Buffer.alloc(16);
			await handle.read(head, 0, 16, 0);
			if (!matches(mime, head)) throw Error("Unsupported");
			return { info };
		}
		if (version !== id || !Number.isSafeInteger(offset) || offset < 0 || offset >= size)
			throw Error("Invalid range");
		const bytes = Buffer.alloc(Math.min(limit, size - offset));
		const result = await handle.read(bytes, 0, bytes.length, offset);
		if (!result.bytesRead || (await handle.stat({ bigint: true })).ctimeNs !== meta.ctimeNs)
			throw Error("Changed");
		return { info, bytes: bytes.subarray(0, result.bytesRead) };
	} finally {
		await handle.close();
	}
}
export async function readMediaFile(cwd: string, request: FileRequest) {
	const { info, bytes } = await mediaBytes(cwd, request);
	return { ...info, data: bytes?.toString("base64") };
}
