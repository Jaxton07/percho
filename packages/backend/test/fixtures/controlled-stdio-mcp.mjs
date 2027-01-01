import { appendFileSync, existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as wait } from "node:timers/promises";

const directory = process.argv[2];
const configuration = JSON.parse(readFileSync(join(directory, "server.json"), "utf8"));
const journal = (event) =>
	appendFileSync(join(directory, "events.jsonl"), `${JSON.stringify({ pid: process.pid, ...event })}\n`);
const capabilities = configuration.resources ? { resources: {} } : { tools: {} };
const input = createInterface({ input: process.stdin });
input.on("close", () => process.exit(0));
journal({ method: "spawn" });

async function handle({ id, method, params }) {
	if (id === undefined) return;
	journal({ method, arguments: params?.arguments });
	const reply = (result) => process.stdout.write(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`);
	if (method === "initialize" && configuration.statelessOnly) {
		process.stdout.write(
			`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: "Use server/discover" } })}\n`,
		);
		return;
	}
	if (method === "initialize" || method === "server/discover") {
		if (configuration.failHandshake) process.exit(1);
		while (configuration.hold && !existsSync(join(directory, "release"))) await wait(15);
		journal({ method: "handshake-complete" });
		if (method === "initialize") {
			reply({
				protocolVersion: "2025-03-26",
				capabilities,
				serverInfo: { name: "controlled", version: "1" },
			});
		} else {
			reply({ supportedVersions: ["2026-07-28"], capabilities });
		}
		return;
	}
	switch (method) {
		case "tools/list":
			reply({
				tools: configuration.empty
					? []
					: [
							{
								name: "echo",
								description: "Echo the controlled acceptance fixture",
								inputSchema: {
									type: "object",
									properties: configuration.schemaChanged
										? { text: { type: "string" }, context: { type: "string" } }
										: { text: { type: "string" } },
									required: configuration.schemaChanged ? ["text", "context"] : ["text"],
								},
								annotations: configuration.writable ? {} : { readOnlyHint: true },
							},
						],
			});
			return;
		case "tools/call":
			if (configuration.dropCall) process.exit(0);
			reply({ content: [{ type: "text", text: params.arguments.text }] });
			return;
		case "resources/list":
			reply({ resources: [{ uri: "test://record", name: "Record" }] });
			return;
		case "resources/templates/list":
			reply({ resourceTemplates: [{ uriTemplate: "test://records/{id}", name: "Record template" }] });
			return;
		case "resources/read":
			reply({ contents: [{ uri: params.uri, text: "A private fixture record" }] });
			return;
		default:
			process.stdout.write(
				`${JSON.stringify({ jsonrpc: "2.0", id, error: { code: -32601, message: method } })}\n`,
			);
	}
}

input.on("line", (line) => {
	void handle(JSON.parse(line)).catch((error) => {
		process.stderr.write(`${error.message}\n`);
		process.exitCode = 1;
		input.close();
	});
});
