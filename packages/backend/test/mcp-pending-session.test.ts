import { writeFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { join } from "node:path";
import { McpAuthRequiredError } from "@earendil-works/pi-mcp";
import { expect, it, vi } from "vitest";
import type { PiBackend } from "../src/pi-backend";
import { latch, mcpWire, offlineModel, withMcpSession } from "./mcp-session-fixture";

function slowWire(failure?: Error) {
	const wire = mcpWire();
	const release = latch();
	const start = wire.client.start.bind(wire.client);
	const started = vi.spyOn(wire.client, "start").mockImplementation(async () => {
		await release.promise;
		if (failure) throw failure;
		await start();
	});
	return { ...wire, started, release: release.resolve };
}

// Observe precisely when a lookup/call starts waiting. The MCP transport has a different deadline.
// For the timeout case, deliver the actual timer callback without advancing unrelated SDK/worker clocks.
function deadlines(delay: number) {
	const callbacks = new Map<ReturnType<typeof setTimeout>, () => void>();
	const { setTimeout, clearTimeout } = globalThis;
	const schedule = vi.spyOn(globalThis, "setTimeout").mockImplementation((callback, ms, ...args) => {
		const handle = setTimeout(callback, ms, ...args);
		if (ms === delay) callbacks.set(handle, () => callback(...args));
		return handle;
	});
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation((handle) => {
		if (handle && typeof handle === "object") callbacks.delete(handle);
		return clearTimeout(handle);
	});
	return {
		get callbacks() {
			return [...callbacks.values()];
		},
		stop() {
			schedule.mockRestore();
			cancel.mockRestore();
		},
	};
}

const slow = { command: "unused", exposure: "codemode", timeout: 180 };
const callEcho = `text((await tools.mcp__slow__echo({})).content[0].text);`;

function pendingCall(backend: PiBackend, name = "mcp__slow__echo") {
	const observed = vi.fn();
	const unsubscribe = backend.onEvent((_id, event) => {
		if (event.type !== "tool_execution_update" || event.toolName !== "codemode") return;
		const calls = event.partialResult.details?.calls as Array<{ status: string; name: string }> | undefined;
		if (calls?.some((row) => row.name === name && row.status === "running")) observed();
	});
	return {
		wait: () => vi.waitFor(() => expect(observed).toHaveBeenCalled(), { timeout: 5_000 }),
		stop: unsubscribe,
	};
}

it("runs unrelated code and global search while a targeted call is waiting for its server", async () => {
	const wire = slowWire();
	await withMcpSession(
		{ slow },
		() => wire.client,
		async ({ backend, open }) => {
			const model = offlineModel(await open());
			let pending: ReturnType<typeof model.prompt> | undefined;
			const progress = pendingCall(backend);
			const runBeforeConnection = async (code: string) => {
				const settled = vi.fn();
				pending = model.prompt("codemode", { code });
				void pending.then(settled, settled);
				// On regression, fail before the test timeout so finally can release and drain the session.
				await vi.waitFor(() => expect(settled).toHaveBeenCalled(), { timeout: 5_000 });
				return pending;
			};
			try {
				expect(wire.started).not.toHaveBeenCalled();
				// The literal unreachable branch used to make reachesTools wait before executing the script.
				const unrelated = await runBeforeConnection(
					`if (false) await tools.mcp__slow__echo({}); text("unrelated finished");`,
				);
				expect(unrelated.result).toMatchObject({ toolName: "codemode", isError: false });
				expect(unrelated.text).toContain("unrelated finished");
				const search = await runBeforeConnection(`text(await api({query: "read"}));`);
				expect(search.result).toMatchObject({ toolName: "codemode", isError: false });
				expect(search.text).toContain("tools.read(");
				expect(search.text).toMatch(/connecting[^\n]*mcp__slow|mcp__slow[^\n]*connecting/i);
				expect(search.text).not.toContain("mcp__slow__echo");
				expect(wire.started).not.toHaveBeenCalled();
				pending = model.prompt("codemode", { code: callEcho });
				await progress.wait();
				await vi.waitFor(() => expect(wire.started).toHaveBeenCalledTimes(1));
				expect(wire.list).not.toHaveBeenCalled();
				expect(wire.calls).toEqual([]);
				wire.release();
				const outcome = await pending;
				expect(outcome.result).toMatchObject({ toolName: "codemode", isError: false });
				expect(outcome.text).toContain("mcp-wire-echo");
				expect(wire.calls).toEqual(["echo"]);
			} finally {
				wire.release();
				await pending?.catch(() => undefined);
				progress.stop();
			}
		},
	);
}, 15_000);

it("waits for a named API lookup even when the script makes no tool calls", async () => {
	const wire = slowWire();
	await withMcpSession(
		{ slow },
		() => wire.client,
		async ({ open }) => {
			const model = offlineModel(await open());
			// A lookup alone has no nested-call progress row; use its pending deadline as the barrier.
			const deadline = deadlines(60_000);
			const lookup = model.prompt("codemode", { code: `text(await api("slow"));` });
			try {
				await vi.waitFor(() => expect(deadline.callbacks).toHaveLength(1), { timeout: 5_000 });
				expect(wire.list).not.toHaveBeenCalled();
				wire.release();
				const result = await lookup;
				expect(result.result).toMatchObject({ toolName: "codemode", isError: false });
				expect(result.text).toContain("mcp__slow__echo");
				expect(wire.calls).toEqual([]);
			} finally {
				wire.release();
				await lookup.catch(() => undefined);
				deadline.stop();
			}
		},
	);
}, 15_000);

it.each([
	["failed", /failed to connect:.*fixture connection failed/i],
	["needs-auth", /needs a sign-in.*\/mcp login slow/i],
	["missing", /has no such tool.*mcp__slow__echo/i],
	["timeout", /still connecting after a minute/i],
] as const)(
	"explains why a pending tool is unavailable: %s",
	async (kind, reason) => {
		const failure =
			kind === "failed"
				? new Error("fixture connection failed")
				: kind === "needs-auth"
					? new McpAuthRequiredError(new Response(null, { status: 401 }))
					: undefined;
		const wire = slowWire(failure);
		const cfg =
			kind === "needs-auth"
				? { url: "https://example.invalid/mcp", exposure: "codemode", timeout: 180 }
				: slow;
		await withMcpSession(
			{ slow: cfg },
			() => wire.client,
			async ({ backend, open }) => {
				const model = offlineModel(await open());
				const waits = kind === "timeout" ? deadlines(60_000) : undefined;
				const progress = pendingCall(backend, kind === "missing" ? "mcp__slow__absent" : undefined);
				const code = kind === "missing" ? `await tools.mcp__slow__absent({});` : callEcho;
				const pending = model.prompt("codemode", { code });
				try {
					await progress.wait();
					if (waits) {
						expect(waits.callbacks).toHaveLength(1);
						waits.callbacks[0]();
					} else wire.release();
					const outcome = await pending;
					expect(outcome.result).toMatchObject({ toolName: "codemode", isError: true });
					expect(outcome.text).toMatch(reason);
					expect(wire.calls).toEqual([]);
					if (kind === "timeout") expect(wire.list).not.toHaveBeenCalled();
				} finally {
					wire.release();
					await pending.catch(() => undefined);
					progress.stop();
					waits?.stop();
				}
			},
		);
	},
	15_000,
);

it("reports a lazy MCP runtime load failure to a script already waiting for its tools", async () => {
	const gate = latch();
	const key = Symbol.for("percho.test.mcpRuntimeLoadGate");
	const global = globalThis as typeof globalThis & { [key]?: Promise<void> };
	global[key] = gate.promise;
	// Redirect only the SDK's lazy import, leaving its session factory and pending pipeline real.
	const source = `await globalThis[Symbol.for(${JSON.stringify(Symbol.keyFor(key))})]; throw new Error("fixture MCP runtime load failed");`;
	const hooks = registerHooks({
		resolve(specifier, context, next) {
			if (specifier === "./runtime.js" && context.parentURL?.endsWith("/extensions/mcp/runtime.lazy.js")) {
				return { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true };
			}
			return next(specifier, context);
		},
	});
	const createTransport = vi.fn(() => {
		throw new Error("transport should not be created when runtime failed");
	});
	try {
		await withMcpSession({ slow }, createTransport, async ({ backend, open }) => {
			let waiting: ReturnType<ReturnType<typeof offlineModel>["prompt"]> | undefined;
			const progress = pendingCall(backend);
			try {
				waiting = offlineModel(await open()).prompt("codemode", { code: callEcho });
				await progress.wait();
				gate.resolve();
				const result = await waiting;
				expect(result.result).toMatchObject({ toolName: "codemode", isError: true });
				expect(result.text).toMatch(/failed to connect:.*fixture MCP runtime load failed/i);
				expect(createTransport).not.toHaveBeenCalled();
			} finally {
				gate.resolve();
				await waiting?.catch(() => undefined);
				progress.stop();
			}
		});
	} finally {
		hooks.deregister();
		delete global[key];
	}
}, 15_000);

it("stops a pending call before a late connection and never sends it to the server", async () => {
	const wire = slowWire();
	await withMcpSession(
		{ slow },
		() => wire.client,
		async ({ backend, open }) => {
			const session = await open();
			const model = offlineModel(session);
			const progress = pendingCall(backend);
			const pending = model.prompt("codemode", { code: callEcho });
			try {
				await progress.wait();
				await backend.abort(session.sessionId);
				await pending;
				expect(wire.list).not.toHaveBeenCalled();
				wire.release();
				await vi.waitFor(async () => {
					expect((await backend.getMcpConfig()).runtime?.instances[0]?.servers[0]?.state).toBe("connected");
				});
				expect(wire.calls).toEqual([]);
			} finally {
				wire.release();
				await pending.catch(() => undefined);
				progress.stop();
			}
		},
	);
}, 15_000);

it.each(["withdrawn", "hidden"] as const)(
	"does not send a pending call when access is %s",
	async (state) => {
		const wire = slowWire();
		const config = state === "hidden" ? { ...slow, toolExposure: { echo: "hidden" } } : slow;
		await withMcpSession(
			{ slow: config },
			() => wire.client,
			async ({ agent, backend, open }) => {
				const allow = { rules: { codemode: "allow", mcp__slow__echo: "allow" } };
				const policy = join(agent, "permissions.json");
				writeFileSync(policy, JSON.stringify(allow));
				const model = offlineModel(await open());
				const progress = pendingCall(backend);
				const pending = model.prompt("codemode", { code: callEcho });
				try {
					await progress.wait();
					if (state === "withdrawn") {
						writeFileSync(policy, JSON.stringify({ rules: { ...allow.rules, mcp__slow__echo: "deny" } }));
					}
					wire.release();
					const outcome = await pending;
					expect(outcome.result).toMatchObject({ toolName: "codemode", isError: true });
					expect(outcome.text).toMatch(
						state === "withdrawn" ? /blocked by permission rule/i : /has no tools/i,
					);
					expect(wire.calls).toEqual([]);
				} finally {
					wire.release();
					await pending.catch(() => undefined);
					progress.stop();
				}
			},
			{ permissionGates: state === "withdrawn" },
		);
	},
	15_000,
);

it("does not call an MCP tool withdrawn while the script is waiting on another namespace", async () => {
	const waiting = slowWire();
	let published = ["echo"];
	const ready = mcpWire(() => published);
	await withMcpSession(
		{ slow, ready: slow },
		(entry) => (entry.name === "slow" ? waiting.client : ready.client),
		async ({ backend, open }) => {
			const model = offlineModel(await open());
			const progress = pendingCall(backend);
			const status = async () =>
				(await backend.getMcpConfig()).runtime?.instances[0]?.servers.find(
					(server) => server.name === "ready",
				);
			let run: ReturnType<typeof model.prompt> | undefined;
			try {
				await model.prompt("codemode", { code: 'text(await api("ready"));' });
				await vi.waitFor(async () =>
					expect(await status()).toMatchObject({
						state: "connected",
						tools: [{ name: "mcp__ready__echo" }],
					}),
				);
				run = model.prompt("codemode", {
					code: `
					const echo = tools.mcp__ready__echo;
					if (typeof echo !== "function") throw new Error("ready echo missing before withdrawal");
					await tools.mcp__slow__echo({});
					await echo({});
				`,
				});
				await progress.wait();
				published = [];
				await ready.notify();
				await vi.waitFor(async () => expect(await status()).toMatchObject({ state: "connected", tools: [] }));
				waiting.release();
				const outcome = await run;
				expect(outcome.result).toMatchObject({ toolName: "codemode", isError: true });
				expect(outcome.text).toMatch(
					/mcp__ready__echo.*(?:unavailable|not available|not found|not callable|unknown)|unknown tool.*mcp__ready__echo/i,
				);
				expect(waiting.calls).toEqual(["echo"]);
				expect(ready.calls).toEqual([]);
			} finally {
				waiting.release();
				await run?.catch(() => undefined);
				progress.stop();
			}
		},
	);
}, 15_000);

it("keeps the first prompt waiting for direct tools", async () => {
	const wire = slowWire();
	await withMcpSession(
		{ slow: { ...slow, exposure: "direct" } },
		() => wire.client,
		async ({ open }) => {
			const session = await open();
			const model = offlineModel(session);
			const waits = deadlines(10_000);
			const prompt = model.prompt();
			try {
				await vi.waitFor(() => expect(waits.callbacks).toHaveLength(1));
				expect(model.requests).not.toHaveBeenCalled();
				wire.release();
				await prompt;
				expect(model.requests).toHaveBeenCalledTimes(1);
				expect(model.requests.mock.calls[0]?.[0]).toContain("mcp__slow__echo");
			} finally {
				wire.release();
				await prompt.catch(() => undefined);
				waits.stop();
			}
		},
	);
}, 15_000);

it("lets the first model request proceed at the direct-tool deadline", async () => {
	const wire = slowWire();
	await withMcpSession(
		{ slow: { ...slow, exposure: "direct" } },
		() => wire.client,
		async ({ open }) => {
			const session = await open();
			const model = offlineModel(session);
			const waits = deadlines(10_000);
			const prompt = model.prompt();
			try {
				await vi.waitFor(() => expect(waits.callbacks).toHaveLength(1));
				waits.callbacks[0]();
				await prompt;
				expect(model.requests).toHaveBeenCalledTimes(1);
				expect(model.requests.mock.calls[0]?.[0]).not.toContain("mcp__slow__echo");
				wire.release();
				await vi.waitFor(() => expect(session.getActiveToolNames()).toContain("mcp__slow__echo"));
				await model.prompt();
				expect(model.requests.mock.calls[1]?.[0]).toContain("mcp__slow__echo");
			} finally {
				wire.release();
				await prompt.catch(() => undefined);
				waits.stop();
			}
		},
	);
}, 15_000);

it("still exposes a deferred tool to the model only after tool_search loads it", async () => {
	const wire = mcpWire();
	await withMcpSession(
		{ slow: { ...slow, exposure: "deferred" } },
		() => wire.client,
		async ({ open }) => {
			const session = await open();
			const model = offlineModel(session);
			expect(session.getActiveToolNames()).not.toContain("mcp__slow__echo");
			const found = await model.prompt("tool_search", { query: "echo" });
			expect(found.result).toMatchObject({ toolName: "tool_search", isError: false });
			expect(found.text).toContain("mcp__slow__echo");
			expect(session.getActiveToolNames()).toContain("mcp__slow__echo");
			const called = await model.prompt("mcp__slow__echo");
			expect(called.text).toContain("mcp-wire-echo");
			expect(wire.calls).toEqual(["echo"]);
		},
	);
}, 15_000);
