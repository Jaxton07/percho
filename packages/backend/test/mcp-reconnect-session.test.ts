import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { McpAuthRequiredError, mcpNamespace } from "@earendil-works/pi-mcp";
import type { McpRuntimeInventory } from "@percho/shared";
import { expect, it, vi } from "vitest";
import type { PiBackend } from "../src/pi-backend";
import { latch, mcpWire, offlineModel, withMcpSession } from "./mcp-session-fixture";

function observe(backend: PiBackend) {
	const events: McpRuntimeInventory[] = [];
	backend.onMcpServersChanged((inventory) => events.push(inventory));
	return events;
}

async function selected(backend: PiBackend, events: McpRuntimeInventory[], sessionId: string) {
	const instance = events.at(-1)?.instances.find((item) => item.sessionId === sessionId);
	if (!instance) throw new Error("No SDK instance in the UI subscription");
	const query = await backend.getMcpConfig({ cwd: instance.cwd, instanceId: instance.instanceId });
	expect(query.selectedInstanceId).toBe(instance.instanceId);
	expect(query.runtime).toEqual(events.at(-1));
	const server = instance.servers.find((item) => item.name === "demo");
	const row = query.global.find((item) => item.name === "demo");
	expect(row).toMatchObject({ state: server?.state, tools: server?.tools });
	expect(row?.error).toBe(server?.error);
	return { instanceId: instance.instanceId, state: row?.state, tools: row?.tools, error: row?.error };
}

it("publishes one refresh, ignores a closing transport, and recovers the selected instance after failure", async () => {
	let names = ["initial"];
	const old = mcpWire(() => names);
	const replacement = mcpWire(() => ["replacement"]);
	const releaseStart = latch();
	const start = old.client.start.bind(old.client);
	const initialStart = vi.spyOn(old.client, "start").mockImplementation(async () => {
		await releaseStart.promise;
		await start();
	});
	const releaseClose = latch();
	const close = old.client.close.bind(old.client);
	let closeStarted = false;
	let holdRefresh = false;
	let heldRefresh = false;
	const send = old.client.send.bind(old.client);
	vi.spyOn(old.client, "send").mockImplementation(async (message) => {
		if (holdRefresh && "method" in message && message.method === "tools/list") {
			heldRefresh = true;
			return; // This unanswered request fails when the SDK closes its old client.
		}
		await send(message);
	});
	vi.spyOn(old.client, "close").mockImplementation(async () => {
		closeStarted = true;
		await releaseClose.promise;
		await close();
	});
	let attempt = 0;
	await withMcpSession(
		{ demo: { command: "unused", exposure: "direct" } },
		() => {
			if (++attempt === 1) return old.client;
			if (attempt === 2) throw new Error("fixture reconnect failed");
			return replacement.client;
		},
		async ({ backend, open }) => {
			const events = observe(backend);
			let retry: Promise<void> | undefined;
			let initial: Promise<void> | undefined;
			try {
				const session = await open();
				const view = () => selected(backend, events, session.sessionId);
				const target = await view();
				expect(target.state).toBe("not-started");
				initial = backend.reconnectMcpServer({ instanceId: target.instanceId, name: "demo" });
				await vi.waitFor(() => expect(initialStart).toHaveBeenCalledTimes(1));
				expect(await view()).toMatchObject({ state: "connecting", tools: [], error: undefined });
				releaseStart.resolve();
				await initial;
				await vi.waitFor(async () =>
					expect(await view()).toMatchObject({
						state: "connected",
						tools: [{ name: "mcp__demo__initial" }],
					}),
				);
				const { instanceId } = await view();
				const serverStates = () =>
					events.flatMap((item) => item.instances[0]?.servers.map((server) => server.state) ?? []);
				expect(serverStates()).toEqual(["not-started", "connecting", "connected"]);
				const before = events.length;
				names = [];
				await old.notify();
				await vi.waitFor(async () => expect(await view()).toMatchObject({ state: "connected", tools: [] }));
				expect(events.slice(before)).toHaveLength(1);
				expect(old.list).toHaveBeenCalledTimes(2);

				holdRefresh = true;
				await old.notify();
				await vi.waitFor(() => expect(heldRefresh).toBe(true));
				const beforeRetry = events.length;
				const reconnect = () => backend.reconnectMcpServer({ instanceId, name: "demo" });
				retry = reconnect();
				const failure = expect(retry).rejects.toThrow("fixture reconnect failed");
				await vi.waitFor(() => expect(closeStarted).toBe(true));
				names = ["stale"];
				await old.notify(); // The old transport is still alive, but no longer owns status or tools.
				expect(await view()).toMatchObject({ state: "connecting", tools: [], error: undefined });
				expect(events.slice(beforeRetry)).toHaveLength(1);
				releaseClose.resolve();
				await failure;
				expect(await view()).toMatchObject({ state: "failed", tools: [], error: "fixture reconnect failed" });
				await reconnect();
				expect(await view()).toMatchObject({
					instanceId,
					state: "connected",
					tools: [{ name: "mcp__demo__replacement" }],
					error: undefined,
				});
				const transitions = events.slice(beforeRetry).map((item) => item.instances[0].servers[0]);
				expect(transitions.map((server) => [server.state, server.error])).toEqual([
					["connecting", undefined],
					["failed", "fixture reconnect failed"],
					["connecting", undefined],
					["connected", undefined],
				]);
			} finally {
				releaseStart.resolve();
				releaseClose.resolve();
				await initial?.catch(() => undefined);
				await retry?.catch(() => undefined);
			}
		},
	);
}, 15_000);

