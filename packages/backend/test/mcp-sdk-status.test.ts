import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { createMcpExtension, getAgentDir, type McpRuntimeSnapshot } from "@earendil-works/pi-coding-agent";
import { McpAuthRequiredError, STATELESS_PROTOCOL_VERSION } from "@earendil-works/pi-mcp";
import { createInMemoryTransportPair } from "@earendil-works/pi-mcp/testing";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

let root: string;
let previousAgentDir: string | undefined;
let shutdown: (() => unknown) | undefined;
async function closeSession() {
	const handler = shutdown;
	shutdown = undefined;
	await handler?.();
}
beforeEach(() => {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/mcp-sdk-status");
	mkdirSync(base, { recursive: true });
	root = mkdtempSync(join(base, "case-"));
	previousAgentDir = process.env.PI_CODING_AGENT_DIR;
	const agentDir = join(root, "agent");
	process.env.PI_CODING_AGENT_DIR = agentDir;
	mkdirSync(agentDir);
	assert.equal(realpathSync(getAgentDir()), realpathSync(agentDir));
});
afterEach(async () => {
	try {
		await closeSession();
	} finally {
		if (previousAgentDir === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgentDir;
		rmSync(root, { recursive: true, force: true });
	}
});

type ExtensionApi = Parameters<ReturnType<typeof createMcpExtension>>[0];
type Handler = (...args: unknown[]) => unknown;
type Command = { handler: (args: string, ctx: unknown) => Promise<void> };

describe("MCP SDK status observer", () => {
	it.each(["auto", STATELESS_PROTOCOL_VERSION] as const)(
		"reports tool changes and reconnect for protocol %s",
		async (protocol) => {
			const events = new Map<string, Handler>();
			const commands = new Map<string, Command>();
			const snapshots: McpRuntimeSnapshot[] = [];
			const registered = new Map<string, Parameters<ExtensionApi["registerTool"]>[0]>();
			const stateless = protocol === STATELESS_PROTOCOL_VERSION;
			const requests: string[] = [];
			let subscriptionId: string | number | undefined;
			let refreshResponse: "success" | "failure" | "hold" = "success";
			let tools = Array.from({ length: 14 }, (_, i) => ({
				name: `tool_${i}`,
				inputSchema: { type: "object" },
				annotations: { readOnlyHint: i === 0 },
			}));
			let peer: ReturnType<typeof createInMemoryTransportPair>["server"] | undefined;
			const currentPeer = () => {
				assert(peer);
				return peer;
			};
			let client: ReturnType<typeof createInMemoryTransportPair>["client"] | undefined;
			const waitFor = (predicate: () => boolean) => expect.poll(predicate).toBe(true);
			const factory = createMcpExtension({
				loadConfig: () => ({
					servers: ["my-server", "my__server", "x".repeat(100), "empty"].map((name) => ({
						name,
						scope: "global" as const,
						source: "/isolated/mcp.json",
						config: {
							command: "unused",
							protocol,
							env: { TEST_TOKEN: "private-test-token" },
							exposure: "direct" as const,
						},
					})),
					errors: [],
				}),
				createTransport: (entry) => {
					const pair = createInMemoryTransportPair();
					if (entry.name === "my-server") {
						peer = pair.server;
						client = pair.client;
					}
					pair.server.onMessage((message) => {
						if (!("method" in message && "id" in message)) return;
						const { id, method } = message;
						const observed = entry.name === "my-server";
						if (observed) requests.push(method);
						const capabilities = { tools: { listChanged: true } };
						if (method === "subscriptions/listen") {
							if (observed) subscriptionId = id;
							void pair.server.send({
								jsonrpc: "2.0",
								method: "notifications/subscriptions/acknowledged",
								params: {
									notifications: { toolsListChanged: true },
									_meta: { "io.modelcontextprotocol/subscriptionId": id },
								},
							});
							return;
						}
						if (method === "tools/list" && observed && refreshResponse !== "success") {
							if (refreshResponse === "failure") {
								void pair.server.send({
									jsonrpc: "2.0",
									id,
									error: { code: -32603, message: "fixture list failed" },
								});
							}
							return;
						}
						const result =
							method === "initialize" && !stateless
								? { protocolVersion: "2025-03-26", capabilities, serverInfo: { name: "test", version: "1" } }
								: method === "server/discover" && stateless
									? { supportedVersions: [STATELESS_PROTOCOL_VERSION], capabilities }
									: method === "tools/call"
										? { content: [{ type: "text", text: "fixture tool response" }] }
										: { tools: entry.name === "empty" ? [] : tools };
						void pair.server.send({ jsonrpc: "2.0", id, result });
					});
					void pair.server.start();
					return pair.client;
				},
				logPath: join(root, "mcp.log"),
				onStatus: (snapshot) => {
					snapshots.push(snapshot);
					if (snapshot.servers.some((server) => server.state === "connecting"))
						throw new Error("observer failure");
				},
			});
			factory({
				on: (name: string, handler: Handler) => events.set(name, handler),
				registerToolRenderer() {},
				registerCommand: (name: string, command: Command) => commands.set(name, command),
				getMcpServers: () => [],
				registerTool: (tool: Parameters<ExtensionApi["registerTool"]>[0]) => registered.set(tool.name, tool),
				getAllTools: () => [],
				getActiveTools: () => [],
				setActiveTools() {},
			} as unknown as ExtensionApi);
			const ctx = { cwd: root, modelRegistry: {}, ui: { notify() {} } };
			shutdown = events.get("session_shutdown");
			await events.get("session_start")?.({}, ctx);
			await waitFor(() => snapshots.at(-1)?.servers.filter((s) => s.state === "connected").length === 4);
			const firstConnected = snapshots.findIndex((item) =>
				item.servers.some((server) => server.state === "connected"),
			);
			expect(
				snapshots
					.slice(firstConnected)
					.map((item) => item.servers.filter((s) => s.state === "connected").length),
			).toEqual([1, 2, 3, 4]);
			expect(requests[0]).toBe(stateless ? "server/discover" : "initialize");
			const snapshot = snapshots.at(-1);
			assert(snapshot);
			expect(JSON.stringify(snapshots)).not.toContain("private-test-token");
			for (const server of snapshot.servers) {
				expect(server.tools).toHaveLength(server.name === "empty" ? 0 : 14);
				for (const tool of server.tools) expect(registered.has(tool.name)).toBe(true);
			}
			expect(snapshot.servers[0].tools[0].readOnly).toBe(true);
			const echo = registered.get(snapshot.servers[0].tools[0].name);
			assert(echo);
			expect(await echo.execute("test", {}, undefined, undefined, ctx as never)).toMatchObject({
				content: [{ type: "text", text: "fixture tool response" }],
			});
			if (stateless) await expect.poll(() => subscriptionId).toBeDefined();
			const notifyTools = () =>
				currentPeer().send({
					jsonrpc: "2.0",
					method: "notifications/tools/list_changed",
					...(stateless
						? { params: { _meta: { "io.modelcontextprotocol/subscriptionId": subscriptionId } } }
						: {}),
				});
			refreshResponse = "failure";
			await notifyTools();
			await waitFor(() => !!snapshots.at(-1)?.servers[0].error?.includes("fixture list failed"));
			refreshResponse = "success";
			const beforeRefresh = snapshots.length;
			// A successful refresh with identical tool names still reports changed metadata and clears the failure.
			tools[0] = { ...tools[0], annotations: { readOnlyHint: false } };
			await notifyTools();
			await waitFor(() => snapshots.at(-1)?.servers[0].tools[0].readOnly === false);
			expect(snapshots.slice(beforeRefresh)).toHaveLength(1);
			expect(snapshots.at(-1)?.servers[0].error).toBeUndefined();
			tools = [];
			await notifyTools();
			await waitFor(() => snapshots.at(-1)?.servers[0].tools.length === 0);
			expect(snapshots.at(-1)?.servers[0].state).toBe("connected");
			// Leave a request in flight. Closing the old client rejects it, which must not become a refresh error.
			const beforeStale = snapshots.length;
			const listRequests = () => requests.filter((method) => method === "tools/list").length;
			const count = listRequests();
			refreshResponse = "hold";
			await notifyTools();
			await expect.poll(listRequests).toBe(count + 1);
			refreshResponse = "success";
			let releaseClose!: () => void;
			let closeStarted!: () => void;
			const started = new Promise<void>((resolve) => {
				closeStarted = resolve;
			});
			const barrier = new Promise<void>((resolve) => {
				releaseClose = resolve;
			});
			assert(client);
			const close = client.close.bind(client);
			client.close = async () => {
				closeStarted();
				await barrier;
				await close();
			};
			const command = commands.get("mcp");
			assert(command);
			const reconnecting = command.handler("reconnect my-server", ctx);
			const reconnectStates = () => snapshots.slice(beforeStale).map((item) => item.servers[0].state);
			await started;
			try {
				expect(reconnectStates()).toEqual(["connecting"]);
			} finally {
				releaseClose();
				await reconnecting;
			}
			expect(reconnectStates()).toEqual(["connecting", "connected"]);
			expect(snapshots.slice(beforeStale).every((item) => item.servers[0].error === undefined)).toBe(true);
			await currentPeer().close();
			await waitFor(() => snapshots.at(-1)?.servers[0].state === "disconnected");
			await command.handler("reconnect my-server", ctx);
			expect(snapshots.at(-1)?.servers[0]).toMatchObject({ state: "connected", tools: [] });
			expect(snapshots.at(-1)?.servers[0].error).toBeUndefined();
			await closeSession();
			expect(snapshots.at(-1)?.phase).toBe("closed");
		},
	);

	it("does not publish a pending refresh from a replaced registered server", async () => {
		const events = new Map<string, Handler>();
		const snapshots: McpRuntimeSnapshot[] = [];
		const transports: ReturnType<typeof createInMemoryTransportPair>[] = [];
		let description = "original";
		let heldRefresh = false;
		createMcpExtension({
			loadConfig: () => ({ servers: [], errors: [] }),
			logPath: join(root, "mcp.log"),
			createTransport: (entry) => {
				const pair = createInMemoryTransportPair();
				transports.push(pair);
				let listed = false;
				pair.server.onMessage((message) => {
					if (!("id" in message && "method" in message)) return;
					if (message.method === "tools/list" && listed) {
						heldRefresh = true;
						return;
					}
					const result =
						message.method === "initialize"
							? {
									protocolVersion: "2025-03-26",
									capabilities: { tools: { listChanged: true } },
									serverInfo: { name: "fixture", version: "1" },
								}
							: { tools: [{ name: entry.config.description, inputSchema: { type: "object" } }] };
					if (message.method === "tools/list") listed = true;
					void pair.server.send({ jsonrpc: "2.0", id: message.id, result });
				});
				void pair.server.start();
				return pair.client;
			},
			onStatus: (snapshot) => snapshots.push(snapshot),
		})({
			on: (name: string, handler: Handler) => events.set(name, handler),
			registerToolRenderer() {},
			registerTool() {},
			registerCommand() {},
			getMcpServers: () => [
				{
					name: "fixture",
					extensionPath: join(root, "test.ts"),
					config: { command: "unused", exposure: "direct", description },
				},
			],
			getAllTools: () => [],
			getActiveTools: () => [],
		} as unknown as ExtensionApi);
		const ctx = { cwd: root, modelRegistry: {}, ui: { notify() {} } };
		shutdown = events.get("session_shutdown");
		await events.get("session_start")?.({}, ctx);
		await expect.poll(() => snapshots.at(-1)?.servers[0]?.tools[0]?.name).toBe("mcp__fixture__original");
		await transports[0].server.send({ jsonrpc: "2.0", method: "notifications/tools/list_changed" });
		await expect.poll(() => heldRefresh).toBe(true);
		const before = snapshots.length;
		description = "replacement";
		await events.get("mcp_servers_change")?.({}, ctx);
		expect(snapshots.at(-1)?.servers[0]).toMatchObject({
			state: "connected",
			tools: [{ name: "mcp__fixture__replacement" }],
		});
		expect(
			snapshots
				.slice(before)
				.flatMap((snapshot) => snapshot.servers)
				.every(
					(server) =>
						server.error === undefined &&
						server.tools.every((tool) => tool.name !== "mcp__fixture__original"),
				),
		).toBe(true);
	});

	it("reports authorization required, a failed retry, and a connected retry with no tools", async () => {
		const events = new Map<string, Handler>();
		const commands = new Map<string, Command>();
		const snapshots: McpRuntimeSnapshot[] = [];
		let attempt = 0;
		createMcpExtension({
			loadConfig: () => ({
				servers: [
					{
						name: "auth",
						source: join(root, "agent", "mcp.json"),
						config: { url: "https://example.invalid/mcp", auth: { provider: "fixture" }, exposure: "direct" },
					},
				],
				errors: [],
			}),
			createTransport: () => {
				if (++attempt === 1) throw new McpAuthRequiredError(new Response(null, { status: 401 }));
				if (attempt === 2) throw new Error("fixture connection failed");
				const pair = createInMemoryTransportPair();
				pair.server.onMessage((message) => {
					if (!("method" in message && "id" in message)) return;
					void pair.server.send({
						jsonrpc: "2.0",
						id: message.id,
						result: {
							protocolVersion: "2025-03-26",
							capabilities: {},
							serverInfo: { name: "empty", version: "1" },
						},
					});
				});
				void pair.server.start();
				return pair.client;
			},
			logPath: join(root, "mcp.log"),
			onStatus: (snapshot) => snapshots.push(snapshot),
		})({
			on: (name: string, handler: Handler) => events.set(name, handler),
			registerToolRenderer() {},
			registerCommand: (name: string, command: Command) => commands.set(name, command),
			getMcpServers: () => [],
			getAllTools: () => [],
			getActiveTools: () => [],
		} as unknown as ExtensionApi);
		const ctx = { cwd: root, modelRegistry: {}, ui: { notify() {} } };
		const server = () => snapshots.at(-1)?.servers[0];
		const command = commands.get("mcp");
		assert(command);
		await events.get("session_start")?.({}, ctx);
		try {
			await expect.poll(() => server()?.state).toBe("needs-auth");
			await command.handler("reconnect auth", ctx);
			expect(server()).toMatchObject({ state: "failed", error: "fixture connection failed", tools: [] });
			await command.handler("reconnect auth", ctx);
			expect(server()).toMatchObject({ state: "connected", tools: [] });
			expect(server()?.error).toBeUndefined();
		} finally {
			await events.get("session_shutdown")?.();
		}
		expect(snapshots.at(-1)).toMatchObject({ phase: "closed", servers: [] });
	});

	it("reports a thrown configuration load as a structured running failure", async () => {
		const events = new Map<string, Handler>();
		const snapshots: McpRuntimeSnapshot[] = [];
		const failure = new Error("config load failed");
		const factory = createMcpExtension({
			loadConfig: () => {
				throw failure;
			},
			onStatus: (snapshot) => snapshots.push(snapshot),
		});
		factory({
			on: (name: string, handler: Handler) => events.set(name, handler),
			registerToolRenderer() {},
			registerCommand() {},
			getMcpServers: () => [],
		} as unknown as ExtensionApi);
		expect(() =>
			events.get("session_start")?.({}, { cwd: process.cwd(), modelRegistry: {}, ui: { notify() {} } }),
		).toThrow(failure);
		expect(snapshots.map((snapshot) => snapshot.phase)).toEqual(["starting", "running"]);
		expect(snapshots.at(-1)).toMatchObject({ errors: ["config load failed"], servers: [] });
		await events.get("session_shutdown")?.();
		expect(snapshots.at(-1)?.phase).toBe("closed");
	});

	it("reports startup and shutdown even when the observer throws", async () => {
		const events = new Map<string, Handler>();
		const snapshots: McpRuntimeSnapshot[] = [];
		const factory = createMcpExtension({
			loadConfig: () => ({ servers: [], errors: ["bad config"] }),
			onStatus: (snapshot) => {
				snapshots.push(snapshot);
				throw new Error("observer failure");
			},
		});
		factory({
			on: (name: string, handler: Handler) => events.set(name, handler),
			registerToolRenderer() {},
			registerCommand() {},
			getMcpServers: () => [],
		} as unknown as ExtensionApi);
		await events.get("session_start")?.({}, { cwd: process.cwd(), modelRegistry: {}, ui: { notify() {} } });
		expect(snapshots[0].phase).toBe("starting");
		expect(snapshots.at(-1)).toMatchObject({ phase: "running", servers: [], errors: ["bad config"] });
		await events.get("session_shutdown")?.();
		expect(snapshots.at(-1)).toMatchObject({ phase: "closed", servers: [] });
	});
});
