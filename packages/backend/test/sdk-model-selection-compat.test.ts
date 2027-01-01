import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { latch, textReply, workflow } from "./helpers/subagent-workflow";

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
			expect(astra?.audioInput, provider).toBe(true);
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

it("切换模型时保留会话档位，只在目标模型不支持时收敛并返回实际档位", async () => {
	const provider = "openai-codex";
	const modelId = "gpt-6.2-sol";
	const f = await workflow(() => ({
		...textReply("ok"),
		api: "openai-codex-responses",
		provider,
		model: modelId,
	}));
	try {
		const auth = join(f.agentDir, "auth.json");
		await writeFile(
			auth,
			JSON.stringify({
				...JSON.parse(await readFile(auth, "utf8")),
				[provider]: {
					type: "oauth",
					access: "offline-fixture",
					refresh: "offline-fixture",
					expires: 9_999_999_999_999,
				},
			}),
		);
		const settings = join(f.agentDir, "settings.json");
		await writeFile(
			settings,
			JSON.stringify({ ...JSON.parse(await readFile(settings, "utf8")), defaultThinkingLevel: "max" }),
		);
		// 写入合成 OAuth 后刷新离线凭证快照，恢复会话才会把该模型视为可用。
		await f.backend.settings.listProviders();
		const opened = await f.backend.createSession({ cwd: f.cwd, provider, modelId: "gpt-6.3-astra" });
		assert(opened.sessionFile?.startsWith(`${join(f.agentDir, "sessions")}${sep}`));
		await f.backend.setThinkingLevel(opened.sessionId, "medium");
		for (let i = 0; i < 2; i++) {
			const selection = await f.backend.setModel(opened.sessionId, provider, modelId);
			expect((await f.backend.getSessionBaseline(opened.sessionId)).meta).toMatchObject({
				model: { provider, modelId },
				thinkingLevel: "medium",
			});
			expect(selection).toEqual({ thinkingLevel: "medium" });
		}
		const completed = await f.run(opened.sessionId, "Use selected Sol model");
		expect(completed.meta.thinkingLevel).toBe("medium");
		expect((await f.backend.closeSession(opened.sessionId)).closed).toBe(true);
		const reopened = await f.backend.openSession(opened.sessionFile);
		expect(reopened).toMatchObject({ model: { provider, modelId }, thinkingLevel: "medium" });
		expect(await f.backend.setModel(reopened.sessionId, "async-fixture", "fixture")).toEqual({
			thinkingLevel: "off",
		});

		const checkingAuth = latch();
		const authChecked = latch();
		const checkAuth = ModelRuntime.prototype.checkAuth;
		vi.spyOn(ModelRuntime.prototype, "checkAuth").mockImplementationOnce(async function (
			this: ModelRuntime,
			id,
			options,
		) {
			checkingAuth.resolve();
			await authChecked.promise;
			return checkAuth.call(this, id, options);
		});
		const switching = f.backend.setModel(reopened.sessionId, provider, modelId);
		await checkingAuth.promise;
		const choosingHigh = f.backend.setThinkingLevel(reopened.sessionId, "high");
		authChecked.resolve();
		await switching;
		expect(await choosingHigh).toEqual({ thinkingLevel: "high" });
		expect((await f.backend.getSessionBaseline(reopened.sessionId)).meta).toMatchObject({
			model: { provider, modelId },
			thinkingLevel: "high",
		});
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
		// 新配置好的内置 provider 默认隐藏全部模型，本用例验证思考档位，先显式开启
		await f.backend.modelPrefs.setProviderModelsHidden("qwen-token-plan", false);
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
