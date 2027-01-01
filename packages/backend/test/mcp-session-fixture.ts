import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentTools,
	type Model,
} from "@earendil-works/pi-ai";
import { type createMcpExtension, getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { expect, vi } from "vitest";
import { PiBackend, type PiBackendOptions } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";

type McpTransportFactory = NonNullable<
	NonNullable<Parameters<typeof createMcpExtension>[0]>["createTransport"]
>;
const transport = vi.hoisted(() => ({ create: undefined as McpTransportFactory | undefined }));
// Only substitute the wire. Keep the official loader, MCP factory, observer, and backend commands.
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
	const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...sdk,
		createMcpExtension: (options: Parameters<typeof sdk.createMcpExtension>[0]) =>
			sdk.createMcpExtension({ ...options, createTransport: transport.create }),
	};
});

function verifyLocalSession(cwd: string, agent: string, manager: SessionManager) {
	const sessionDir = relative(join(agent, "sessions"), manager.getSessionDir());
	if (!sessionDir || sessionDir === ".." || sessionDir.startsWith(`..${sep}`) || isAbsolute(sessionDir)) {
		throw new Error(`Unexpected session directory for ${cwd}: ${manager.getSessionDir()}`);
	}
	const file = manager.getSessionFile();
	expect(file && dirname(file)).toBe(manager.getSessionDir());
}

async function openSession(backend: PiBackend, cwd: string, agent: string) {
	const meta = await backend.createSession({ cwd });
	const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(meta.sessionId);
	if (!entry) throw new Error("Missing live SDK session");
	verifyLocalSession(cwd, agent, entry.session.sessionManager);
	return entry.session;
}

type Fixture = {
	backend: PiBackend;
	agent: string;
	cwd: string;
	open: (project?: string) => ReturnType<typeof openSession>;
	saveEmptyHistory: () => string;
};

export async function withMcpSession(
	servers: Record<string, object>,
	create: McpTransportFactory | undefined,
	run: (fixture: Fixture) => Promise<void>,
	options?: PiBackendOptions,
) {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/mcp-session-integration");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(realpathSync(base), "case-"));
	const dirs = {
		home: join(root, "home"),
		tmp: join(root, "tmp"),
		agent: join(root, "agent"),
		cwd: join(root, "project"),
	};
	let backend: PiBackend | undefined;
	try {
		for (const dir of Object.values(dirs)) mkdirSync(dir);
		vi.stubEnv("HOME", dirs.home);
		vi.stubEnv("USERPROFILE", dirs.home);
		vi.stubEnv("TMPDIR", dirs.tmp);
		vi.stubEnv("TEMP", dirs.tmp);
		vi.stubEnv("TMP", dirs.tmp);
		vi.stubEnv("PI_CODING_AGENT_DIR", dirs.agent);
		vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
		expect(realpathSync(homedir())).toBe(dirs.home);
		expect(realpathSync(tmpdir())).toBe(dirs.tmp);
		expect(realpathSync(getAgentDir())).toBe(dirs.agent);
		mkdirSync(join(dirs.agent, "sessions"));
		verifyLocalSession(dirs.cwd, dirs.agent, SessionManager.create(dirs.cwd));
		writeFileSync(join(dirs.agent, "mcp.json"), JSON.stringify({ mcpServers: servers }));
		writeFileSync(
			join(dirs.agent, "settings.json"),
			JSON.stringify({
				cacheWarming: "off",
				compaction: { enabled: false },
				retry: { enabled: false },
			}),
		);
		transport.create = create;
		const instance = new PiBackend({ projectTrust: false, permissionGates: false, ...options });
		backend = instance;
		await run({
			backend: instance,
			agent: dirs.agent,
			cwd: dirs.cwd,
			open: (project = dirs.cwd) => openSession(instance, project, dirs.agent),
			saveEmptyHistory: () => {
				const session = SessionManager.create(dirs.cwd);
				verifyLocalSession(dirs.cwd, dirs.agent, session);
				const file = session.getSessionFile();
				const header = session.getHeader();
				if (!file || !header) throw new Error("Missing private session header");
				mkdirSync(dirname(file), { recursive: true });
				writeFileSync(file, `${JSON.stringify(header)}\n`, { flag: "wx" });
				return file;
			},
		});
	} finally {
		try {
			await backend?.shutdown();
		} finally {
			transport.create = undefined;
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			rmSync(root, { recursive: true, force: true });
		}
	}
}

export function offlineModel(session: Awaited<ReturnType<typeof openSession>>) {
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
	session.agent.state.model = model;
	vi.spyOn(session.modelRuntime, "checkAuth").mockResolvedValue({ type: "api_key", key: "fixture" });
	let call: { name: string; input: Record<string, unknown> } | undefined;
	let serial = 0;
	const requests = vi.fn<(toolNames: string[]) => void>();
	session.agent.streamFunction = async (_model, context) => {
		requests(getCurrentTools(context.messages).map(({ name }) => name));
		const message: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: call ? "toolUse" : "stop",
			content: call
				? [{ type: "toolCall", id: `mcp-${++serial}`, name: call.name, arguments: call.input }]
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
		call = undefined;
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
		return stream;
	};
	return {
		requests,
		async prompt(name?: string, input: Record<string, unknown> = {}) {
			call = name ? { name, input } : undefined;
			const before = session.messages.length;
			await session.prompt("exercise the offline MCP fixture");
			const result = session.messages.slice(before).findLast((message) => message.role === "toolResult");
			return {
				result,
				text: result?.content.map((part) => (part.type === "text" ? part.text : "")).join("\n"),
			};
		},
	};
}

export function latch() {
	return Promise.withResolvers<void>();
}

export function mcpWire(toolList: () => string[] = () => ["echo"]) {
	const pair = createInMemoryTransportPair();
	const calls: unknown[] = [];
	const list = vi.fn(toolList);
	pair.server.onMessage((message) => {
		if (!("id" in message && "method" in message)) return;
		const { id, method, params } = message;
		const reply = (result: unknown) => pair.server.send({ jsonrpc: "2.0", id, result });
		if (method === "initialize") {
			return reply({
				protocolVersion: "2025-03-26",
				capabilities: { tools: { listChanged: true } },
				serverInfo: { name: "fixture", version: "1" },
			});
		}
		if (method === "tools/list") {
			return reply({
				tools: list().map((name) => ({
					name,
					description: `Fixture ${name}`,
					inputSchema: { type: "object" },
				})),
			});
		}
		if (method === "tools/call") {
			calls.push(params?.name);
			return reply({ content: [{ type: "text", text: "mcp-wire-echo" }] });
		}
		return pair.server.send({
			jsonrpc: "2.0",
			id,
			error: { code: -32601, message: "Unexpected fixture request" },
		});
	});
	void pair.server.start();
	return {
		...pair,
		calls,
		list,
		notify: () => pair.server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" }),
	};
}
