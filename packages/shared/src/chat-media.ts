export const MARKDOWN_IMAGES = "percho-markdown-images";
export type MarkdownImages = { path: string; asset: string }[];
export const mediaTypes: Record<string, string> = {
	mp4: "video/mp4",
	m4v: "video/mp4",
	mov: "video/quicktime",
	webm: "video/webm",
	mkv: "video/x-matroska",
	wav: "audio/wav",
	mp3: "audio/mpeg",
	m4a: "audio/mp4",
	ogg: "audio/ogg",
	opus: "audio/ogg",
	flac: "audio/flac",
	aac: "audio/aac",
	bmp: "image/bmp",
	png: "image/png",
	jpg: "image/jpeg",
	jpeg: "image/jpeg",
	gif: "image/gif",
	webp: "image/webp",
};
export function mediaType(target: string) {
	const ext = /\.([a-z0-9]+)$/i.exec(target)?.[1]?.toLowerCase();
	return ext && Object.hasOwn(mediaTypes, ext) ? mediaTypes[ext] : undefined;
}
export interface MediaInfo {
	mime: string;
	size: number;
	version: string;
}
export type MediaProblem = "denied" | "missing" | "unsupported" | "failed";
export interface MediaTicket extends MediaInfo {
	name: string;
	url: string;
	thumbnail?: string;
}
export interface MediaRequest {
	target: string;
	version?: string;
	offset?: number;
	asset?: string;
	thumbnail?: boolean;
}
export interface MediaChunk extends MediaInfo {
	data?: string;
	thumbnail?: string;
}
