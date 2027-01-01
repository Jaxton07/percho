import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { resizeImage } from "@earendil-works/pi-coding-agent";
import {
	type DisplayImage,
	encodeLanImage,
	isImageInput,
	isReferenceImage,
	type ReferenceImage,
	type SessionMessage,
	type SessionMeta,
} from "@percho/shared";
import imageSize from "buffer-image-size";
import { DISPLAY_IMAGE_BYTES } from "../session/media-store";
import { type LanImageKind, lanImageKind } from "./sanitize";

const MAX_INPUT_BASE64 = Math.ceil(DISPLAY_IMAGE_BYTES / 3) * 4;
const MAX_OUTPUT_BASE64 = 128 * 1024;
const MAX_SIDE = 256;
const MAX_PIXELS = 16 * 1024 * 1024;
const THUMBNAIL_COUNT = 64;
const REQUEST_COUNT = 32;
const SEARCH_MESSAGES = 512;
const SEARCH_BASE64 = 64 * 1024 * 1024;
const RASTER_TYPES = new Map([
	["image/png", "png"],
	["image/jpeg", "jpg"],
	["image/webp", "webp"],
	["image/bmp", "bmp"],
]);

export type LanImageBytes = { bytes: Buffer; mimeType: string };

function usableImage(meta: SessionMeta, kind: LanImageKind, value: unknown): value is DisplayImage {
	if (isImageInput(value))
		return RASTER_TYPES.has(value.mimeType) && value.data.length > 0 && value.data.length <= MAX_INPUT_BASE64;
	return (
		kind === "shown" &&
		isReferenceImage(value) &&
		value.ownerSessionId === meta.sessionId &&
		RASTER_TYPES.has(value.mimeType) &&
		/^asset:[a-f0-9]{64}$/.test(value.id) &&
		value.revision === value.id.slice(6) &&
		(value.byteLength === undefined || value.byteLength <= DISPLAY_IMAGE_BYTES)
	);
}

async function resize(source: LanImageBytes): Promise<LanImageBytes | undefined> {
	const { bytes, mimeType } = source;
	if (!bytes.length || bytes.length > DISPLAY_IMAGE_BYTES || !RASTER_TYPES.has(mimeType)) return;
	// Probe dimensions and the actual format before running the WASM decoder.
	// GIF is excluded: its canvas dimensions do not bound individual frames.
	const { width, height, type } = imageSize(bytes);
	if (type !== RASTER_TYPES.get(mimeType) || width < 1 || height < 1 || width * height > MAX_PIXELS) return;
	if (type === "webp" && bytes.toString("ascii", 12, 16) === "VP8X" && (bytes[20] ?? 0) & 0x02) return; // An animated WebP can contain more than one image-sized frame.
	// Never use resizeImage's passthrough fast path, even for a small original.
	// This is orientation-independent; for 1×1 only the byte limit can force re-encoding.
	const largest = Math.max(width, height);
	const maxSide = Math.min(MAX_SIDE, Math.max(1, largest - 1));
	if ((Math.min(width, height) * maxSide) / largest < 0.5) return;
	// For a tiny 1×1 image, the SDK compares encoded size before encoding. Pad
	// after the format's end (never returned) to force the encoder even if the
	// new file headers cannot fit in the original's byte budget.
	const maxBytes = largest === 1 ? 1024 : MAX_OUTPUT_BASE64;
	const input = largest === 1 && bytes.length < 768 ? Buffer.concat([bytes], 768) : bytes;
	const image = await resizeImage(input, mimeType, { maxWidth: maxSide, maxHeight: maxSide, maxBytes });
	if (
		image?.wasResized &&
		image.data.length <= MAX_OUTPUT_BASE64 &&
		/^(image\/png|image\/jpeg)$/.test(image.mimeType)
	)
		return { bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType };
}

/** Handles are reproducible against current trusted history; the cache never holds originals. */
export class LanImages {
	private readonly key = randomBytes(32);
	private readonly thumbnails = new Map<string, LanImageBytes>();
	private cacheEpoch = 0;
	private queued = 0;
	private tail = Promise.resolve();

