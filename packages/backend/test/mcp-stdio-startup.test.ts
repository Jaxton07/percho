import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { mcpWire, offlineModel, withMcpSession } from "./mcp-session-fixture";

it("reopens persisted empty histories without connecting any configured stdio server", async () => {
	const server = new URL("../../../scripts/fake-mcp-server.mjs", import.meta.url).href;
	const program = { command: process.execPath, args: ["history-marker.mjs"] };
	await withMcpSession(
		{ code: program, deferred: { ...program, exposure: "deferred" }, off: { ...program, enabled: false } },
		undefined,
		async ({ cwd, saveEmptyHistory, backend }) => {
			await writeFile(
				join(cwd, "history-marker.mjs"),
				`import { appendFileSync } from "node:fs";\nappendFileSync("history-starts", process.pid + "\\n");\nawait import(${JSON.stringify(server)});\n`,
			);
			const firstFile = saveEmptyHistory();
			const secondFile = saveEmptyHistory();
			const first = await backend.openSession(firstFile);
			const second = await backend.openSession(secondFile);
			expect((await backend.getMcpConfig({ cwd })).runtime?.instances).toHaveLength(2);
			await backend.closeSession(first.sessionId);
			const reopened = await backend.openSession(firstFile);
			expect(reopened.sessionId).toBe(first.sessionId);
			expect(second.sessionId).not.toBe(first.sessionId);
			const snapshots = (await backend.getMcpConfig({ cwd })).runtime?.instances ?? [];
			expect(snapshots).toHaveLength(2);
			for (const instance of snapshots)
				expect(Object.fromEntries(instance.servers.map(({ name, state }) => [name, state]))).toEqual({
					code: "not-started",
					deferred: "not-started",
					off: "disabled",
				});
			expect(existsSync(join(cwd, "history-starts"))).toBe(false);
		},
	);
}, 20_000);

it("retains the SDK's HTTP path when a URL and a command are both present", async () => {
	const wires = [mcpWire(), mcpWire()];
	let next = 0;
	await withMcpSession(
		{ remote: { url: "https://example.invalid/mcp", command: "unused" } },
		() => wires[next++].client,
		async ({ backend, cwd, open }) => {
			await Promise.all([open(), open()]);
			await expect
				.poll(async () =>
					(await backend.getMcpConfig({ cwd })).runtime?.instances.map(({ servers }) => servers[0]?.state),
				)
				.toEqual(["connected", "connected"]);
			expect(next).toBe(2);
		},
	);
}, 15_000);

it("opens sessions and runs unrelated code without starting a local MCP process", async () => {
	// The wrapper records the actual process start in the session cwd.
	const server = new URL("../../../scripts/fake-mcp-server.mjs", import.meta.url).href;
	const slow = { command: process.execPath, args: ["started.mjs"], exposure: "codemode" };
	await withMcpSession({ slow }, undefined, async ({ cwd, open }) => {
		await writeFile(
			join(cwd, "started.mjs"),
			`import { writeFileSync } from "node:fs";\nwriteFileSync("started", "ready");\nawait import(${JSON.stringify(server)});\n`,
		);
		const model = offlineModel(await open());
		const unrelated = await model.prompt("codemode", {
			code: `if (false) await tools.mcp__slow__echo({text:"unused"}); text("ran before handshake");`,
		});
		expect(unrelated.text).toContain("ran before handshake");
		expect(existsSync(join(cwd, "started"))).toBe(false);
		const requested = await model.prompt("codemode", {
			code: `text((await tools.mcp__slow__echo({text:"wire"})).content[0].text);`,
		});
		expect(requested.text).toContain('ok:{"text":"wire"}');
		expect(existsSync(join(cwd, "started"))).toBe(true);
	});
}, 20_000);

it("shares a stateless local MCP process and its catalog across sessions", async () => {
	const server = new URL("../../../scripts/fake-mcp-server.mjs", import.meta.url).href;
	const docs = {
		command: process.execPath,
		args: ["shared.mjs"],
		protocol: "2026-07-28",
		description: "documentation search",
		exposure: "deferred",
	};
	await withMcpSession(
		{ docs, other: { ...docs, args: ["other.mjs"] } },
		undefined,
		async ({ cwd, open, backend }) => {
			const pidFile = join(cwd, "pids");
			const launcher = `import { appendFileSync } from "node:fs";\nappendFileSync("pids", process.pid + "\\n");\nawait import(${JSON.stringify(server)});\n`;
			await writeFile(join(cwd, "shared.mjs"), launcher);
			const [a, b] = await Promise.all([open(), open()]);
			const first = offlineModel(a);
			const second = offlineModel(b);
			expect(existsSync(pidFile)).toBe(false);
			const searches = await Promise.all([
				first.prompt("tool_search", { query: "docs echo" }),
				second.prompt("tool_search", { query: "docs echo" }),
			]);
			for (const result of searches) expect(result.text).toContain("mcp__docs__echo");
			const instances = (await backend.getMcpConfig({ cwd })).runtime?.instances ?? [];
			expect(
				instances.map((instance) => instance.servers.find((server) => server.name === "other")?.state),
			).toEqual(["not-started", "not-started"]);
			const pids = (await readFile(pidFile, "utf8")).trim().split("\n").map(Number);
			expect(pids).toHaveLength(1);
			const otherCwd = join(cwd, "other-project");
			await mkdir(otherCwd);
			await writeFile(join(otherCwd, "shared.mjs"), launcher);
			const isolated = await open(otherCwd);
			expect((await offlineModel(isolated).prompt("tool_search", { query: "docs echo" })).text).toContain(
				"mcp__docs__echo",
			);
			const isolatedPid = Number((await readFile(join(otherCwd, "pids"), "utf8")).trim());
			expect(isolatedPid).not.toBe(pids[0]);
			await backend.closeSession(isolated.sessionId);
			await backend.closeSession(a.sessionId);
			expect((await second.prompt("mcp__docs__echo", { text: "still running" })).text).toContain(
				"still running",
			);
			expect((await readFile(pidFile, "utf8")).trim()).toBe(String(pids[0]));
			await backend.closeSession(b.sessionId);
			expect(() => process.kill(pids[0], 0)).toThrow();

			const c = offlineModel(await open());
			expect((await c.prompt("tool_search", { query: "echo" })).text).toContain("mcp__docs__echo");
			expect((await readFile(pidFile, "utf8")).trim()).toBe(String(pids[0]));
			expect((await c.prompt("mcp__docs__echo", { text: "restart" })).text).toContain("restart");
			expect((await readFile(pidFile, "utf8")).trim().split("\n")).toHaveLength(2);
		},
	);
}, 20_000);
