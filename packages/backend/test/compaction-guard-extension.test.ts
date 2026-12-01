import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { makeCompactionGuardExtension } from "../src/tools/compaction-guard/extension";
import { createCompactionRequestPolicy } from "../src/tools/compaction-guard/request-policy";
import type { CompactionGuardObservation } from "../src/tools/compaction-guard/types";

const model: Model<"openai-completions"> = {
	id: "observation-test",
	name: "observation-test",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

function response(text: string, error?: string): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		content: [{ type: "text", text }],
		stopReason: error ? "error" : "stop",
		...(error ? { errorMessage: error } : {}),
		usage: {
			input: 10,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 11,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

// The production extension observes results only. Legacy bound settings must not alter requests.
it.each(["manual", "threshold", "overflow", "failed"] as const)(
	"observes %s compaction without rewriting the SDK summary input",
	async (mode) => {
		const base = resolve(import.meta.dirname, "../../../.local/tmp/compaction-observation");
		mkdirSync(base, { recursive: true });
		const root = mkdtempSync(join(base, "case-"));
		const observations: CompactionGuardObservation[] = [];
		const summaries: string[] = [];
		writeFileSync(
			join(root, "settings.json"),
			JSON.stringify({ compactionGuard: { hardCapRatio: 0.001, toolResultChars: 1, protectTurns: 0 } }),
		);
		const manager = SessionManager.create(root, root);
		for (let index = 0; index < 5; index++) {
			manager.appendMessage({
				role: "user",
				content: `question ${index} ${"x".repeat(800)}`,
				timestamp: index,
			});
			manager.appendMessage({
				...response(`result ${index} ${"retained tool content ".repeat(100)}`),
				usage: {
					...response("").usage,
					input: mode === "threshold" ? 170_000 : 10,
					totalTokens: mode === "threshold" ? 170_001 : 11,
				},
			});
		}
		const resourceLoader = new DefaultResourceLoader({
			cwd: root,
			agentDir: root,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				makeCompactionGuardExtension({ reporter: (_id, observation) => observations.push(observation) }),
			],
		});
		await resourceLoader.reload();
		const { session } = await createAgentSession({
			cwd: root,
			agentDir: root,
			model,
			noTools: "all",
			resourceLoader,
			sessionManager: manager,
			settingsManager: SettingsManager.inMemory({
				cacheWarming: "off",
				retry: { enabled: false },
				compaction: { keepRecentTokens: 50 },
			}),
			modelRuntime: {
				getModel: () => model,
				hasConfiguredAuth: () => true,
				checkAuth: async () => ({ type: "api_key", key: "fixture" }),
				getAuth: async () => undefined,
			} as unknown as ModelRuntime,
		});
		session.setCompactionPolicy(createCompactionRequestPolicy(root));
		let normalRequests = 0;
		session.agent.streamFunction = async (_model, context) => {
			const summary = JSON.stringify(context.messages[0]).includes("context summarization assistant");
			if (summary) summaries.push(JSON.stringify(context.messages));
			const message = summary
				? response("short summary", mode === "failed" ? "401 Unauthorized" : undefined)
				: response(
						"normal answer",
						mode === "overflow" && normalRequests++ === 0 ? "prompt is too long" : undefined,
					);
			const stream = createAssistantMessageEventStream();
			if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
			else stream.push({ type: "done", reason: "stop", message });
			return stream;
		};
		try {
			if (mode === "failed") await expect(session.compact()).rejects.toThrow("401 Unauthorized");
			else if (mode === "manual") await session.compact();
			else await session.prompt("continue");
			expect(summaries.length).toBeGreaterThan(0);
			expect(summaries.join("\n")).toContain("result 0");
			expect(summaries.join("\n")).toContain("retained tool content ".repeat(50));
			expect(observations).toEqual([
				expect.objectContaining({
					phase: "settled",
					source: "sdk",
					reason: mode === "failed" ? "manual" : mode,
					outcome: mode === "failed" ? "failed" : "ok",
				}),
			]);
		} finally {
			session.dispose();
			rmSync(root, { recursive: true, force: true });
		}
	},
);
