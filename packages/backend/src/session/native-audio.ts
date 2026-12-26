import { createHash, randomUUID } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import type { AgentSession } from "@earendil-works/pi-coding-agent";
import {
	AUDIO_DURATION,
	AUDIO_INLINE_LIMIT,
	AUDIO_REQUEST_LIMIT,
	type AudioInput,
	type AudioReference,
	type ComposerDocument,
	parseComposerDocument,
} from "@percho/shared";
import { parseBuffer } from "music-metadata";
import type { SessionMediaStore } from "./media-store";
export function supportsAudio(model: Model<Api> | undefined) {
	return (
		model?.id === "gpt-6.3-astra" &&
		((model.provider === "openai" &&
			model.api === "openai-responses" &&
			model.baseUrl === "https://api.openai.com/v1") ||
			(model.provider === "openai-codex" &&
				model.api === "openai-codex-responses" &&
				model.baseUrl === "https://chatgpt.com/backend-api"))
	);
}

const containers: Record<string, RegExp> = {
	"audio/wav": /^WAVE$/i,
	"audio/mpeg": /^(MPEG|MP3)/i,
	"audio/webm": /^(EBML\/)?webm$/i,
	"audio/mp4": /(M4A|MP4|isom|iso2|dash)/i,
	"audio/ogg": /^ogg/i,
};
function checkBudget(refs: AudioReference[]) {
	if (refs.reduce((total, item) => total + item.decodedBytes, 0) > AUDIO_REQUEST_LIMIT)
		throw Error("audio_too_large");
}
async function describe(clip: AudioInput, batch: string, provider: string): Promise<AudioReference> {
	const { mimeType, name, data } = clip;
	if (!Object.hasOwn(containers, mimeType) || !name || /[\\/\0]/.test(name) || !data)
		throw Error("Invalid audio");
	if (data.length + `data:${mimeType};base64,`.length > AUDIO_INLINE_LIMIT) throw Error("audio_too_large");
	const bytes = Buffer.from(data, "base64");
	if (bytes.toString("base64") !== data) throw Error("Invalid audio encoding");
	const { format } = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
	if (
		!containers[mimeType]?.test(format.container ?? "") ||
		format.trackInfo?.some((track) => track.video) ||
		!format.sampleRate ||
		!format.numberOfChannels
	)
		throw Error("Unsupported audio container");
	const duration = format.duration;
	if (duration === undefined) throw Error("audio_invalid");
	if (!Number.isFinite(duration) || duration <= 0 || duration > AUDIO_DURATION)
		throw Error("audio_too_large");
	const decodedBytes = Math.max(
		bytes.length,
		Math.ceil(duration * format.sampleRate) * format.numberOfChannels * 2,
	);
	return {
		name,
		mimeType,
		duration,
		batch,
		provider,
		decodedBytes,
		digest: createHash("sha256").update(bytes).digest("hex"),
	};
}
export function messageAudio(message: unknown) {
	const doc = (message as { perchoInput?: ComposerDocument })?.perchoInput;
	return doc?.audio === undefined ? [] : (parseComposerDocument(doc).audio ?? []);
}
export async function readAudio(
	media: SessionMediaStore,
	owner: string,
	ref: AudioReference,
): Promise<AudioInput> {
	const { bytes, mimeType } = await media.readForDisplay(owner, ref.digest).catch(() => {
		throw Error("Audio unavailable or damaged");
	});
	if (mimeType !== ref.mimeType) throw Error("Invalid audio asset");
	return { mimeType, name: ref.name, duration: ref.duration, data: bytes.toString("base64") };
}
type Block = { type: string; text?: string; audio_url?: string };
type Payload = { model: string; input?: { role?: string; content?: Block[] }[] };
function userParts(body: Payload) {
	return Array.isArray(body.input)
		? body.input.filter((item) => item.role === "user" && Array.isArray(item.content))
		: [];
}

