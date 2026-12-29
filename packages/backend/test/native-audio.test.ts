import { readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { zstdDecompressSync } from "node:zlib";
import { stream } from "@earendil-works/pi-ai/api/openai-codex-responses";
import { stream as responses } from "@earendil-works/pi-ai/api/openai-responses";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { emptyTranscript, messagesToUIMessages, reduceEvent } from "@percho/shared";
import { expect, it, vi } from "vitest";
import { SessionMediaStore } from "../src/session/media-store";
import { supportsAudio } from "../src/session/native-audio";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

function clip(sample: number, duration = 1) {
	const bytes = Math.round(8000 * duration) * 2;
	const wav = Buffer.alloc(bytes + 44, sample);
	wav.write("RIFF");
	wav.writeUInt32LE(bytes + 36, 4);
	wav.write("WAVEfmt ", 8);
	wav.writeUInt32LE(16, 16);
	wav.writeUInt16LE(1, 20);
	wav.writeUInt16LE(1, 22);
	wav.writeUInt32LE(8000, 24);
	wav.writeUInt32LE(16000, 28);
	wav.writeUInt16LE(2, 32);
	wav.writeUInt16LE(16, 34);
	wav.write("data", 36);
	wav.writeUInt32LE(bytes, 40);
	return { name: "sample.wav", duration, mimeType: "audio/wav", data: wav.toString("base64") };
}
async function setup(transport: "sse" | "websocket" = "sse", codemode = false) {
	const f = await workflow(() => textReply("ok"), { permissionGates: true, codemode });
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
	const requests: {
		input: {
			tools?: {
				name: string;
				description: string;
				parameters: { properties: Record<string, { description: string }> };
			}[];
			type?: string;
			output?: unknown;
			call_id?: string;
			role: string;
			content: { type: string; audio_url?: string }[];
		}[];
	}[] = [];
	const started = latch(),
		release = latch();
	let paused = false;
	const completed = { type: "response.completed", response: { id: "r", status: "completed", output: [] } };
	type ReadArgs = string | { path: string; offset?: number; limit?: number };
	let paths: ReadArgs[] = [];
	let callNumber = 0;
	function events() {
		const calls = paths.map((path) => {
			const i = callNumber++;
			return {
				type: "function_call",
				name: codemode ? "codemode" : "read",
				arguments: JSON.stringify(
					codemode
						? { code: `text(await tools.read(${JSON.stringify({ path })}));` }
						: typeof path === "string"
							? { path }
							: path,
				),
				call_id: `call_${i}`,
				id: `fc_${i}`,
				status: "completed",
			};
		});
		paths = [];
		return [
			...calls.flatMap((item, output_index) => [
				{ type: "response.output_item.added", output_index, item: { ...item, arguments: "" } },
				{ type: "response.output_item.done", output_index, item },
			]),
			{ ...completed, response: { ...completed.response, output: calls } },
		];
	}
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
					queueMicrotask(() => {
						for (const event of events())
							this.dispatchEvent(new MessageEvent("message", { data: JSON.stringify(event) }));
					});
				}
				close() {}
			},
		);
	const fetchStub: typeof fetch = async (_, init) => {
		started.resolve();
		if (paused) await release.promise;
		const raw = init?.body;
		requests.push(
			JSON.parse(typeof raw === "string" ? raw : zstdDecompressSync(raw as Uint8Array).toString()),
		);
		return new Response(
			events()
				.map((event) => `data: ${JSON.stringify(event)}\n\n`)
				.join(""),
			{ headers: { "Content-Type": "text/event-stream" } },
		);
	};
	vi.mocked(ModelRuntime.prototype.streamSimple).mockImplementation((model, context, options) => {
		const args = { apiKey: token, onPayload: options?.onPayload, transport, maxRetries: 0, fetch: fetchStub };
		return model.api === "openai-responses"
			? responses({ ...model, api: "openai-responses" }, context, args)
			: stream(
					{ ...model, api: "openai-codex-responses" },
					context,
					transport === "websocket"
						? {
								...args,
								fetch: async () => {
									throw Error("Unexpected SSE fallback");
								},
							}
						: args,
				);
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
		read(...files: ReadArgs[]) {
			paths = files;
		},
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

it.each(["sse", "websocket"] as const)(
	"Astra %s 按路径调用 read，音频绑定工具结果，重开不重读源文件",
	async (transport) => {
		const f = await setup(transport);
		try {
			await f.trustProject();
			const file = join(f.cwd, "a note.WAV");
			const audio = clip(2);
			await writeFile(file, Buffer.from(audio.data, "base64"));
			await writeFile(join(f.cwd, "note.txt"), "first line\nordinary text");
			f.read({ path: "a note.WAV", offset: 1, limit: 3 }, { path: "note.txt", offset: 2, limit: 1 });
			await f.send("read a note.WAV and note.txt");
			const read = f.requests[0]?.input.flatMap((i) => i.tools ?? []).find((t) => t.name === "read");
			expect(read?.description).toContain("audio files");
			for (const field of ["offset", "limit"])
				expect(read?.parameters.properties[field]?.description).toContain("Text files only");
			expect(f.requests).toHaveLength(2);
			const outputs = f.requests[1]?.input.filter((i) => i.type === "function_call_output");
			expect(outputs?.map((o) => o.call_id)).toEqual(["call_0", "call_1"]);
			expect(outputs?.[0]?.output).toEqual([
				{
					type: "input_text",
					text: expect.stringContaining(
						'Full audio file "a note.WAV" (audio/wav, 1.00 s). Coverage 00:00–00:01.00. One audio attachment.',
					),
				},
				{ type: "input_audio", audio_url: `data:audio/wav;base64,${audio.data}` },
			]);
			expect(outputs?.[1]?.output).toBe("ordinary text");
			expect(await readFile(f.sessionFile, "utf8")).not.toContain(audio.data);
			await rename(file, `${file}.moved`);
			await f.backend.closeSession(f.id);
			await f.backend.openSession(f.sessionFile);
			const result = (await f.backend.getSessionMessages(f.id))
				.flatMap((m) => m.tools ?? [])
				.find((t) => t.readAudio);
			expect(result?.readAudio).toMatchObject({ name: "a note.WAV", mimeType: "audio/wav", duration: 1 });
			const asset = result?.readAudio?.digest;
			const request = { asset, target: "a note.WAV", version: asset, offset: 0 };
			expect((await f.backend.readSessionMedia(f.id, request)).data).toBe(audio.data);
			await expect(f.backend.readSessionMedia(f.id, { ...request, target: "other.wav" })).rejects.toThrow();
			await f.send("listen again");
			expect(f.requests).toHaveLength(3);
			expect(JSON.stringify(f.requests.at(-1))).toContain(audio.data);
			expect(await f.backend.exportSession(f.id, "jsonl")).toContain(audio.data);
			await f.backend.setModel(f.id, "openai", "gpt-6.3-astra");
			await f.send("same audio");
			expect(f.requests).toHaveLength(4);
			expect(JSON.stringify(f.requests.at(-1))).toContain(audio.data);
			await f.backend.setModel(f.id, "openai", "gpt-6-astra");
			f.read("missing.wav");
			await f.send("check file");
			expect(f.requests).toHaveLength(6);
			expect(
				f.requests
					.at(-1)
					?.input.flatMap((i) => i.tools ?? [])
					.find((t) => t.name === "read")?.description,
			).not.toContain("audio files");
			expect(JSON.stringify(f.requests.at(-1))).not.toContain(audio.data);
			expect(JSON.stringify(f.requests.at(-1))).toContain("cannot listen to audio");
			const ignored = (await f.backend.getSessionMessages(f.id))
				.flatMap((m) => m.tools ?? [])
				.find((t) => t.output.includes("cannot listen to audio"));
			expect(ignored?.isError).toBe(false);
			await f.backend.setModel(f.id, "openai-codex", "gpt-6.3-astra");
			await f.send("back to audio");
			expect(f.requests).toHaveLength(7);
			expect(JSON.stringify(f.requests.at(-1))).toContain(audio.data);
			const last = (await f.backend.getSessionMessages(f.id)).findLast((m) => m.role === "assistant");
			if (!last?.entryId) throw Error("missing assistant");
			const fork = await f.backend.forkSession(f.id, { entryId: last.entryId });
			await f.backend.deleteSession(f.id);
			expect(await f.backend.exportSession(fork.sessionId, "jsonl")).toContain(audio.data);
		} finally {
			vi.unstubAllGlobals();
			await f.close();
		}
	},
	20000,
);

it("190.51 秒音频一次完整送达，实时消息和历史消息引用同一附件", async () => {
	const f = await setup();
	let state = emptyTranscript();
	const off = f.backend.onEvent((id, event) => {
		if (id === f.id) state = reduceEvent(state, event);
	});
	try {
		await f.trustProject();
		const audio = clip(2, 190.51);
		await writeFile(join(f.cwd, "test.wav"), Buffer.from(audio.data, "base64"));
		f.read({ path: "test.wav", offset: 1, limit: 3 });
		await f.send("listen");
		expect(f.requests).toHaveLength(2);
		const outputs = f.requests[1]?.input.filter((i) => i.type === "function_call_output");
		expect(outputs).toHaveLength(1);
		const blocks = outputs?.[0]?.output as { type: string; text?: string; audio_url?: string }[];
		expect(blocks.map((b) => b.type)).toEqual(["input_text", "input_audio"]);
		expect(blocks[0]?.text).toContain("190.51 s). Coverage 00:00–03:10.51");
		expect(blocks[1]?.audio_url === `data:audio/wav;base64,${audio.data}`).toBe(true);
		const info = (messages: typeof state.messages) =>
			messages.flatMap((m) => (m.kind === "assistant" ? m.tools : [])).find((t) => t.name === "read")
				?.readAudio;
		const live = info(state.messages);
		expect(live).toEqual({
			name: "test.wav",
			duration: 190.51,
			mimeType: "audio/wav",
			digest: expect.any(String),
		});
		expect(info(messagesToUIMessages(await f.backend.getSessionMessages(f.id)))).toEqual(live);
	} finally {
		off();
		await f.close();
	}
}, 15000);

it("音频工具拒绝伪造容器，项目外路径沿用 read 的权限", async () => {
	const f = await setup();
	try {
		const file = join(f.cwd, "..", "external.wav");
		const audio = clip(3);
		await writeFile(file, Buffer.from(audio.data, "base64"));
		await writeFile(join(f.cwd, "fake.wav"), "not a wave");
		f.read(file, "fake.wav");
		await f.send("listen");
		const outputs = f.requests.at(-1)?.input.filter((i) => i.type === "function_call_output");
		expect(JSON.stringify(outputs?.[0]?.output)).toContain(audio.data);
		expect(outputs?.[1]?.output).toContain("Unsupported");
		expect(JSON.stringify(outputs?.[1]?.output)).not.toContain("not a wave");
	} finally {
		await f.close();
	}
}, 15000);

it("仅向验证过的官方 Astra 接口开放音频，不能按名称前缀或显示名称推断", () => {
	const model = {
		id: "gpt-6.3-astra",
		provider: "openai-codex",
		api: "openai-codex-responses",
		baseUrl: "https://chatgpt.com/backend-api",
	} as NonNullable<Parameters<typeof supportsAudio>[0]>;
	expect(supportsAudio(model)).toBe(true);
	for (const change of [
		{ id: "gpt-6.3-ultra" },
		{ id: "gpt-6-astra" },
		{ baseUrl: "https://example.invalid" },
		{ api: "openai-completions" },
		{ provider: "third-party" },
	])
		expect(supportsAudio({ ...model, ...change })).toBe(false);
	expect(supportsAudio(undefined)).toBe(false);
});

it("带视频轨的 MP4 即使扩展名为 m4a 也不会上传", async () => {
	const f = await setup();
	try {
		await f.trustProject();
		// One black 16×16 MPEG-4 frame and silent AAC. MP4Parser sets hasVideo but not trackInfo.video.
		const bytes = await readFile(new URL("./fixtures/mixed.m4a", import.meta.url));
		await writeFile(join(f.cwd, "mixed.m4a"), bytes);
		f.read("mixed.m4a");
		await f.send("listen");
		const output = f.requests[1]?.input.find((i) => i.type === "function_call_output")?.output;
		expect(output).toContain("Video tracks are not supported");
		expect(JSON.stringify(f.requests).includes(bytes.toString("base64"))).toBe(false);
	} finally {
		await f.close();
	}
}, 15000);

it("桌面复用后台打开的会话时可读取原声，后续局域网请求不继承读取能力", async () => {
	const f = await setup();
	try {
		await f.trustProject();
		await f.send("start");
		await f.backend.closeSession(f.id);
		await f.backend.openSession(f.sessionFile, true);
		await f.backend.openSession(f.sessionFile);
		const audio = clip(5);
		await writeFile(join(f.cwd, "file.wav"), Buffer.from(audio.data, "base64"));
		f.read("file.wav");
		await f.send("listen");
		expect(JSON.stringify(f.requests.at(-1)).includes(audio.data)).toBe(true);
		f.read("file.wav");
		await f.run(async () => {
			await f.backend.submitLanPrompt(f.id, "remote", () => {});
		});
		expect(JSON.stringify(f.requests.at(-1)).includes(audio.data)).toBe(false);
		expect(JSON.stringify(f.requests.at(-1))).toContain("cannot listen to audio");
	} finally {
		await f.close();
	}
}, 20000);

it("局域网排队不会提前打断桌面原声读取，投递时收回读取能力", async () => {
	const f = await setup();
	await f.trustProject();
	const audio = clip(5);
	await writeFile(join(f.cwd, "file.wav"), Buffer.from(audio.data, "base64"));
	f.pause();
	f.read("file.wav");
	const running = f.send("listen");
	try {
		await f.started.promise;
		expect(await f.backend.submitLanPrompt(f.id, "remote", () => {})).toBe("queued");
		f.release.resolve();
		await running;
		expect(JSON.stringify(f.requests[1]).includes(audio.data)).toBe(true);
		expect(f.requests.length).toBeGreaterThan(2);
		expect(JSON.stringify(f.requests.at(-1)).includes(audio.data)).toBe(false);
	} finally {
		f.release.resolve();
		await running;
		await f.close();
	}
}, 20000);

it("read 先解析 @ 和 ~，再执行项目外路径的显式权限规则", async () => {
	const f = await setup();
	try {
		const file = join(f.cwd, "..", "private.wav");
		const audio = clip(3);
		await writeFile(file, Buffer.from(audio.data, "base64"));
		await writeFile(
			join(f.agentDir, "permissions.json"),
			JSON.stringify({ rules: { read: { [file]: "deny" } } }),
		);
		f.read(`@${file}`, "~/private.wav");
		await f.send("check permissions");
		const outputs = f.requests[1]?.input.filter((i) => i.type === "function_call_output") ?? [];
		expect(outputs).toHaveLength(2);
		for (const o of outputs) expect(String(o.output).slice(0, 90)).toContain("Blocked by permission rule");
		expect(JSON.stringify(outputs).includes(audio.data)).toBe(false);
	} finally {
		await f.close();
	}
}, 15000);

it("Code Mode only 的嵌套 read 将原声绑定到实际调用结果，重开后仍可用", async () => {
	const f = await setup("sse", true);
	try {
		await f.trustProject();
		const audio = clip(6);
		const file = join(f.cwd, "nested.wav");
		await writeFile(file, Buffer.from(audio.data, "base64"));
		f.read("nested.wav");
		await f.send("listen");
		const result = f.requests[1]?.input.find((i) => i.type === "custom_tool_call_output");
		expect(JSON.stringify(result?.output)?.slice(0, 200)).toContain("Full audio file");
		expect(JSON.stringify(result?.output).includes(audio.data)).toBe(true);
		await rename(file, `${file}.moved`);
		await f.backend.closeSession(f.id);
		await f.backend.openSession(f.sessionFile);
		await f.send("again");
		expect(JSON.stringify(f.requests.at(-1)).includes(audio.data)).toBe(true);
	} finally {
		await f.close();
	}
}, 20000);

it("显式禁止 read 时不能通过音频读取绕过权限", async () => {
	const f = await setup();
	try {
		await writeFile(join(f.agentDir, "permissions.json"), JSON.stringify({ rules: { read: "deny" } }));
		const audio = clip(2);
		await writeFile(join(f.cwd, "blocked.wav"), Buffer.from(audio.data, "base64"));
		f.read("blocked.wav");
		await f.send("listen");
		const output = f.requests.at(-1)?.input.find((i) => i.type === "function_call_output")?.output;
		expect(output).toContain("Blocked by permission rule");
		expect(JSON.stringify(f.requests.at(-1))).not.toContain(audio.data);
	} finally {
		await f.close();
	}
}, 15000);
