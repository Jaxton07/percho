import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import type { ExtensionDialogRequest, ExtensionDialogResolved } from "@percho/shared";
import { afterEach, expect, it } from "vitest";
import { ExtensionDialogHost } from "../src/session/extension-dialog-host";
import { readSessionMessagesFromContent } from "../src/session/messages";
import { makeAskUserTool } from "../src/tools/ask-user";

const base = resolve(dirname(fileURLToPath(import.meta.url)), "../../../.local/tmp/ask-user/backend");
const cleanups: Array<() => void> = [];
afterEach(() => {
	for (const cleanup of cleanups.splice(0)) cleanup();
});

const AUTH = {
	header: "认证方式",
	question: "登录用哪种认证方式？",
	options: [
		{ label: "OAuth (Recommended)", description: "接入现有账号体系" },
		{ label: "API Key", description: "实现简单" },
	],
};

/**
 * 真实 SDK 会话：脚本化模型第一轮调用 ask_user，第二轮结束；工具接真实的每会话弹窗宿主。
 * onRequest 扮演用户（拿到请求后通过宿主作答 / 关闭），返回模型看到的工具结果。
 */
async function runAskUser(
	args: unknown,
	onRequest: (host: ExtensionDialogHost, request: ExtensionDialogRequest, session: AgentSession) => void,
) {
	mkdirSync(base, { recursive: true });
	const cwd = mkdtempSync(join(base, "session-"));
	const model: Model<"anthropic-messages"> = {
		id: "test",
		name: "test",
		provider: "anthropic",
		api: "anthropic-messages",
		baseUrl: "https://example.invalid",
		reasoning: false,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 10000,
		maxTokens: 100,
	};
	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off",
		retry: { enabled: false },
		compaction: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir: cwd,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
	});
	await resourceLoader.reload();
	const requests: ExtensionDialogRequest[] = [];
	const resolved: ExtensionDialogResolved[] = [];
	let session: AgentSession | undefined;
	const host: ExtensionDialogHost = new ExtensionDialogHost({
		onRequest: (request) => {
			requests.push(request);
			queueMicrotask(() => onRequest(host, request, session as AgentSession));
		},
		onResolved: (result) => resolved.push(result),
	});
	const manager = SessionManager.create(cwd, cwd);
	const created = await createAgentSession({
		cwd,
		agentDir: cwd,
		model,
		settingsManager,
		resourceLoader,
		tools: ["ask_user"],
		customTools: [makeAskUserTool((id) => (id === manager.getSessionId() ? host : undefined))],
		sessionManager: manager,
		modelRuntime: {
			getModel: () => model,
			hasConfiguredAuth: () => true,
			checkAuth: async () => ({ type: "api_key", key: "test" }),
		} as unknown as ModelRuntime,
	});
	session = created.session;
	host.bind(session.sessionId, cwd);
	let calls = 0;
	session.agent.streamFunction = async () => {
		const stream = createAssistantMessageEventStream();
		const toolUse = calls++ === 0;
		const message = {
			role: "assistant" as const,
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: toolUse ? ("toolUse" as const) : ("stop" as const),
			content: toolUse
				? [
						{
							type: "toolCall" as const,
							id: "ask-1",
							name: "ask_user",
							arguments: args as Record<string, unknown>,
						},
					]
				: [{ type: "text" as const, text: "done" }],
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		stream.push({ type: "done", reason: message.stopReason, message });
		return stream;
	};
	const live = session;
	cleanups.push(() => {
		live.dispose();
		rmSync(cwd, { recursive: true, force: true });
	});
	await live.prompt("ask me");
	const result = live.messages.find((message) => message.role === "toolResult");
	const text = result?.content.map((block) => (block.type === "text" ? block.text : "")).join("") ?? "";
	const history = readSessionMessagesFromContent(readFileSync(manager.getSessionFile() as string, "utf8"));
	const tool = history.flatMap((message) => (message.role === "assistant" ? message.tools : []))[0];
	return { result, text, requests, resolved, host, tool };
}

it("用户选一个选项：模型在同一轮收到逐题答案文本与结构化结果", async () => {
	const { result, text, requests } = await runAskUser({ questions: [AUTH] }, (host, request) =>
		host.respond(request.id, { answers: [{ selected: ["OAuth (Recommended)"] }] }),
	);
	expect(requests[0]).toMatchObject({ kind: "questions", questions: [AUTH] });
	expect(result?.isError).toBe(false);
	expect(text).toBe("User answered:\n1. [认证方式] 登录用哪种认证方式？ → OAuth (Recommended)");
	expect(result?.details).toEqual({ questions: [AUTH], answers: [{ selected: ["OAuth (Recommended)"] }] });
});

it("历史记录里的工具调用带问答回执（重开会话后聊天记录可见）", async () => {
	const { tool } = await runAskUser(
		{ questions: [AUTH, { ...AUTH, header: "备用", multiSelect: true }] },
		(host, request) =>
			host.respond(request.id, {
				answers: [
					{ selected: [], custom: " 先用 GitHub " },
					{ selected: ["API Key", "OAuth (Recommended)"] },
				],
			}),
	);
	expect(tool?.askUser).toEqual({
		rows: [
			{ header: "认证方式", question: AUTH.question, selected: [], custom: "先用 GitHub" },
			{ header: "备用", question: AUTH.question, selected: ["API Key", "OAuth (Recommended)"] },
		],
	});
});

