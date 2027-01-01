import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { mcpWire, offlineModel, withMcpSession } from "./mcp-session-fixture";

it("checks trust again before writing a queued project switch", async () => {
	await withMcpSession({}, undefined, async ({ agent, backend, cwd }) => {
		const { ProjectTrustStore } = await import("@earendil-works/pi-coding-agent");
		const trust = new ProjectTrustStore(agent);
		trust.set(cwd, true);
		mkdirSync(join(cwd, ".pi"), { recursive: true });
		const file = join(cwd, ".pi", "mcp.json");
		const original = JSON.stringify({ mcpServers: { demo: { command: "fixture-mcp" } } });
		writeFileSync(file, original);
		const pending = backend.upsertMcpServer({ scope: "project", cwd, name: "demo", enabled: false });
		trust.set(cwd, false);
		await expect(pending).rejects.toThrow(/trust/i);
		expect(readFileSync(file, "utf8")).toBe(original);
	});
});

it("only new sessions apply saved MCP switches in both directions", async () => {
	const tool = "mcp__demo__echo";
	const transports: ReturnType<typeof mcpWire>[] = [];
	await withMcpSession(
		{ demo: { command: "fixture-mcp", exposure: "direct" } },
		() => {
			const wire = mcpWire();
			transports.push(wire);
			return wire.client;
		},
		async ({ backend, cwd, open }) => {
			const original = await open();
			const model = offlineModel(original);
			await model.prompt();
			await vi.waitFor(() => expect(original.getActiveToolNames()).toContain(tool));
			const off = await backend.upsertMcpServer({ scope: "user", name: "demo", cwd, enabled: false });
			expect(off.config.global[0]).toMatchObject({
				configuredEnabled: false,
				state: "connected",
				tools: [{ name: tool }],
			});
			const disabled = await open();
			await offlineModel(disabled).prompt();
			expect(disabled.getActiveToolNames()).not.toContain(tool);
			const state = async (id: string) =>
				(await backend.getMcpConfig({ cwd })).runtime?.instances.find((item) => item.sessionId === id)
					?.servers[0]?.state;
			await vi.waitFor(async () => expect(await state(disabled.sessionId)).toBe("disabled"));
			expect(transports).toHaveLength(1);
			expect((await model.prompt(tool)).text).toContain("mcp-wire-echo");

			await backend.upsertMcpServer({ scope: "user", name: "demo", cwd, enabled: true });
			expect(await state(disabled.sessionId)).toBe("disabled");
			expect(disabled.getActiveToolNames()).not.toContain(tool);
			const reenabled = await open();
			await offlineModel(reenabled).prompt();
			await vi.waitFor(() => expect(reenabled.getActiveToolNames()).toContain(tool));
			expect(transports).toHaveLength(2);
			expect((await model.prompt(tool)).text).toContain("mcp-wire-echo");
		},
	);
}, 15_000);
