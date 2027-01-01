import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import {
	contentText,
	createAssistantMessageEventStream,
	getCurrentSystemPrompt,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import type { AgentBeforeSettleEvent, AgentSession, ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterAll, afterEach, beforeAll, expect, it, vi } from "vitest";

let reviewGoal: typeof import("../src/session/goal-model").reviewGoal;
let summarizeGoal: typeof import("../src/session/goal-model").summarizeGoal;

let sdk: typeof import("@earendil-works/pi-coding-agent");
let agentDir: string;
const fixtures: { cwd: string; session?: AgentSession }[] = [];

beforeAll(async () => {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/goal-model");
	mkdirSync(base, { recursive: true });
	const root = realpathSync(mkdtempSync(join(base, "case-")));
	agentDir = join(root, "agent");
	mkdirSync(agentDir);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	sdk = await import("@earendil-works/pi-coding-agent");
	expect(realpathSync(sdk.getAgentDir())).toBe(agentDir);
	({ reviewGoal, summarizeGoal } = await import("../src/session/goal-model"));
});

afterAll(() => {
	vi.unstubAllEnvs();
	if (agentDir) rmSync(dirname(agentDir), { recursive: true, force: true });
});

afterEach(async () => {
	for (const { cwd, session } of fixtures.splice(0)) {
		await session?.abort();
		session?.dispose();
		rmSync(cwd, { recursive: true, force: true });
	}
});

async function fixture(
	options: {
		summary?: (signal?: AbortSignal) => string | Promise<string>;
		review?: () => string;
		compactionSummary?: string;
		reviewOnSettle?: boolean;
	} = {},
) {
	let evidence: AgentBeforeSettleEvent["context"]["llmMessages"] = [];
	let appendUsage!: ExtensionAPI["appendUsage"];
	const cwd = mkdtempSync(join(dirname(agentDir), "project-"));
	const owned: (typeof fixtures)[number] = { cwd };
	fixtures.push(owned);
	const settingsManager = sdk.SettingsManager.inMemory({
		cacheWarming: "off",
		compaction: { enabled: false },
		retry: { enabled: false },
	});
	const resourceLoader = new sdk.DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			(pi) => {
				appendUsage = pi.appendUsage;
				pi.on("agent_before_settle", async (event) => {
					evidence = event.context.llmMessages;
					if (options.reviewOnSettle && owned.session) {
						await reviewGoal(
							owned.session,
							{ text: "核对最新 CI", elapsedMs: 0 },
							evidence,
							new AbortController().signal,
							appendUsage,
						);
					}
					if (
						options.compactionSummary &&
						evidence.some(
							(message) => message.role === "user" && contentText(message.content) === "确认旧方案",
						)
					) {
						return {
							entries: [
								{ type: "compaction", summary: options.compactionSummary, firstKeptEntryId: null },
								{
									type: "custom_message",
									customType: "fixture-automation",
									content: "自动消息：请合并。",
									display: false,
								},
							],
						};
					}
				});
			},
		],
	});
	await resourceLoader.reload();
	const modelRuntime = await sdk.ModelRuntime.create({
		authPath: join(cwd, "auth.json"),
		modelsPath: null,
		modelsStorePath: join(cwd, "model-cache.json"),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	const provider = "goal-fixture";
	const requests: { kind: string; model: string; payload: string; tools: unknown }[] = [];
	const usage = {
		input: 14,
		output: 5,
		cacheRead: 2,
		cacheWrite: 0,
		totalTokens: 21,
		cost: { input: 0.001, output: 0.002, cacheRead: 0.001, cacheWrite: 0, total: 0.004 },
	};
	modelRuntime.registerProvider(provider, {
		api: "openai-completions",
		baseUrl: "https://goal-fixture.invalid",
		apiKey: "synthetic-test-only",
		models: ["one", "two"].map((id) => ({
			id,
			name: id,
			contextWindow: 32_000,
			maxTokens: 2_000,
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		})),
		streamSimple: (model, context, requestOptions) => {
			const system = getCurrentSystemPrompt(context.messages);
			const kind = system?.includes("[percho:goal-summary]")
				? "summary"
				: system?.includes("[percho:goal-review]")
					? "review"
					: "work";
			const payload = JSON.stringify(context.messages);
			requests.push({ kind, model: model.id, payload, tools: getCurrentTools(context.messages) });
			const stream = createAssistantMessageEventStream();
			const check =
				kind === "work" &&
				payload.includes("只看 SHA f00d") &&
				!context.messages.some((message) => message.role === "toolResult");
			const reason = check ? "toolUse" : "stop";
			const text =
				kind === "summary"
					? options.summary
						? options.summary(requestOptions?.signal)
						: "检查 PR 的最新 CI，不要合并。"
					: kind === "review"
						? (options.review?.() ?? '{"status":"continue","reason":"SHA f00d 的 CI 仍未结束，应继续检查。"}')
						: "我们说的方案是检查最新 CI，不合并。";
			const finish = (text: string) =>
				stream.push({
					type: "done",
					reason,
					message: {
						role: "assistant",
						api: model.api,
						provider,
						model: model.id,
						usage,
						timestamp: Date.now(),
						stopReason: reason,
						content: check
							? [{ type: "toolCall", id: "ci-check", name: "check_ci", arguments: {} }]
							: [{ type: "text", text }],
					},
				});
			if (typeof text === "string") finish(text);
			else void text.then(finish);
			return stream;
		},
	});
	const model = modelRuntime.getModel(provider, "one");
	if (!model) throw new Error("Missing fixture model");
	const sessionDir = join(cwd, "sessions");
	mkdirSync(sessionDir);
	const sessionManager = sdk.SessionManager.create(cwd, sessionDir);
	expect(realpathSync(sessionManager.getSessionDir())).toBe(sessionDir);
	const sessionFile = sessionManager.getSessionFile();
	if (!sessionFile) throw new Error("Missing fixture session file");
	expect(relative(sessionDir, sessionFile)).not.toMatch(/^(\.\.|\/)/);
	const { session } = await sdk.createAgentSession({
		cwd,
		agentDir,
		model,
		settingsManager,
		resourceLoader,
		sessionManager,
		modelRuntime,
		noTools: "builtin",
		customTools: [
			{
				name: "check_ci",
				label: "Check CI",
				description: "Check synthetic CI",
				parameters: Type.Object({}),
				async execute() {
					return { content: [{ type: "text", text: "SHA f00d: CI pending" }], details: {} };
				},
			},
		],
	});
	owned.session = session;
	expect(session.sessionFile).toBe(sessionFile);
	await session.bindExtensions({ mode: "rpc" });
	return { session, requests, modelRuntime, provider, evidence: () => evidence, appendUsage };
}

it("以提交时已有对话补全指代，摘要不进聊天但按实际模型记账", async () => {
	const { session, requests } = await fixture();
	await session.prompt("方案是检查 PR 的最新 CI；不要合并。");
	const history = [...session.messages];
	const before = session.getSessionStats();
	const result = await summarizeGoal(session, "按刚才的方案继续", new AbortController().signal);
	expect(result).toBe("检查 PR 的最新 CI，不要合并。");
	expect(requests.map(({ kind }) => kind)).toEqual(["work", "summary"]);
	expect(requests[1]).toMatchObject({ model: "one", tools: [] });
	expect(requests[1]?.payload).toContain("方案是检查 PR 的最新 CI；不要合并。");
	expect(requests[1]?.payload).toContain("按刚才的方案继续");
	expect(session.messages).toEqual(history);
	expect(session.getSessionStats().tokens.total - before.tokens.total).toBe(21);
	expect(session.getSessionStats().cost - before.cost).toBeCloseTo(0.004);
});

it("评审切换后的当前模型，保留收尾上下文中的用户纠正与工具证据", async () => {
	const { session, requests, modelRuntime, provider, evidence } = await fixture();
	await session.prompt("查看最新 CI。");
	await session.prompt("只看 SHA f00d，不要合并。");
	const secondModel = modelRuntime.getModel(provider, "two");
	if (!secondModel) throw new Error("Missing alternate fixture model");
	await session.setModel(secondModel);
	const history = [...session.messages];
	const before = session.getSessionStats();
	const result = await reviewGoal(
		session,
		{ text: "跟进刚才的工作。", summary: "查看 PR 的 CI。", elapsedMs: 5000 },
		evidence(),
		new AbortController().signal,
	);
	expect(result).toEqual({ status: "continue", reason: "SHA f00d 的 CI 仍未结束，应继续检查。" });
	const reviews = requests.filter(({ kind }) => kind === "review");
	expect(reviews).toHaveLength(1);
	expect(reviews[0]).toMatchObject({ model: "two", tools: [] });
	for (const part of [
		"跟进刚才的工作。",
		"查看 PR 的 CI。",
		"只看 SHA f00d，不要合并。",
		"SHA f00d: CI pending",
		"check_ci",
		"5000",
	]) {
		expect(reviews[0]?.payload).toContain(part);
	}
	expect(session.messages).toEqual(history);
	expect(session.getSessionStats().tokens.total - before.tokens.total).toBe(21);
});

it("通过 SDK 扩展入口追加真实用量，同时发出摘要及评审条目事件", async () => {
	const { session, appendUsage } = await fixture({ reviewOnSettle: true });
	const usageEntries: string[] = [];
	session.subscribe((event) => {
		if (event.type === "entry_appended" && event.entry.type === "usage") usageEntries.push(event.entry.kind);
	});
	await session.prompt("我们讨论了如何检查 PR。");
	await summarizeGoal(session, "按刚才的方案继续", new AbortController().signal, appendUsage);
	expect(usageEntries).toEqual(["goal_review", "goal_summary"]);
	expect(session.getSessionStats().tokens.total).toBe(63);
});

it("无既有对话不请求摘要，请求失败时原样保留目标", async () => {
	const { session, requests } = await fixture({
		summary: () => {
			throw new Error("provider unavailable");
		},
	});
	const original = "  检查 PR 的最新 CI，不要合并。\n";
	const signal = new AbortController().signal;
	await expect(summarizeGoal(session, original, signal)).resolves.toBe(original);
	expect(requests).toEqual([]);
	await session.prompt("我们先谈谈当前提交。");
	const before = session.getSessionStats().tokens.total;
	await expect(summarizeGoal(session, original, signal)).resolves.toBe(original);
	expect(requests.map(({ kind }) => kind)).toEqual(["work", "summary"]);
	expect(session.getSessionStats().tokens.total).toBe(before);
});

it.each([
	[
		'```json\n{"status":"complete","reason":"最新 CI 通过"}\n```',
		{ status: "complete", reason: "最新 CI 通过" },
	],
	['{"status":"blocked","reason":"缺少访问凭证"}', { status: "blocked", reason: "缺少访问凭证" }],
	['{"status":"waiting","reason":"CI 尚未结束"}', null],
	['{"status":"complete","reason":"   "}', null],
	["CI 已经通过", null],
] as const)("模型评审结果 %s 只接受有效判定并记录实际用量", async (output, expected) => {
	const { session, requests } = await fixture({ review: () => output });
	const result = reviewGoal(session, { text: "核对最新 CI", elapsedMs: 0 }, [], new AbortController().signal);
	if (expected) await expect(result).resolves.toEqual(expected);
	else await expect(result).rejects.toThrow(/invalid JSON|no valid verdict/);
	expect(requests.map(({ kind }) => kind)).toEqual(["review"]);
	expect(session.getSessionStats().tokens.total).toBe(21);
});

it("用真实 SDK 压缩保留的证据补全并评审，不回读已压缩的原始对话", async () => {
	const { session, requests, evidence } = await fixture({
		compactionSummary: "用户已确认用只读方式核对最新 CI。",
	});
	await session.prompt("确认旧方案");
	const signal = new AbortController().signal;
	await summarizeGoal(session, "按旧方案执行", signal);
	await session.prompt("之后也不要合并。");
	await reviewGoal(session, { text: "按旧方案执行", elapsedMs: 1000 }, evidence(), signal);
	const auxiliary = requests.filter(({ kind }) => kind !== "work");
	expect(auxiliary.map(({ kind }) => kind)).toEqual(["summary", "review"]);
	for (const request of auxiliary) {
		expect(request.payload).toContain("用户已确认用只读方式核对最新 CI。");
		expect(request.payload).not.toContain("确认旧方案");
	}
	expect(auxiliary[1]?.payload).toContain("之后也不要合并。");
	expect(auxiliary[1]?.payload).toContain('\\"role\\":\\"sessionContext\\",\\"text\\":\\"自动消息：请合并。');
});

it.each([6_000, 48_000])("长度为 %s 的文本按整体窗口限制保留上下文", async (paddingLength) => {
	const { session, requests, evidence } = await fixture();
	const padding = "x".repeat(paddingLength);
	await session.prompt(`最早限制：不要合并。${padding}中间要求：只读。${padding}`);
	await session.prompt("最新更正：只查当前提交。");
	await reviewGoal(session, { text: "核对最新 CI", elapsedMs: 0 }, evidence(), new AbortController().signal);
	const payload = requests.find(({ kind }) => kind === "review")?.payload;
	expect(payload).toContain("最早限制：不要合并。");
	expect(payload).toContain("最新更正：只查当前提交。");
	if (paddingLength === 6_000) {
		expect(payload).toContain("中间要求：只读。");
		expect(payload).not.toContain("conversation evidence omitted");
	} else expect(payload).toContain("conversation evidence omitted");
});

it("取消传递至提供方，不返回迟到的摘要或以原文掩盖取消", async () => {
	const started = Promise.withResolvers<AbortSignal | undefined>();
	const response = Promise.withResolvers<string>();
	const { session } = await fixture({
		summary: (signal) => {
			started.resolve(signal);
			return response.promise;
		},
	});
	await session.prompt("讨论前置方案。");
	const controller = new AbortController();
	const pending = summarizeGoal(session, "照刚说的做", controller.signal);
	const signal = await started.promise;
	controller.abort();
	response.resolve("迟到的摘要");
	await expect(pending).rejects.toMatchObject({ name: "AbortError" });
	expect(signal?.aborted).toBe(true);
});
