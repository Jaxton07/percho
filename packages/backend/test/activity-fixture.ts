import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createCodemodeExtension,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { expect, vi } from "vitest";
import { codemodeSessionOptions } from "../src/settings/codemode";

const model: Model<"openai-completions"> = {
	id: "offline-activity",
	name: "Offline activity",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export async function runActivityFixture(
	observe: (event: AgentSessionEvent) => void,
	pause: () => Promise<void>,
) {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/command-activity");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(realpathSync(base), "sdk-"));
	const agentDir = join(root, "agent"),
		cwd = join(root, "project"),
		sessionDir = join(agentDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	let session: AgentSession | undefined;
	try {
		expect(getAgentDir()).toBe(agentDir);
		const sessionManager = SessionManager.create(cwd, sessionDir);
		expect(sessionManager.getSessionDir()).toBe(sessionDir);
		const settingsManager = SettingsManager.inMemory({
			cacheWarming: "off",
			compaction: { enabled: false },
			retry: { enabled: false },
		});
		const options = codemodeSessionOptions(settingsManager, agentDir);
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir,
			settingsManager,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
			extensionFactories: [
				{ name: "codemode", builtin: true, factory: createCodemodeExtension({ mode: "on" }) },
				{
					name: "pause",
					factory(pi) {
						pi.on("tool_call", async (event) => {
							if (event.parentToolCallId) {
								await pause();
								return { block: true, reason: "Offline fixture" };
							}
						});
					},
				},
			],
		});
		await resourceLoader.reload();
		({ session } = await createAgentSession({
			cwd,
			agentDir,
			model,
			sessionManager,
			settingsManager,
			resourceLoader,
			...options,
			modelRuntime: {
				getModel: () => model,
				hasConfiguredAuth: () => true,
				checkAuth: async () => ({ type: "api_key", key: "fixture" }),
				getAuth: async () => undefined,
			} as unknown as ModelRuntime,
		}));
		await session.bindExtensions({ mode: "rpc" });
		session.setActiveToolsByName(["read", "bash", "codemode"]);
		session.subscribe(observe);
		let code: string | undefined = `
 if(false) await tools.bash({command:"ls"});
 try{await tools.read({path:"example.txt"});}catch{}
 try{await tools.bash({command:"rg example"});}catch{}
 await tools.bash({command:"npm test"});`;
		session.agent.streamFunction = async () => {
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: code ? "toolUse" : "stop",
				content: code
					? [{ type: "toolCall", id: "activity-root", name: "codemode", arguments: { code } }]
					: [{ type: "text", text: "done" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			code = undefined;
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
			return stream;
		};

		await session.prompt("Run the offline activity fixture");
	} finally {
		try {
			await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
		} finally {
			session?.dispose();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	}
}
