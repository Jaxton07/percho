import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { open, realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, sep } from "node:path";
import { type MediaChunk, type MediaInfo, type MediaRequest, mediaType } from "@percho/shared";
import { resolvePathTarget } from "../path-target";
import type { ResizeMediaImage } from "../pi-backend";

function matches(mime: string, bytes: Buffer) {
	const text = bytes.toString("latin1");
	switch (mime) {
		case "image/bmp":
			return text.startsWith("BM");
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
// Limit concurrent decoders even for a reply containing many images.
let resizing = Promise.resolve();
async function thumbnail(resizeImage: ResizeMediaImage, load: () => Promise<Buffer>, mime: string) {
	const work = resizing.then(async () => {
		const image = await resizeImage(await load(), mime, {
			maxWidth: 480,
			maxHeight: 480,
			maxBytes: 192 * 1024,
		});
		if (image && image.data.length <= 262144 && /^image\/(jpeg|png|webp|gif|bmp)$/.test(image.mimeType))
			return `data:${image.mimeType};base64,${image.data}`;
	});
	resizing = work.then(
		() => {},
		() => {},
	);
	return work.catch(() => undefined);
}
export async function readMediaFile(
	cwd: string,
	request: MediaRequest,
	readAsset?: (digest: string) => Promise<{ bytes: Buffer; mimeType: string }>,
	resizeImage?: ResizeMediaImage,
): Promise<MediaChunk> {
	const { asset, target, version, offset } = request;
	if (asset !== undefined) {
		if (!readAsset || !/^[a-f0-9]{64}$/.test(asset) || (version !== undefined && version !== asset))
			throw Error("Denied");
		const { bytes, mimeType: mime } = await readAsset(asset);
		if (mime !== mediaType(target) || !mime.startsWith("image/")) throw Error("Unsupported");
		const info = { size: bytes.length, mime, version: asset };
		if (offset === undefined)
			return request.thumbnail && resizeImage
				? { ...info, thumbnail: await thumbnail(resizeImage, async () => bytes, mime) }
				: info;
		if (version !== asset || !Number.isSafeInteger(offset) || offset < 0 || offset >= bytes.length)
			throw Error("Invalid range");
		return { ...info, data: bytes.subarray(offset, offset + 512 * 1024).toString("base64") };
	}
	const { info, bytes } = await mediaBytes(cwd, request);
	if (
		request.thumbnail &&
		resizeImage &&
		offset === undefined &&
		info.mime.startsWith("image/") &&
		info.size <= 10 * 1024 * 1024
	) {
		return {
			...info,
			thumbnail: await thumbnail(
				resizeImage,
				async () => {
					const { bytes } = await mediaBytes(cwd, { target, version: info.version, offset: 0 }, info.size);
					if (!bytes || bytes.length !== info.size) throw Error("Truncated");
					return bytes;
				},
				info.mime,
			),
		};
	}
	return { ...info, data: bytes?.toString("base64") };
}