// Queued clips are private to this live session. Only committed user messages publish originals.
export class NativeAudio {
	private pending = new Map<string, { clips: AudioInput[]; refs: AudioReference[] }>();
	private unpublished = new Map<string, AudioInput[]>();
	private static readonly consentEntry = "percho.audio-consent.v1";
	private approved = new Set<string>();
	constructor(
		private session: AgentSession,
		private media: SessionMediaStore,
		private current: () => boolean,
	) {
		if (!this.context().length) return;
		for (const entry of session.sessionManager.getBranch()) {
			if (
				entry.type !== "custom" ||
				entry.customType !== NativeAudio.consentEntry ||
				!Array.isArray(entry.data)
			)
				continue;
			for (const key of entry.data) if (typeof key === "string") this.approved.add(key);
		}
	}
	private allReferences() {
		return [...this.context(), ...Array.from(this.pending.values()).flatMap((p) => p.refs)];
	}
	async stage(clips: AudioInput[]) {
		const model = this.session.model;
		if (!model || !supportsAudio(model)) throw Error("audio_unsupported");
		const batch = randomUUID();
		const refs: AudioReference[] = [];
		for (const clip of clips) {
			try {
				refs.push(await describe(clip, batch, model.provider));
			} catch (error) {
				if (error instanceof Error && error.message === "audio_too_large") throw error;
				throw Error("audio_invalid");
			}
			checkBudget(refs);
		}
		checkBudget([...this.allReferences(), ...refs]);
		if (
			!this.current() ||
			model.provider !== this.session.model?.provider ||
			!supportsAudio(this.session.model)
		)
			throw Error("audio_unsupported");
		this.pending.set(batch, { clips, refs });
		return refs;
	}
	context() {
		return this.session.messages.flatMap((m) => (m.role === "user" ? messageAudio(m) : []));
	}
	take(doc?: ComposerDocument) {
		const key = doc?.audio?.[0]?.batch;
		if (!key) return;
		const clips = this.pending.get(key)?.clips;
		this.pending.delete(key);
		return clips;
	}
	async publish(doc: ComposerDocument) {
		const refs = doc.audio;
		const batch = refs?.[0]?.batch;
		if (!batch) return;
		const clips = this.take(doc);
		if (!clips) throw Error("Audio draft unavailable");
		// Keep the authenticated message intact on a disk error. The payload hook must
		// finish publication before transmission, including on manual retry.
		this.unpublished.set(batch, clips);
		try {
			await this.flush(batch);
		} catch {
			/* surfaced through the SDK's retryable request path */
		}
	}
	private async flush(batch: string) {
		const clips = this.unpublished.get(batch);
		if (!clips) return;
		const lease = this.media.lease(this.session.sessionId, this.current);
		for (const clip of clips)
			await this.media.putAudio(lease, Buffer.from(clip.data, "base64"), clip.mimeType);
		this.unpublished.delete(batch);
	}
	get hasAudio() {
		return this.pending.size > 0 || this.context().length > 0;
	}
	requiresConsent(provider: string, refs = this.allReferences()) {
		return refs.some((r) => r.provider !== provider && !this.approved.has(`${provider}:${r.batch}`));
	}
	approve(provider: string) {
		const keys = [
			...new Set(
				this.allReferences()
					.filter((r) => r.provider !== provider)
					.map((r) => `${provider}:${r.batch}`),
			),
		];
		if (!keys.length) return;
		this.session.sessionManager.appendCustomEntry(NativeAudio.consentEntry, keys);
		for (const key of keys) this.approved.add(key);
	}
	install() {
		const agent = this.session.agent;
		const convert = agent.convertToLlm;
		const previous = agent.onPayload;
		// Nonces are created only for typed user messages on the outbound copy.
		// Only the in-flight conversion can authorize expansion. The wire content stays stable.
		const bindings = new Map<string, AudioReference[]>();

		agent.convertToLlm = async (messages) => {
			const converted = await convert(messages);
			bindings.clear();
			return converted.map((message) => {
				if (message.role !== "user") return message;
				const refs = messageAudio(message);
				if (!refs[0]) return message;
				if (!supportsAudio(this.session.model)) throw Error("audio_unsupported");
				const tag = `percho-audio-${randomUUID()}`;
				bindings.set(tag, refs);
				const content =
					typeof message.content === "string"
						? [{ type: "text" as const, text: message.content }]
						: message.content;
				return {
					...message,
					content: [
						...content.filter((block) => block.type !== "text" || block.text),
						{ type: "text" as const, text: tag },
					],
				};
			});
		};
		agent.onPayload = async (payload, model) => {
			const bound = new Map(bindings);
			const find = (body: Payload) =>
				userParts(body).flatMap((item, index) =>
					(item.content ?? []).flatMap((block) =>
						block.type === "input_text" && block.text && bound.has(block.text)
							? [{ tag: block.text, index }]
							: [],
					),
				);
			const expected = find(payload as Payload);
			const body = ((await previous?.(payload, model)) ?? payload) as Payload;
			if (!expected.length && !bound.size) return body;
			if (
				expected.length !== bound.size ||
				new Set(expected.map((item) => item.tag)).size !== bound.size ||
				!this.current() ||
				!supportsAudio(model) ||
				body.model !== model.id ||
				JSON.stringify(find(body)) !== JSON.stringify(expected)
			)
				throw Error("audio_unsupported");
			const refs = expected.flatMap(({ tag }) => bound.get(tag) ?? []);
			if (this.requiresConsent(model.provider, refs)) throw Error("audio_confirmation_required");
			checkBudget(refs);
			for (const batch of new Set(refs.map((r) => r.batch)))
				await this.flush(batch).catch(() => {
					throw Error("Failed to save audio. Check available disk space and retry.");
				});
			for (const item of userParts(body)) {
				const content: Block[] = [];
				for (const block of item.content ?? []) {
					const attachments = block.type === "input_text" && block.text ? bound.get(block.text) : undefined;
					if (!attachments) {
						content.push(block);
						continue;
					}
					for (const ref of attachments) {
						const clip = await readAudio(this.media, this.session.sessionId, ref);
						content.push({
							type: "input_audio",
							audio_url: `data:${clip.mimeType};base64,${clip.data}`,
						});
					}
				}
				item.content = content;
			}
			if (!this.current()) throw Error("Audio session closed");
			return body;
		};
	}
}
