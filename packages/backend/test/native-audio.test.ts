import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { stream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { stream as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { SessionMediaStore } from "../src/session/media-store";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

function clip(sample: number) {
	const wav = Buffer.alloc(16044, sample);
	wav.write("RIFF");
	wav.writeUInt32LE(16036, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24);
	wav.writeUInt32LE(16000, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(16000, 40);
	return { name: "sample.wav", duration: 1, mimeType: "audio/wav", data: wav.toString("base64") };
}
async function setup(transport: "sse" | "websocket" = "sse") {
	const f = await workflow(() => textReply("ok"));
	const auth = join(f.agentDir, "auth.json");
	const token =
		"stub." +
		Buffer.from(JSON.stringify({ "https://api.openai.com/auth": { chatgpt_account_id: "test" } })).toString(
			"base64url",
		) +
		".stub";
	await writeFile(
		auth,
		JSON.stringify({
			...JSON.parse(await readFile(auth, "utf8")),
			"openai-codex": { type: "oauth", access: token, refresh: "fake", expires: 9999999999999 },
			openai: { type: "api_key", key: "fixture" },
		}),
	);
	await f.backend.settings.listProviders();
	const requests: { input: { role: string; content: { type: string; audio_url?: string }[] }[] }[] = [];
	const started = latch(),
		release = latch();
	let paused = false;
	const completed = { type: "response.completed", response: { id: "r", status: "completed", output: [] } };
	if (transport === "websocket")
		vi.stubGlobal(
			"WebSocket",
			class extends EventTarget {
				constructor() {
					super();
					queueMicrotask(() => this.dispatchEvent(new Event("open")));
				}
				send(raw: string) {
					requests.push(JSON.parse(raw));
					queueMicrotask(() =>
						this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(completed) })),
					);
				}
				close() {}
			},
		);
	const fetchStub: typeof fetch = async (_, init) => {
		if (transport === "websocket") throw Error("Unexpected SSE fallback");
		started.resolve();
		if (paused) await release.promise;
		const raw = init?.body;
		requests.push(
			JSON.parse(typeof raw === "string" ? raw : zstdDecompressSync(raw as Uint8Array).toString()),
		);
		return new Response(
			'data: {"type":"response.completed","response":{"id":"r","status":"completed","output":[]}}\n\n',
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	};
	vi.mocked(ModelRuntime.prototype.streamSimple).mockImplementation((model, context, options) => {
		const args = { apiKey: token, onPayload: options?.onPayload, transport, maxRetries: 0, fetch: fetchStub };
		return model.api === "openai-responses"
			? responses({ ...model, api: "openai-responses" }, context, args)
			: stream({ ...model, api: "openai-codex-responses" }, context, args);
	});
	const { sessionId: id, sessionFile } = await f.backend.createSession({
		cwd: f.cwd,
		provider: "openai-codex",
		modelId: "gpt-6.3-astra",
	});
	const run = async (action: () => Promise<void>) => {
		const done = latch();
		const off = f.backend.onEvent((sessionId, event) => {
			if (sessionId === id && event.type === "agent_settled") done.resolve();
		});
		try {
			await action();
			await done.promise;
		} finally {
			off();
		}
	};
	if (!sessionFile) throw Error("Missing session file");
	return {
		...f,
		id,
		requests,
		run,
		send: (text: string, audio?: ReturnType<typeof clip>[]) =>
			run(() => f.backend.prompt(id, text, undefined, undefined, audio)),
		sessionFile,
		started,
		release,
		pause() {
			paused = true;
		},
	};
}
it.each(["sse", "websocket"] as const)(
	"纯音频通过真实 Codex %s 请求，普通记录中不保存音频正文",
	async (transport) => {
		const f = await setup(transport);
		try {
			const wav = clip(4);
			await f.send("", [wav]);
			const users = f.requests[0]?.input.filter((m) => m.role === "user");
			expect(users?.at(-1)?.content).toEqual([
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${wav.data}` },
			]);
			expect(await readFile(f.sessionFile, "utf8")).not.toContain(wav.data);
		} finally {
			vi.unstubAllGlobals();
			await f.close();
		}
	},
	15000,
);

it("原声随追问、重开恢复，切换服务前确认，导出副本带原件", async () => {
	const f = await setup();
	try {
		await f.trustProject();
		const wav = clip(6);
		await f.send("listen", [wav, clip(8)]);
		await f.send("again");
		expect(
			f.requests
				.at(-1)
				?.input.flatMap((m) =>
					Array.isArray(m.content) ? m.content.filter((b) => b.type === "input_audio") : [],
				),
		).toHaveLength(2);
		await f.backend.closeSession(f.id);
		await f.backend.openSession(f.sessionFile);
		const history = await f.backend.getSessionMessages(f.id);
		const msg = history.find((m) => m.role === "user");
		const asset = msg?.document?.audio?.[0]?.digest;
		expect(asset).toBeTruthy();
		const read = await f.backend.readSessionMedia(f.id, {
			asset,
			target: "sample.wav",
			version: asset,
			offset: 0,
		});
		expect(read.data).toBe(wav.data);
		await expect(f.backend.setModel(f.id, "openai", "gpt-6.3-astra")).rejects.toThrow(
			"audio_confirmation_required",
		);
		await f.backend.setModel(f.id, "openai", "gpt-6.3-astra", true);
		await f.backend.closeSession(f.id);
		await f.backend.openSession(f.sessionFile);
		await f.send("OpenAI");
		expect(f.requests).toHaveLength(3);
		expect(JSON.stringify(f.requests.at(-1))).toContain(wav.data);
		expect(await f.backend.exportSession(f.id, "jsonl")).toContain(wav.data);
		const entryId = history.find((m) => m.role === "assistant")?.entryId;
		expect(entryId).toBeTruthy();
		const fork = await f.backend.forkSession(f.id, { entryId });
		await f.backend.deleteSession(f.id);
		expect(await f.backend.exportSession(fork.sessionId, "jsonl")).toContain(wav.data);
	} finally {
		await f.close();
	}
}, 15000);

it("同文不同音逐条引导、取回和删除，只投递保留的原声", async () => {
	const f = await setup();
	f.pause();
	const running = f.send("start");
	try {
		await f.started.promise;
		for (const n of [1, 2, 3]) await f.backend.prompt(f.id, "same", undefined, undefined, [clip(n)]);
		const queue = f.backend.getSessionBaseline(f.id).transcript.pendingMessages;
		expect(queue).toHaveLength(3);
		const action = (index: number, action: "restore" | "delete" | "steer") =>
			f.backend.queueAction({ sessionId: f.id, itemId: queue[index]?.id ?? "", action });
		await action(1, "steer");
		expect((await action(0, "restore")).restored?.audio).toEqual([clip(1)]);
		await action(2, "delete");
		f.release.resolve();
		await running;
		expect(f.requests).toHaveLength(2);
		const body = JSON.stringify(f.requests.at(-1));
		expect(body).toContain(clip(2).data);
		expect(body).not.toContain(clip(1).data);
		expect(body).not.toContain(clip(3).data);
	} finally {
		f.release.resolve();
		await running;
		await f.close();
	}
}, 15000);

it("写入失败时不发送缺件请求，同会话重试恢复原录音", async () => {
	const f = await setup();
	const fault = vi
		.spyOn(SessionMediaStore.prototype, "putAudio")
		.mockRejectedValue(Error("fixture write failure"));
	try {
		const wav = clip(7);
		await f.send("again", [wav]);
		expect(f.requests).toHaveLength(0);
		const messages = await f.backend.getSessionMessages(f.id);
		const failed = messages.findLast((m) => m.role === "assistant");
		if (!failed?.entryId || !failed.timestamp) throw Error("missing failed turn");
		const ref = { entryId: failed.entryId, timestamp: failed.timestamp };
		fault.mockRestore();
		await f.run(() => f.backend.retryLastFailedTurn(f.id, ref));
		expect(f.requests).toHaveLength(1);
		expect(JSON.stringify(f.requests[0])).toContain(wav.data);
	} finally {
		fault.mockRestore();
		await f.close();
	}
}, 15000);

it("拒绝伪造引用、错误容器和损坏音频，零请求", async () => {
	const f = await setup();
	try {
		await expect(f.backend.prompt(f.id, "", undefined, { version: 1, parts: [], audio: [] })).rejects.toThrow(
			"references",
		);
		for (const audio of [
			{ ...clip(4), mimeType: "audio/mpeg" },
			{ ...clip(5), data: "AAAA" },
		])
			await expect(f.backend.prompt(f.id, "", undefined, undefined, [audio])).rejects.toThrow(
				"audio_invalid",
			);
		expect(f.requests).toHaveLength(0);
	} finally {
		await f.close();
	}
});

it("混合消息保留文字、图片与两段同名原声，缺件时禁止追问或导出", async () => {
	const f = await setup();
	try {
		await f.trustProject();
		const image = {
			data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
			mimeType: "image/png",
		};
		const clips = [clip(4), clip(5)];
		await f.run(() => f.backend.prompt(f.id, "/tmp/sample.wav compare", [image], undefined, clips));
		const user = f.requests[0]?.input.findLast((m) => m.role === "user");
		expect(user?.content.map((b) => b.type)).toEqual([
			"input_text",
			"input_image",
			"input_audio",
			"input_audio",
		]);
		expect(user?.content.slice(-2).map((b) => b.audio_url)).toEqual(
			clips.map((c) => `data:audio/wav;base64,${c.data}`),
		);
		const history = await f.backend.getSessionMessages(f.id);
		const ref = history.find((m) => m.role === "user")?.document?.audio?.[0];
		if (!ref) throw Error("missing user attachment");
		await expect(
			f.backend.readSessionMedia(f.id, {
				asset: ref.digest,
				target: "different.wav",
				offset: 0,
				version: ref.digest,
			}),
		).rejects.toThrow("Denied");
		await expect(f.backend.getSessionImage(f.id, `asset:${ref.digest}`, ref.digest)).rejects.toThrow(
			"Not an image",
		);
		const path = join(f.agentDir, "media", f.id, `${ref.digest}.bin`);
		await rename(path, `${path}.missing`);
		await f.send("again");
		expect(f.requests).toHaveLength(1);
		await expect(f.backend.exportSession(f.id, "jsonl")).rejects.toThrow();
	} finally {
		await f.close();
	}
}, 15000);
