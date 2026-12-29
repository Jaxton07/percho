import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { offlineModel, withMcpSession } from "./mcp-session-fixture";

const server = fileURLToPath(new URL("./fixtures/controlled-stdio-mcp.mjs", import.meta.url));

it.each([
	["no tools", { empty: true }, /No matching tools found[\s\S]*mcp__other/],
	["a failed handshake", { failHandshake: true }, /archive[\s\S]*failed:/i],
] as const)(
	"never starts a different server when a named search encounters %s",
	async (_case, options, message) => {
		await withMcpSession(
			{
				archive: { command: process.execPath, args: [server, "archive"], exposure: "deferred" },
				other: { command: process.execPath, args: [server, "other"], exposure: "deferred" },
			},
			undefined,
			async ({ cwd, open }) => {
				for (const [name, config] of [
					["archive", options],
					["other", {}],
				] as const) {
					await mkdir(join(cwd, name));
					await writeFile(join(cwd, name, "server.json"), JSON.stringify(config));
				}
				const model = offlineModel(await open());
				for (let attempt = 0; attempt < 2; attempt++) {
					const found = await model.prompt("tool_search", { query: "archive" });
					expect(found.text).toMatch(message);
					expect(existsSync(join(cwd, "other", "events.jsonl"))).toBe(false);
				}
			},
		);
	},
	15_000,
);

it("probes at most one unknown server when a broad search has no known match", async () => {
	await withMcpSession(
		{
			archive: { command: process.execPath, args: [server, "archive"], exposure: "deferred" },
			other: { command: process.execPath, args: [server, "other"], exposure: "deferred" },
		},
		undefined,
		async ({ cwd, open }) => {
			for (const name of ["archive", "other"]) {
				await mkdir(join(cwd, name));
				await writeFile(join(cwd, name, "server.json"), "{}");
			}
			const model = offlineModel(await open());
			const searched = await model.prompt("tool_search", { query: "echo" });
			expect(searched.text).toContain("mcp__archive__echo");
			expect(searched.text).toContain("Search by server name");
			expect(searched.text).toContain("mcp__other");
			const journal = await readFile(join(cwd, "archive", "events.jsonl"), "utf8");
			expect(journal.match(/"method":"tools\/list"/g)).toHaveLength(1);
			expect((await model.prompt("tool_search", { query: "echo" })).text).toContain("already available");
			expect(existsSync(join(cwd, "other", "events.jsonl"))).toBe(false);
		},
	);
}, 15_000);

it("validates tool searches before starting a cold server", async () => {
	await withMcpSession(
		{ archive: { command: process.execPath, args: [server, "archive"], exposure: "deferred" } },
		undefined,
		async ({ cwd, open }) => {
			const directory = join(cwd, "archive");
			await mkdir(directory);
			await writeFile(join(directory, "server.json"), "{}");
			const model = offlineModel(await open());
			expect((await model.prompt("tool_search", { query: " " })).text).toContain("query must not be empty");
			expect((await model.prompt("tool_search", { query: "archive", limit: 0 })).text).toContain(
				"limit must be a positive integer",
			);
			expect(existsSync(join(directory, "events.jsonl"))).toBe(false);
		},
	);
}, 15_000);

it("starts only the most specific named Code Mode namespace", async () => {
	await withMcpSession(
		{
			notes: { command: process.execPath, args: [server, "notes"] },
			notes__dev: { command: process.execPath, args: [server, "dev"] },
		},
		undefined,
		async ({ cwd, open }) => {
			for (const name of ["notes", "dev"]) {
				await mkdir(join(cwd, name));
				await writeFile(join(cwd, name, "server.json"), "{}");
			}
			const model = offlineModel(await open());
			const result = await model.prompt("codemode", { code: 'text(await api("notes__dev"));' });
			expect(result.text).toContain("mcp__notes__dev__echo");
			expect(existsSync(join(cwd, "notes", "events.jsonl"))).toBe(false);
		},
	);
}, 15_000);

it("describes a cached Code Mode namespace without starting the server again", async () => {
	await withMcpSession(
		{ docs: { command: process.execPath, args: [server, "docs"], protocol: "2026-07-28" } },
		undefined,
		async ({ cwd, open, backend }) => {
			const directory = join(cwd, "docs");
			await mkdir(directory);
			await writeFile(join(directory, "server.json"), "{}");
			const journal = join(directory, "events.jsonl");
			const offer = { code: 'text(await api("docs"));' };
			const first = await open();
			const second = offlineModel(await open());
			expect((await offlineModel(first).prompt("codemode", offer)).text).toContain("mcp__docs__echo");
			await backend.closeSession(first.sessionId);
			const initial = await readFile(journal, "utf8");
			expect((await second.prompt("codemode", offer)).text).toContain("mcp__docs__echo");
			expect(await readFile(journal, "utf8")).toBe(initial);
			const call = await second.prompt("codemode", {
				code: 'text((await tools.mcp__docs__echo({text:"live"})).content[0].text);',
			});
			expect(call.text).toContain("live");
			expect((await readFile(journal, "utf8")).match(/"method":"spawn"/g)).toHaveLength(2);
		},
	);
}, 15_000);
