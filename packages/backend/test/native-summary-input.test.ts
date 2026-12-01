import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import type { SessionRegistry } from "../src/session/registry";

const fixture = vi.hoisted(() => ({ agent: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
	...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
	getAgentDir: () => fixture.agent,
}));
const { PiBackend } = await import("../src/pi-backend");
const model: Model<"openai-completions"> = {
	id: "offline",
	name: "offline",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 20000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const answer: AssistantMessage = {
	role: "assistant",
	api: model.api,
	provider: model.provider,
	model: model.id,
	timestamp: 1,
	stopReason: "stop",
	content: [{ type: "text", text: "summary" }],
	usage: {
		input: 10,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 11,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
};

test.each(["manual", "automatic"] as const)(
	"%s compaction passes SDK-selected tool content to the summary model",
	async (mode) => {
		const base = resolve("../../.local/tmp/native-summary-input");
		mkdirSync(base, { recursive: true });
		const dir = mkdtempSync(join(base, "case-"));
		const cwd = join(dir, "project");
		fixture.agent = join(dir, "agent");
		mkdirSync(cwd);
		mkdirSync(fixture.agent);
		const home = process.env.HOME,
			agent = process.env.PI_CODING_AGENT_DIR;
		process.env.HOME = dir;
		process.env.PI_CODING_AGENT_DIR = fixture.agent;
		writeFileSync(
			join(fixture.agent, "settings.json"),
			JSON.stringify({
				cacheWarming: "off",
				retry: { enabled: false },
				compaction: { keepRecentTokens: 50, reserveTokens: 1000 },
				compactionGuard: { toolResultChars: 300, hardCapRatio: 0.01, protectTurns: 0 },
			}),
		);
		new ProjectTrustStore(fixture.agent).set(cwd, true);
		const backend = new PiBackend({ permissionGates: false });
		try {
			const { sessionId } = await backend.createSession({ cwd });
			const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(sessionId);
			if (!entry || entry.readOnly) throw new Error("missing writable session");
			const session = entry.session;
			session.agent.state.model = model;
			vi.spyOn(session.modelRuntime, "checkAuth").mockResolvedValue({ type: "api_key", source: "fixture" });
			const requests: unknown[][] = [];
			session.agent.streamFunction = async (_model, context) => {
				requests.push(structuredClone(context.messages));
				const stream = createAssistantMessageEventStream();
				stream.push({ type: "done", reason: "stop", message: answer });
				return stream;
			};
			for (let i = 0; i < 5; i++) {
				session.sessionManager.appendMessage({
					role: "user",
					content: [{ type: "text", text: `question-${i}` }],
					timestamp: i * 3,
				});
				session.sessionManager.appendMessage({
					...answer,
					usage: { ...answer.usage, input: 17000, totalTokens: 17001 },
					stopReason: "toolUse",
					content: [
						{ type: "thinking", thinking: `secret-${i}` },
						{ type: "toolCall", id: `call-${i}`, name: "read", arguments: { path: `argument-marker-${i}` } },
					],
					timestamp: i * 3 + 1,
				});
				session.sessionManager.appendMessage({
					role: "toolResult",
					toolCallId: `call-${i}`,
					toolName: "read",
					isError: false,
					content: [
						{
							type: "text",
							text: `start-${i}\nhead2\nhead3\nhead4\nhead5\n${"x".repeat(700)} RESULTMARK-${i} ${"y".repeat(700)}\ntail1\ntail2\ntail3`,
						},
					],
					timestamp: i * 3 + 2,
				});
			}
			session.refreshContext();
			if (mode === "manual") await backend.compact(sessionId);
			else {
				await backend.prompt(sessionId, "continue");
				await session.waitForIdle();
			}
			const summary = JSON.stringify(
				requests.filter((messages) => JSON.stringify(messages).includes("context summarization assistant")),
			);
			expect(summary).toContain("RESULTMARK-0");
			expect(summary).toContain("argument-marker-0");
			expect(summary).not.toContain("secret-0");
			expect(JSON.stringify(session.sessionManager.getEntries())).toContain("RESULTMARK-0");
		} finally {
			await backend.shutdown();
			vi.restoreAllMocks();
			if (home === undefined) delete process.env.HOME;
			else process.env.HOME = home;
			if (agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
			else process.env.PI_CODING_AGENT_DIR = agent;
			rmSync(dir, { recursive: true, force: true });
		}
	},
	30000,
);
