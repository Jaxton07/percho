/** 编辑器无关的输入内容；资源身份由 backend 分配，正文不携带 skill 全文。 */
export type ComposerPart =
	| { type: "text"; text: string }
	| { type: "skill"; id: string; label: string }
	| { type: "file"; path: string; label?: string; kind?: "file" | "directory" };

export function isComposerCommand(text: string) {
	return /^\s*\/[\w:-]+(?:\s|$)/u.test(text);
}

export const AUDIO_DURATION = 1200;
export const AUDIO_INLINE_LIMIT = 50 * 1024 * 1024;
export const AUDIO_REQUEST_LIMIT = 64 * 1024 * 1024;
export const AUDIO_FORMATS = {
	"audio/wav": "wav",
	"audio/mpeg": "mp3",
	"audio/mp4": "m4a",
	"audio/ogg": "ogg",
	"audio/webm": "webm",
} as const;
export function audioTime(seconds: number) {
	return `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
}

export interface AudioInfo {
	name: string;
	mimeType: string;
	duration: number;
}
export interface AudioInput extends AudioInfo {
	data: string;
}
export interface AudioReference extends AudioInfo {
	digest: string;
	decodedBytes: number;
	batch: string;
	provider: string;
}

export function parseAudioReferences(value: unknown): AudioReference[] {
	if (!Array.isArray(value)) throw Error("Invalid audio attachments");
	return value.map(parseAudioReference);
}

function parseAudioReference(value: unknown): AudioReference {
	if (!value || typeof value !== "object") throw Error("Invalid audio attachment");
	const item = value as AudioReference;
	if (
		typeof item.batch !== "string" ||
		typeof item.provider !== "string" ||
		typeof item.name !== "string" ||
		!Object.hasOwn(AUDIO_FORMATS, item.mimeType) ||
		typeof item.digest !== "string" ||
		!/^[a-f0-9]{64}$/.test(item.digest) ||
		!Number.isFinite(item.duration) ||
		item.duration <= 0 ||
		item.duration > AUDIO_DURATION ||
		!Number.isSafeInteger(item.decodedBytes) ||
		item.decodedBytes <= 0
	)
		throw Error("Invalid audio attachment");
	const { name, mimeType, duration, digest, decodedBytes, batch, provider } = item;
	return { name, mimeType, duration, digest, decodedBytes, batch, provider };
}

export type ReadAudioInfo = AudioInfo & { digest: string };

export function readAudioInfo(details: unknown): ReadAudioInfo | undefined {
	if (!details || typeof details !== "object" || !("perchoReadAudio" in details)) return;
	try {
		const { name, duration, mimeType, digest } = parseAudioReference(details.perchoReadAudio);
		return { name, duration, mimeType, digest };
	} catch {
		// A malformed reference in an imported transcript must not offer playback.
		return;
	}
}

export interface ComposerDocument {
	audio?: AudioReference[];
	version: 1;
	parts: ComposerPart[];
}

export const EMPTY_COMPOSER_DOCUMENT: ComposerDocument = { version: 1, parts: [] };

export function composerDocumentFromText(text: string): ComposerDocument {
	return text ? { version: 1, parts: [{ type: "text", text }] } : EMPTY_COMPOSER_DOCUMENT;
}

export function composerPartText(part: ComposerPart): string {
	return part.type === "text"
		? part.text
		: part.type === "skill"
			? part.label
			: `@${part.label ?? part.path}`;
}

/** 文件的展示名可以是相对路径；模型始终收到插入时绑定的绝对路径。 */
export function composerDocumentModelText(document: ComposerDocument): string {
	return document.parts
		.map((part) => (part.type === "file" ? `@${part.path}` : composerPartText(part)))
		.join("");
}

export function composerDocumentText(document: ComposerDocument): string {
	return document.parts.map(composerPartText).join("");
}

export function appendComposerDocument(current: ComposerDocument, next: ComposerDocument): ComposerDocument {
	return normalizeComposerDocument({
		version: 1,
		parts: [
			...current.parts,
			...(current.parts.length && next.parts.length ? [{ type: "text" as const, text: "\n" }] : []),
			...next.parts,
		],
	});
}

export function readComposerDocument(message: unknown): ComposerDocument | undefined {
	const value = (message as { perchoInput?: unknown } | null)?.perchoInput;
	if (value === undefined) return undefined;
	try {
		return parseComposerDocument(value);
	} catch {
		// An unknown history version must not reveal the expanded skill definitions as ordinary body.
		return composerDocumentFromText("[Unsupported composer input]");
	}
}

export function normalizeComposerDocument(document: ComposerDocument): ComposerDocument {
	const parts: ComposerPart[] = [];
	for (const part of document.parts) {
		if (part.type === "text") {
			if (!part.text) continue;
			const previous = parts.at(-1);
			if (previous?.type === "text") previous.text += part.text;
			else parts.push({ ...part });
		} else parts.push({ ...part });
	}
	return parts.length ? { version: 1, parts } : EMPTY_COMPOSER_DOCUMENT;
}

export function parseComposerDocument(value: unknown): ComposerDocument {
	if (!value || typeof value !== "object") throw new Error("Invalid composer document");
	const doc = value as Record<string, unknown>;
	if (doc.version !== 1 || !Array.isArray(doc.parts)) throw new Error("Invalid composer document");
	const parts = doc.parts.map((item: unknown): ComposerPart => {
		if (!item || typeof item !== "object") throw new Error("Invalid composer part");
		const part = item as Record<string, unknown>;
		if (part.type === "text" && typeof part.text === "string") return { type: "text", text: part.text };
		if (part.type === "skill" && typeof part.id === "string" && part.id && typeof part.label === "string") {
			return { type: "skill", id: part.id, label: part.label };
		}
		if (part.type === "file" && typeof part.path === "string" && part.path) {
			if (part.label !== undefined && typeof part.label !== "string") throw new Error("Invalid file label");
			// kind 只决定图标，认不出的值当作没有：不能让一个展示字段把整条消息变成占位符。
			return {
				type: "file",
				path: part.path,
				...(part.label === undefined ? {} : { label: part.label as string }),
				...(part.kind === "directory" ? { kind: "directory" as const } : {}),
			};
		}
		throw new Error("Invalid composer part");
	});
	const parsed = normalizeComposerDocument({ version: 1, parts });
	return doc.audio === undefined ? parsed : { ...parsed, audio: parseAudioReferences(doc.audio) };
}
