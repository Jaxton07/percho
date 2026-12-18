import { existsSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { expect, it } from "vitest";
import { offlineModel, withMcpSession } from "./mcp-session-fixture";

it("completes unrelated code before a real stdio server has even started reading its pipe", async () => {
	// MCP starts in the session cwd. Gate the fixture's handshake, not the client's clock.
	const server = new URL("../../../scripts/fake-mcp-server.mjs", import.meta.url).href;
	const slow = { command: process.execPath, args: ["gated.mjs"], exposure: "codemode" };
	await withMcpSession({ slow }, undefined, async ({ cwd, open }) => {
		await writeFile(
			join(cwd, "gated.mjs"),
			`
import { watch, writeFileSync } from 'node:fs';
const released = new Promise(resolve => {
  const gate = watch('.', (_, name) => { if (name === 'release') { gate.close(); resolve(); } });
});
const timeout = setTimeout(() => process.exit(3), 12_000);
writeFileSync('started', 'ready');
await released;
clearTimeout(timeout);
await import(${JSON.stringify(server)});
`,
		);
		const model = offlineModel(await open());
		try {
			await expect.poll(() => existsSync(join(cwd, "started")), { timeout: 5_000 }).toBe(true);
			const unrelated = await model.prompt("codemode", {
				code: `if (false) await tools.mcp__slow__echo({text:"unused"}); text("ran before handshake");`,
			});
			expect(unrelated.text).toContain("ran before handshake");
		} finally {
			await writeFile(join(cwd, "release"), "go");
		}
		const result = await model.prompt("codemode", {
			code: `text((await tools.mcp__slow__echo({text:"wire"})).content[0].text);`,
		});
		expect(result.text).toContain('ok:{"text":"wire"}');
	});
}, 20_000);
