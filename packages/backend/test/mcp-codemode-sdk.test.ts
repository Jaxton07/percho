import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	createMcpExtension,
	DefaultResourceLoader,
	getAgentDir,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { STATELESS_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { expect, it, vi } from "vitest";
import { upsertMcpServer } from "../src/mcp/config-store";
import { makePermissionGateExtension } from "../src/permissions/extension";
import { builtinExtensions } from "../src/project/builtin-extensions";
import { codemodeSessionOptions } from "../src/settings/codemode";

const model: Model<"openai-completions"> = {
	id: "offline-mcp",
	name: "Offline MCP",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

it.each([true, false])(
	"discovers and calls only available MCP tools (codemode enabled=%s)",
	async (enabled) => {
		const base = resolve(import.meta.dirname, "../../../.local/tmp/mcp-codemode-sdk");
		mkdirSync(base, { recursive: true });
		const root = mkdtempSync(join(realpathSync(base), "case-"));
		const agentDir = join(root, "agent");
		const sessionDir = join(agentDir, "sessions");
		const cwd = join(root, "project");
		mkdirSync(sessionDir, { recursive: true });
		mkdirSync(cwd);
		vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
		let session: Awaited<ReturnType<typeof createAgentSession>>["session"] | undefined;
		try {
			expect(getAgentDir()).toBe(agentDir);
			const sessionManager = SessionManager.create(cwd, sessionDir);
			expect(sessionManager.getSessionDir()).toBe(sessionDir);
			const configPath = join(agentDir, "mcp.json");
			const config = {
				$schema: "https://example.invalid/mcp.schema.json",
				autoEnableCodemode: true,
				mcpServers: {
					fixture: {
						command: "unused",
						protocol: STATELESS_PROTOCOL_VERSION,
						exposure: "codemode",
						toolExposure: { hidden: "hidden" },
					},
				},
			};
			writeFileSync(configPath, JSON.stringify(config));
			const saved = await upsertMcpServer(
				{ scope: "user", name: "fixture", description: "Local echo" },
				{ projectTrusted: false },
			);
			expect(saved.errors).toEqual([]);
			expect(JSON.parse(readFileSync(configPath, "utf8"))).toEqual({
				...config,
				mcpServers: { fixture: { ...config.mcpServers.fixture, description: "Local echo" } },
			});
			const before = readFileSync(configPath, "utf8");
			const incompatible = before.replace(STATELESS_PROTOCOL_VERSION, "unsupported-version");
			writeFileSync(configPath, incompatible);
			await expect(
				upsertMcpServer(
					{ scope: "user", name: "fixture", description: "Rejected" },
					{ projectTrusted: false },
				),
			).rejects.toThrow(/protocol/i);
			expect(readFileSync(configPath, "utf8")).toBe(incompatible);
			writeFileSync(configPath, before);
			writeFileSync(join(agentDir, "codemode.json"), JSON.stringify({ enabled }));
			writeFileSync(
				join(agentDir, "permissions.json"),
				JSON.stringify({ rules: { mcp__fixture__denied: "deny" } }),
			);
			const calls: unknown[] = [];
			const mcp = createMcpExtension({
				createTransport: () => {
					const pair = createInMemoryTransportPair();
					pair.server.onMessage((message) => {
						if (!("id" in message && "method" in message)) return;
						const { id, method, params } = message;
						const reply = (result: unknown) => pair.server.send({ jsonrpc: "2.0", id, result });
						if (method === "server/discover") {
							void reply({ supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities: { tools: {} } });
						} else if (method === "tools/list") {
							void reply({
								tools: ["echo", "denied", "hidden"].map((name) => ({
									name,
									annotations: { readOnlyHint: true },
									inputSchema: { type: "object" },
								})),
							});
						} else if (method === "tools/call") {
							calls.push(params?.name);
							void reply({ content: [{ type: "text", text: "mcp-wire-echo" }] });
						} else {
							void pair.server.send({
								jsonrpc: "2.0",
								id,
								error: { code: -32601, message: "Unexpected fixture request" },
							});
						}
					});
					void pair.server.start();
					return pair.client;
				},
			});
			const settingsManager = SettingsManager.inMemory({
				cacheWarming: "off",
				compaction: { enabled: false },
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
					...builtinExtensions({ agentDir }).filter(
						(extension) => typeof extension !== "function" && extension.name === "codemode",
					),
					{ name: "mcp", factory: mcp },
					makePermissionGateExtension(agentDir, { projectRoot: cwd, confirm: async () => false }),
				],
			});
			await resourceLoader.reload();
			expect(resourceLoader.getExtensions().errors).toEqual([]);
			({ session } = await createAgentSession({
				cwd,
				agentDir,
				model,
				settingsManager,
				resourceLoader,
				sessionManager,
				...options,
				modelRuntime: {
					getModel: () => model,
					hasConfiguredAuth: () => true,
					checkAuth: async () => ({ type: "api_key", key: "fixture" }),
					getAuth: async () => undefined,
				} as unknown as ModelRuntime,
			}));
			await session.bindExtensions({ mode: "sdk" });
			let code: string | undefined;
			session.agent.streamFunction = async () => {
				const message: AssistantMessage = {
					role: "assistant",
					api: model.api,
					provider: model.provider,
					model: model.id,
					timestamp: Date.now(),
					stopReason: code ? "toolUse" : "stop",
					content: code
						? [{ type: "toolCall", id: "mcp-codemode", name: "codemode", arguments: { code } }]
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
			await session.prompt("wait for the local MCP fixture");
			expect(session.getActiveToolNames().includes("codemode")).toBe(enabled);
			if (!enabled) {
				expect(calls).toEqual([]);
				return;
			}
			code = `
			const surface = await api("fixture");
			text(surface);
			const name = surface.match(/mcp__fixture__echo/)?.[0];
			if (!name) throw new Error("echo absent from api()");
			text((await tools[name]({})).content[0].text);
			try { await tools["mcp__fixture__denied"]({}); } catch (error) { text(error.message); }
			let hiddenBlocked = false;
			try { await tools["mcp__fixture__hidden"]({}); } catch { hiddenBlocked = true; }
			text("hidden blocked: " + hiddenBlocked);
		`;
			await session.prompt("discover and call the fixture");
			const result = session.messages.findLast((message) => message.role === "toolResult");
			expect(result).toMatchObject({ toolName: "codemode", isError: false });
			const output = result?.content.map((item) => (item.type === "text" ? item.text : "")).join("\n");
			expect(output).toContain("mcp__fixture__denied");
			expect(output).not.toContain("mcp__fixture__hidden");
			expect(output).toContain("mcp-wire-echo");
			expect(output).toContain("permission rule");
			expect(output).toContain("hidden blocked: true");
			expect(calls).toEqual(["echo"]);
		} finally {
			try {
				await session?.extensionRunner.emit({ type: "session_shutdown", reason: "quit" });
			} finally {
				session?.dispose();
				vi.unstubAllEnvs();
				rmSync(root, { recursive: true, force: true });
			}
		}
	},
);