it("多选、自行撰写回复、跳过与混合答案的文本格式", async () => {
	const FEATURES = {
		header: "功能",
		question: "需要哪些功能？",
		multiSelect: true,
		options: [{ label: "搜索" }, { label: "导出" }],
	};
	const { text } = await runAskUser({ questions: [FEATURES, AUTH, FEATURES, AUTH] }, (host, request) =>
		host.respond(request.id, {
			answers: [
				{ selected: ["搜索", "导出"] },
				{ selected: [], custom: "先用 SQLite" },
				{ selected: ["导出"], custom: "再加打印" },
				{ selected: [] },
			],
		}),
	);
	expect(text).toBe(
		[
			"User answered:",
			"1. [功能] 需要哪些功能？ → 搜索, 导出",
			"2. [认证方式] 登录用哪种认证方式？ → (custom) 先用 SQLite",
			"3. [功能] 需要哪些功能？ → 导出, (custom) 再加打印",
			"4. [认证方式] 登录用哪种认证方式？ → (skipped)",
		].join("\n"),
	);
});

it("用户关闭提问：返回关闭文本，不算失败", async () => {
	const { result, text, tool } = await runAskUser({ questions: [AUTH] }, (host, request) =>
		host.respond(request.id, { cancelled: true }),
	);
	expect(result?.isError).toBe(false);
	expect(text).toBe(
		"User dismissed the questions without answering. Proceed with your best judgment or ask in chat; do not re-ask the same questions.",
	);
	expect(result?.details).toEqual({ questions: [AUTH], dismissed: true });
	expect(tool?.askUser).toEqual({ dismissed: true });
});

it("用户按停止：卡片撤回，工具以错误结束", async () => {
	const { resolved } = await runAskUser({ questions: [AUTH] }, (_host, _request, session) => {
		void session.abort();
	});
	expect(resolved).toEqual([expect.objectContaining({ reason: "aborted" })]);
});

it("会话关闭：卡片撤回，工具以错误结束", async () => {
	const { result, text, resolved, tool } = await runAskUser({ questions: [AUTH] }, (host) => host.dispose());
	expect(resolved).toEqual([expect.objectContaining({ reason: "sessionClosed" })]);
	expect(tool?.askUser).toBeUndefined();
	expect(result?.isError).toBe(true);
	expect(text).toContain("ask_user was cancelled before receiving a response");
});

it.each([
	["题目为空", { questions: [] }],
	["超过 4 题", { questions: [AUTH, AUTH, AUTH, AUTH, AUTH] }],
	["选项少于 2 个", { questions: [{ ...AUTH, options: [AUTH.options[0]] }] }],
	[
		"选项超过 4 个",
		{ questions: [{ ...AUTH, options: ["a", "b", "c", "d", "e"].map((label) => ({ label })) }] },
	],
])("参数越界被拒且不弹卡片：%s", async (_name, args) => {
	const { result, requests } = await runAskUser(args, () => {});
	expect(result?.isError).toBe(true);
	expect(requests).toHaveLength(0);
});

it.each([
	["问题为空", { questions: [{ ...AUTH, question: "  " }] }, "question"],
	["短标签为空", { questions: [{ ...AUTH, header: "" }] }, "header"],
	["选项标签为空", { questions: [{ ...AUTH, options: [{ label: " " }, { label: "b" }] }] }, "label"],
	["选项标签重复", { questions: [{ ...AUTH, options: [{ label: "a" }, { label: "a" }] }] }, "Duplicate"],
])("空字段与重复标签被拒并说明原因：%s", async (_name, args, reason) => {
	const { result, text, requests } = await runAskUser(args, () => {});
	expect(result?.isError).toBe(true);
	expect(text).toContain(reason);
	expect(requests).toHaveLength(0);
});

it("不合法的应答被拒，请求保持待回答，之后合法应答仍能完成", async () => {
	const errors: string[] = [];
	const { text } = await runAskUser({ questions: [AUTH] }, (host, request) => {
		for (const answers of [
			[{ selected: ["不存在的选项"] }],
			[{ selected: ["OAuth (Recommended)", "API Key"] }],
			[],
		]) {
			try {
				host.respond(request.id, { answers });
			} catch (error) {
				errors.push(String(error));
			}
			expect(host.listPending()).toHaveLength(1);
		}
		host.respond(request.id, { answers: [{ selected: ["API Key"] }] });
	});
	expect(errors).toHaveLength(3);
	expect(text).toContain("→ API Key");
});

it("待回答的提问出现在待处理快照里（刷新窗口后可恢复）", async () => {
	let snapshot: ExtensionDialogRequest[] = [];
	await runAskUser({ questions: [AUTH] }, (host, request) => {
		snapshot = host.listPending();
		host.respond(request.id, { cancelled: true });
	});
	expect(snapshot).toEqual([expect.objectContaining({ kind: "questions", questions: [AUTH] })]);
});