	private id(meta: SessionMeta, kind: LanImageKind, image: DisplayImage): string {
		const hash = createHmac("sha256", this.key);
		hash.update(JSON.stringify([meta.sessionId, meta.cwd, meta.sessionFile ?? "", kind, image.mimeType]));
		if (isReferenceImage(image)) hash.update(`asset\0${image.id}`);
		else hash.update("inline\0").update(image.data);
		const slot = hash.digest("hex").slice(0, 16);
		return slot + this.seal(meta.sessionId, slot);
	}

	private seal(sessionId: string, slot: string) {
		return createHmac("sha256", this.key)
			.update(JSON.stringify(["lan-thumbnail", sessionId, slot]))
			.digest("hex")
			.slice(0, 16);
	}

	/** Reject arbitrary routes before reading even the session catalog. */
	issuedForSession(sessionId: string, id: string): boolean {
		return timingSafeEqual(Buffer.from(this.seal(sessionId, id.slice(0, 16))), Buffer.from(id.slice(16)));
	}

	project(meta: SessionMeta, kind: LanImageKind, value: unknown) {
		if (!usableImage(meta, kind, value)) return;
		const data = encodeLanImage(meta.sessionId, this.id(meta, kind, value));
		if (data) return { data, mimeType: value.mimeType };
	}

	find(meta: SessionMeta, id: string, messages: readonly SessionMessage[]): DisplayImage | undefined {
		// Search beyond the wire tail so normal live scrolling does not invalidate
		// recent handles as messages arrive; bound work even on a hostile or huge history.
		let remaining = SEARCH_BASE64;
		const lower = Math.max(0, messages.length - SEARCH_MESSAGES);
		for (let index = messages.length - 1; index >= lower; index--) {
			const message = messages[index];
			if (!message || (message.role !== "user" && message.role !== "image")) continue;
			const kind = lanImageKind(message);
			for (const image of message.images) {
				if (!kind || !usableImage(meta, kind, image)) continue;
				if (isImageInput(image)) {
					if (image.data.length > remaining) continue;
					remaining -= image.data.length;
				}
				if (this.id(meta, kind, image) === id) return image;
			}
		}
	}

	/** One SDK decoder at a time, but queue ordinary parallel browser fetches. */
	queue<T>(work: () => Promise<T>): Promise<T> | undefined {
		if (this.queued >= REQUEST_COUNT) return;
		this.queued++;
		const next = this.tail.then(work).finally(() => {
			this.queued--;
		});
		this.tail = next.then(
			() => {},
			() => {},
		);
		return next;
	}

	clearCache() {
		this.cacheEpoch++;
		this.thumbnails.clear();
	}

	async thumbnail(
		id: string,
		image: DisplayImage,
		readAsset: (image: ReferenceImage) => Promise<LanImageBytes | undefined>,
	): Promise<LanImageBytes | undefined> {
		// Asset reads verify actual store ownership and integrity even if a thumbnail
		// for the reference is cached. Never read an asset by its LAN id.
		const epoch = this.cacheEpoch;
		const asset = isReferenceImage(image) ? await readAsset(image) : undefined;
		if (isReferenceImage(image) && (!asset || asset.mimeType !== image.mimeType)) return;
		const cached = this.thumbnails.get(id);
		if (cached) {
			this.thumbnails.delete(id);
			this.thumbnails.set(id, cached);
			return cached;
		}
		const source =
			asset ??
			(isImageInput(image)
				? { bytes: Buffer.from(image.data, "base64"), mimeType: image.mimeType }
				: undefined);
		const result = source && (await resize(source).catch(() => undefined));
		if (!result || epoch !== this.cacheEpoch) return;
		if (this.thumbnails.size >= THUMBNAIL_COUNT) {
			const oldest = this.thumbnails.keys().next().value;
			if (oldest) this.thumbnails.delete(oldest);
		}
		this.thumbnails.set(id, result);
		return result;
	}
}