it("reconnects after an external MCP sign-in without blocking unrelated scripts", async () => {
	const url = "https://example.invalid/mcp";
	const wire = mcpWire(() => ["signed_in"]);
	const token = vi.fn();
	const release = latch();
	let attempt = 0;
	await withMcpSession(
		{ demo: { url, exposure: "codemode" } },
		(_entry, _cwd, auth) => {
			if (++attempt === 1) throw new McpAuthRequiredError(new Response(null, { status: 401 }));
			const start = wire.client.start.bind(wire.client);
			vi.spyOn(wire.client, "start").mockImplementation(async () => {
				token(await auth?.token(new Headers()));
				await release.promise;
				await start();
			});
			return wire.client;
		},
		async ({ backend, agent, open }) => {
			const events = observe(backend);
			const session = await open();
			const view = () => selected(backend, events, session.sessionId);
			await vi.waitFor(async () => expect(await view()).toMatchObject({ state: "needs-auth", tools: [] }));
			const { instanceId } = await view();
			const mark = events.length;
			// Model a token stored by another process; no browser, OAuth server or real account is involved.
			writeFileSync(
				join(agent, "mcp-auth.json"),
				JSON.stringify({
					[`${mcpNamespace("demo")}|${url}`]: {
						serverUrl: url,
						tokens: { access_token: "fixture-token", token_type: "Bearer" },
					},
				}),
			);
			const model = offlineModel(session);
			const completed = vi.fn();
			const script = model.prompt("codemode", {
				code: `
					if (false) await tools.mcp__demo__signed_in({});
					text(await api({ query: "signed_in" }));
					text("finished before sign-in reconnect");
				`,
			});
			void script.then(completed, () => undefined);
			try {
				await vi.waitFor(() => expect(token).toHaveBeenCalledExactlyOnceWith("fixture-token"));
				await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1), { timeout: 5_000 });
				const result = await script;
				expect(result.result).toMatchObject({ toolName: "codemode", isError: false });
				expect(result.text).toContain("finished before sign-in reconnect");
				expect(result.text).toMatch(/connecting[^\n]*mcp__demo|mcp__demo[^\n]*connecting/i);
				expect(wire.list).not.toHaveBeenCalled();
				expect(await view()).toMatchObject({ instanceId, state: "connecting", tools: [] });
				release.resolve();
				await vi.waitFor(async () =>
					expect(await view()).toMatchObject({
						instanceId,
						state: "connected",
						tools: [{ name: "mcp__demo__signed_in" }],
						error: undefined,
					}),
				);
				expect(events.slice(mark).map((item) => item.instances[0].servers[0].state)).toEqual([
					"connecting",
					"connected",
				]);
			} finally {
				release.resolve();
				await script.catch(() => undefined);
			}
		},
	);
}, 15_000);
