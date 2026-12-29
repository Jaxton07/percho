import { createHash, randomUUID } from "node:crypto";
import type { Api, Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ToolResultEvent,
} from "@earendil-works/pi-coding-agent";
import {
	AUDIO_DURATION,
	AUDIO_INLINE_LIMIT,
	AUDIO_REQUEST_LIMIT,
	type AudioInput,
	type AudioReference,
	type ComposerDocument,
	parseAudioReferences,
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
export function fitsAudioInput(size: number, mimeType: string) {
	return 4 * Math.ceil(size / 3) + `data:${mimeType};base64,`.length <= AUDIO_INLINE_LIMIT;
}
function checkBudget(refs: AudioReference[]) {
	if (refs.reduce((total, item) => total + item.decodedBytes, 0) > AUDIO_REQUEST_LIMIT)
		throw Error("audio_too_large");
}
async function describe(
	name: string,
	mimeType: string,
	bytes: Buffer,
	batch: string,
	provider: string,
): Promise<AudioReference> {
	if (!Object.hasOwn(containers, mimeType) || !name || /[\\/\0]/.test(name) || !bytes.length)
		throw Error("Invalid audio");
	if (!fitsAudioInput(bytes.length, mimeType)) throw Error("audio_too_large");
	const { format } = await parseBuffer(bytes, undefined, { duration: true, skipCovers: true });
	if (
		!containers[mimeType]?.test(format.container ?? "") ||
		format.hasVideo ||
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
	const m = message as {
		role?: string;
		toolName?: string;
		isError?: boolean;
		details?: { perchoReadAudio?: unknown; perchoReadAudios?: unknown };
		perchoInput?: ComposerDocument;
	};
	if (m?.role === "toolResult" && m.toolName === "read" && !m.isError && m.details?.perchoReadAudio)
		return parseAudioReferences([m.details.perchoReadAudio]);
	if (m?.role === "toolResult" && m.toolName === "codemode" && !m.isError && m.details?.perchoReadAudios)
		return parseAudioReferences(m.details.perchoReadAudios);
	if (m?.role !== "user") return [];
	const doc = m.perchoInput;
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
type Tool = {
	name: string;
	description?: string;
	parameters?: { properties?: Record<string, { description?: string }> };
};
type Item = {
	role?: string;
	content?: Block[];
	type?: string;
	output?: string | Block[];
	call_id?: string;
	tools?: Tool[];
};
type Payload = { model: string; tools?: Tool[]; input?: Item[] };
function toolOutputs(body: Payload) {
	return Array.isArray(body.input)
		? body.input.filter(
				(item) => item.type === "function_call_output" || item.type === "custom_tool_call_output",
			)
		: [];
}

function toolTag(item: Item) {
	return typeof item.output === "string"
		? item.output
		: item.output?.find((block) => block.type === "input_text")?.text;
}

function advertiseRead(body: Payload, description: string) {
	const tools = [...(body.tools ?? []), ...(body.input ?? []).flatMap((item) => item.tools ?? [])];
	for (const tool of tools) {
		if (tool.name !== "read" || tool.description !== description) continue;
		tool.description = `Read a file. For audio files (WAV, MP3, M4A, OGG, audio-only WebM), pass only path to hear the entire file in one attachment. Images (jpg, png, gif, webp, bmp) are sent as attachments. Only text files use offset and limit. Text is truncated at ${DEFAULT_MAX_LINES} lines or ${DEFAULT_MAX_BYTES / 1024}KB. Continue with offset if more text is needed.`;
		const properties = tool.parameters?.properties;
		if (!properties) continue;
		const copy = { ...properties };
		for (const key of ["offset", "limit"]) {
			const field = properties[key];
			if (field) copy[key] = { ...field, description: `Text files only. ${field.description ?? ""}` };
		}
		tool.parameters = { ...tool.parameters, properties: copy };
	}
}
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
	// A registered session can serve desktop and LAN in either order. Change the
	// capability only when the next prompt runs, never while it is waiting.
	private desktopPrompt = false;
	private queuedOrigins = new WeakMap<object, boolean>();
	admitPrompt(disposition: "started" | "queued", desktop: boolean) {
		if (disposition === "started") {
			this.desktopPrompt = desktop;
			return;
		}
		const queued = this.session.agent.getQueuedMessages("followUp").at(-1);
		if (queued) this.queuedOrigins.set(queued, desktop);
	}
	deliverPrompt(message: object) {
		this.desktopPrompt = this.queuedOrigins.get(message) ?? this.desktopPrompt;
	}
	get canRead() {
		return this.desktopPrompt && supportsAudio(this.session.model);
	}
	// Concurrent read calls may complete before Pi commits any of their results.
	private reads = new Map<string, AudioReference>();
	// Pi persists only the outer Code Mode result. Bind nested reads by parent call,
	// never by parsing text emitted by the script.
	private nestedReads = new Map<string, AudioReference[]>();
	toolResult(event: ToolResultEvent) {
		const { toolName, toolCallId, parentToolCallId, details, isError } = event;
		if (toolName === "read" && parentToolCallId && !isError) {
			const batch = (details as { perchoReadAudio?: AudioReference } | undefined)?.perchoReadAudio?.batch;
			const ref = batch && this.reads.get(batch);
			if (ref)
				this.nestedReads.set(parentToolCallId, [...(this.nestedReads.get(parentToolCallId) ?? []), ref]);
		}
		if (toolName !== "codemode") return;
		const refs = this.nestedReads.get(toolCallId);
		this.nestedReads.delete(toolCallId);
		if (!refs || isError) return;
		return { details: { ...(typeof details === "object" ? details : {}), perchoReadAudios: refs } };
	}
	private requestReferences() {
		const refs = this.composerReferences();
		if (!this.canRead) return refs;
		const readRefs = new Map(this.reads);
		for (const message of this.session.messages)
			if (message.role === "toolResult")
				for (const ref of messageAudio(message)) readRefs.set(ref.batch, ref);
		return [...refs, ...readRefs.values()];
	}
	async storeRead(name: string, mime: string, bytes: Buffer, signal?: AbortSignal) {
		const model = this.session.model;
		if (!model || !supportsAudio(model)) throw Error("audio_unsupported");
		const ref = await describe(name, mime, bytes, randomUUID(), model.provider).catch((error) => {
			if (error instanceof Error && error.message === "audio_too_large")
				throw Error("Audio exceeds the duration or size limit.");
			throw Error("Invalid or unsupported audio file. Video tracks are not supported.");
		});
		signal?.throwIfAborted();
		const lease = this.media.lease(
			this.session.sessionId,
			() => this.current() && !signal?.aborted && this.session.model === model,
		);
		checkBudget([...this.requestReferences(), ref]);
		this.reads.set(ref.batch, ref);
		try {
			await this.media.putAudio(lease, bytes, mime);
			lease.assert();
			return ref;
		} catch (error) {
			this.reads.delete(ref.batch);
			throw error;
		}
	}
	// Only legacy user attachments participate in the composer model-switch rules.
	private composerReferences() {
		return [...this.context(), ...Array.from(this.pending.values()).flatMap((p) => p.refs)];
	}
	async stage(clips: AudioInput[]) {
		const model = this.session.model;
		if (!model || !supportsAudio(model)) throw Error("audio_unsupported");
		const batch = randomUUID();
		const refs: AudioReference[] = [];
		for (const clip of clips) {
			try {
				if (clip.data.length > AUDIO_INLINE_LIMIT) throw Error("audio_too_large");
				const bytes = Buffer.from(clip.data, "base64");
				if (bytes.toString("base64") !== clip.data) throw Error("Invalid audio encoding");
				refs.push(await describe(clip.name, clip.mimeType, bytes, batch, model.provider));
			} catch (error) {
				if (error instanceof Error && error.message === "audio_too_large") throw error;
				throw Error("audio_invalid");
			}
			checkBudget(refs);
		}
		checkBudget([...this.requestReferences(), ...refs]);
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
	requiresConsent(provider: string, refs = this.composerReferences()) {
		return refs.some((r) => r.provider !== provider && !this.approved.has(`${provider}:${r.batch}`));
	}
	approve(provider: string) {
		const keys = [
			...new Set(
				this.composerReferences()
					.filter((r) => r.provider !== provider)
					.map((r) => `${provider}:${r.batch}`),
			),
		];
		if (!keys.length) return;
		this.session.sessionManager.appendCustomEntry(NativeAudio.consentEntry, keys);
		for (const key of keys) this.approved.add(key);
	}
	install(readDescription?: string) {
		const agent = this.session.agent;
		const convert = agent.convertToLlm;
		const previous = agent.onPayload;
		// Bind only typed user attachments and successful read results on the outbound copy.
		// Only the in-flight conversion can authorize expansion. The wire content stays stable.
		const bindings = new Map<string, AudioReference[]>();
		const toolBindings = new Map<string, { refs: AudioReference[]; text: string }>();

		agent.convertToLlm = async (messages) => {
			const converted = await convert(messages);
			bindings.clear();
			toolBindings.clear();
			this.reads.clear();
			this.nestedReads.clear();
			return converted.map((message) => {
				if (message.role === "toolResult") {
					const refs = messageAudio(message);
					if (!refs.length) return message;
					if (!this.canRead)
						return {
							...message,
							content: [
								...(message.toolName === "codemode" ? message.content : []),
								{
									type: "text" as const,
									text: "Audio was read earlier. Original audio is unavailable for this model or request.",
								},
							],
						};
					const tag = `percho-read-${randomUUID()}`;
					toolBindings.set(tag, {
						refs,
						text: message.content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n"),
					});
					return {
						...message,
						content: [
							{ type: "text" as const, text: tag },
							...message.content.filter((c) => c.type === "image"),
						],
					};
				}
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
			const results = new Map(toolBindings);
			const findResults = (body: Payload) =>
				toolOutputs(body).flatMap((item, index) => {
					const tag = toolTag(item);
					return tag && results.has(tag) ? [{ tag, index, id: item.call_id }] : [];
				});
			const find = (body: Payload) =>
				userParts(body).flatMap((item, index) =>
					(item.content ?? []).flatMap((block) =>
						block.type === "input_text" && block.text && bound.has(block.text)
							? [{ tag: block.text, index }]
							: [],
					),
				);
			const expected = find(payload as Payload);
			const expectedResults = findResults(payload as Payload);
			const body = ((await previous?.(payload, model)) ?? payload) as Payload;
			if (readDescription && this.canRead && supportsAudio(model) && body.model === model.id)
				advertiseRead(body, readDescription);
			if (!bound.size && !results.size) return body;
			if (
				expectedResults.length !== results.size ||
				new Set(expectedResults.map((item) => item.tag)).size !== results.size ||
				JSON.stringify(findResults(body)) !== JSON.stringify(expectedResults) ||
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
			checkBudget([...refs, ...Array.from(results.values()).flatMap((r) => r.refs)]);
			const blockFor = async (ref: AudioReference) => {
				const clip = await readAudio(this.media, this.session.sessionId, ref);
				return { type: "input_audio", audio_url: `data:${clip.mimeType};base64,${clip.data}` };
			};
			for (const item of toolOutputs(body)) {
				const tag = toolTag(item);
				const match = tag && results.get(tag);
				if (!match) continue;
				const blocks: Block[] = [{ type: "input_text", text: match.text }];
				if (Array.isArray(item.output))
					blocks.push(...item.output.filter((block) => block.type !== "input_text"));
				for (const ref of match.refs) blocks.push(await blockFor(ref));
				item.output = blocks;
			}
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
					for (const ref of attachments) content.push(await blockFor(ref));
				}
				item.content = content;
			}
			if (!this.current()) throw Error("Audio session closed");
			return body;
		};
	}
}
