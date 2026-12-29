import { homedir } from "node:os";
import { basename, extname, resolve } from "node:path";
import {
	createReadToolDefinition,
	type ReadToolInput,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { AUDIO_FORMATS, mediaType } from "@percho/shared";
import type { ComposerInputBridge } from "./composer-input";
import { mediaBytes } from "./media-file";
import { fitsAudioInput, supportsAudio } from "./native-audio";

/** Keep Pi's normal read schema, tool permissions, image processing and text truncation. */
export function audioReadTool(
	cwd: string,
	autoResizeImages: boolean,
	bridge: ComposerInputBridge,
): ToolDefinition {
	const {
		renderCall: _call,
		renderResult: _result,
		...read
	} = createReadToolDefinition(cwd, { autoResizeImages });
	bridge.audioReadDescription = read.description;
	return {
		...read,
		// Let Pi activate read through the normal built-in selection, respecting -read.
		defaultActive: false,
		// The permission hook and execute must see the same expanded path.
		prepareArguments(args) {
			const params = args as ReadToolInput;
			if (typeof params?.path !== "string") return params;
			const type = mediaType(params.path);
			if (!type?.startsWith("audio/") && type !== "video/webm") return params;
			const path = params.path.replace(/^@/, "").replace(/^~(?=[/\\])/, () => homedir());
			return { ...params, path };
		},
		async execute(id, args, signal, update, ctx) {
			const params = args as ReadToolInput;
			const extension = extname(params.path).slice(1).toLowerCase();
			const mime = Object.entries(AUDIO_FORMATS).find(([, suffix]) => suffix === extension)?.[0];
			if (!mime && !mediaType(params.path)?.startsWith("audio/"))
				return read.execute(id, params, signal, update, ctx);
			const audio = bridge.audio;
			if (!audio?.canRead || !supportsAudio(ctx.model)) {
				const text = "This model cannot listen to audio files. The file was not opened.";
				return { content: [{ type: "text", text }], structuredContent: text, details: undefined };
			}
			if (!mime) throw Error("Unsupported audio format. Use WAV, MP3, M4A, OGG or audio-only WebM.");
			signal?.throwIfAborted();
			const target = resolve(ctx.cwd || cwd, params.path);
			const { info } = await mediaBytes(null, { target });
			if (!fitsAudioInput(info.size, mime)) throw Error("Audio exceeds the 50 MiB encoded size limit.");
			signal?.throwIfAborted();
			const { bytes } = await mediaBytes(null, { target, version: info.version, offset: 0 }, info.size);
			if (!bytes || bytes.length !== info.size) throw Error("Incomplete audio file.");
			const ref = await audio.storeRead(basename(target), mime, bytes, signal);
			const hundredths = Math.round(ref.duration * 100);
			const minutes = String(Math.floor(hundredths / 6000)).padStart(2, "0");
			const seconds = ((hundredths % 6000) / 100).toFixed(2).padStart(5, "0");
			const text = `Full audio file ${JSON.stringify(ref.name)} (${mime}, ${(hundredths / 100).toFixed(2)} s). Coverage 00:00–${minutes}:${seconds}. One audio attachment. No further read needed.`;
			return {
				content: [{ type: "text", text }],
				structuredContent: text,
				details: { perchoReadAudio: ref },
			};
		},
	};
}
