import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { offlineModel, withMcpSession } from "./mcp-session-fixture";

const server = fileURLToPath(new URL("./fixtures/controlled-stdio-mcp.mjs", import.meta.url));

it.each([
	["list_mcp_resources", "{}", "test://record"],
	["list_mcp_resource_templates", "{}", "test://records/{id}"],
	["read_mcp_resource", '{uri:"test://record"}', "A private fixture record"],
])(
	"discovers the target of %s without connecting another resource server",
	async (tool, input, result) => {
		await withMcpSession(
			{
				archive: { command: process.execPath, args: [server, "archive"] },
				other: { command: process.execPath, args: [server, "other"] },
			},
			undefined,
			async ({ cwd, open, backend }) => {
				for (const name of ["archive", "other"]) {
					await mkdir(join(cwd, name));
					await writeFile(join(cwd, name, "server.json"), JSON.stringify({ resources: true }));
				}
				const session = await open();
				const model = offlineModel(session);
				const response = await model.prompt("codemode", {
					code: `text(await tools.${tool}({...(${input}),server:" archive "}));`,
				});
				expect(response.text).toContain(result);
				const { global } = await backend.getMcpConfig({ cwd });
				expect(global.find(({ name }) => name === "archive")).toMatchObject({
					state: "connected",
					tools: [],
				});
				expect(global.find(({ name }) => name === "other")?.state).toBe("not-started");
				expect(existsSync(join(cwd, "other", "events.jsonl"))).toBe(false);
			},
		);
	},
	15_000,
);
