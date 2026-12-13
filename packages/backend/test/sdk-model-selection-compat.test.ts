import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { textReply, workflow } from "./helpers/subagent-workflow";

it("离线目录提供 OpenAI/Codex Astra 档位，真实会话切换后扩展读到当前模型", async () => {
	const f = await workflow(() => textReply("ok"));
	try {
		const authPath = join(f.agentDir, "auth.json");
		await writeFile(
			authPath,
			JSON.stringify({
				...JSON.parse(await readFile(authPath, "utf8")),
				openai: { type: "api_key", key: "offline-fixture" },
				"openai-codex": {
					type: "oauth",
					access: "offline-fixture",
					refresh: "offline-fixture",
					expires: 9_999_999_999_999,
				},
			}),
		);
		const catalog = await f.backend.listModels();
		for (const provider of ["openai", "openai-codex"]) {
			const astra = catalog.find((model) => model.provider === provider && model.id === "gpt-6.3-astra");
			expect(astra?.thinkingLevels, provider).toEqual(expect.arrayContaining(["low"]));
			expect(astra?.thinkingLevels, provider).not.toContain("off");
		}

		const extensionsDir = join(f.agentDir, "extensions");
		await mkdir(extensionsDir);
		const seen = join(f.agentDir, "observed-models.txt");
		await writeFile(
			join(extensionsDir, "observe-model.ts"),
			`import { appendFileSync } from "node:fs";
export default function (pi) {
	pi.on("before_agent_start", (event) => {
		const { provider, id } = event.systemPromptOptions.model;
		appendFileSync(${JSON.stringify(seen)}, provider + "/" + id + "\\n");
	});
}
`,
		);
		const { sessionId } = await f.create();
		await f.run(sessionId, "before switch");
		await f.backend.setModel(sessionId, "openai", "gpt-6.3-astra");
		await f.run(sessionId, "after switch");
		expect(await readFile(seen, "utf8")).toBe("async-fixture/fixture\nopenai/gpt-6.3-astra\n");
	} finally {
		await f.close();
	}
}, 30_000);

it("Qwen Token Plan 的 off 在真实会话请求中关闭思考，而不是升级为 low", async () => {
	const streamSimple = ModelRuntime.prototype.streamSimple;
	const f = await workflow(() => textReply("unused"));
	const requests: Record<string, unknown>[] = [];
	try {
		await f.backend.settings.saveApiKey("qwen-token-plan", "offline-fixture");
		const ids = ["qwen3.8-flash", "deepseek-v4.1-flash", "kimi-k3.1-pro"];
		const catalog = await f.backend.listModels();
		// 保留真实运行时、clamp 和服务商序列化，只在 HTTP 边界返回合成 SSE。
		vi.mocked(ModelRuntime.prototype.streamSimple).mockImplementation(function (
			this: ModelRuntime,
			model,
			context,
			options,
		) {
			return streamSimple.call(this, model, context, {
				...options,
				fetch: async (input, init) => {
					expect(String(input)).toBe(`${model.baseUrl}/chat/completions`);
					requests.push(JSON.parse(String(init?.body)));
					const chunk = {
						id: "offline",
						object: "chat.completion.chunk",
						created: 1,
						model: model.id,
						choices: [
							{ index: 0, delta: { role: "assistant", content: "offline reply" }, finish_reason: "stop" },
						],
					};
					return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
						headers: { "content-type": "text/event-stream" },
					});
				},
			});
		});
		for (const modelId of ids) {
			const model = catalog.find((entry) => entry.provider === "qwen-token-plan" && entry.id === modelId);
			expect(model?.thinkingLevels).toEqual(expect.arrayContaining(["off", "low"]));
			const { sessionId } = await f.backend.createSession({
				cwd: f.cwd,
				provider: "qwen-token-plan",
				modelId,
			});
			for (const level of ["low", "off"]) {
				await f.backend.setThinkingLevel(sessionId, level);
				const before = requests.length;
				const baseline = await f.run(sessionId, level);
				expect(baseline.meta.thinkingLevel).toBe(level);
				expect(baseline.transcript.messages.at(-1)).toMatchObject({
					kind: "assistant",
					text: "offline reply",
				});
				expect(requests).toHaveLength(before + 1);
				expect(requests[before]).toMatchObject({ model: modelId, enable_thinking: level === "low" });
				if (level === "off") expect(requests[before]).not.toHaveProperty("reasoning_effort");
				else expect(requests[before]).toHaveProperty("reasoning_effort", "low");
			}
			await f.backend.closeSession(sessionId);
		}
	} finally {
		await f.close();
	}
}, 30_000);
