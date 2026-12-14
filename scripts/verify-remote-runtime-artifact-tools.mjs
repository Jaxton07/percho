/** Standalone or installed release in a disposable Linux container. No checkout dependencies. */
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, realpath, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { readAgentDocs } from "./agent-docs.mjs";
import { videoProbe } from "./release/packaged-video.mjs";

const entry = process.env.PERCHO_RUNTIME_TEST_ENTRY;
if (
	process.platform !== "linux" ||
	!(
		entry === "/runtime/entry.mjs" ||
		/^\/state\/安装 包\/\.percho\/releases\/v[^/]+\/entry\.mjs$/.test(entry ?? "")
	)
)
	throw new Error("Standalone Linux fixture required");
const packageRoot = dirname(entry);
assert.equal(await realpath(entry), entry);
const { RuntimeClient } = await import(pathToFileURL(join(packageRoot, "client.mjs")).href);
const manifest = JSON.parse(await readFile(join(packageRoot, "package.json"), "utf8"));
const expectedDocsRoot = join(packageRoot, "agent-docs");
const docs = await readAgentDocs(expectedDocsRoot);
const readTopics = ["app/remote.md", "tools/channels.md"];
const exec = promisify(execFile),
	root = "/state/a",
	cwd = "/state/项目 tools";
assert.equal(await realpath("/state"), "/state");
await mkdir(`${root}/agent/extensions`, { recursive: true, mode: 0o700 });
await mkdir(`${root}/agent/sessions`, { recursive: true, mode: 0o700 });
assert.equal(await realpath(`${root}/agent/sessions`), `${root}/agent/sessions`);
await mkdir(join(cwd, "agent-docs/app"), { recursive: true });
assert.equal(await realpath(`${root}/agent`), `${root}/agent`);
assert.equal(await realpath(cwd), cwd);
await writeFile(join(cwd, "agent-docs/app/remote.md"), "PROJECT_COPY_MUST_NOT_BE_READ\n");
await writeFile(
	`${root}/agent/mcp.json`,
	JSON.stringify({
		mcpServers: {
			fixture: { command: process.execPath, args: ["/verify/fake-mcp-server.mjs"], exposure: "codemode" },
		},
	}),
);
await writeFile(
	`${root}/agent/extensions/active-tools.ts`,
	"export default function(pi){pi.on('session_start',()=>pi.setActiveTools([...new Set([...pi.getActiveTools(),'grep','find','ls','codemode'])]));}",
);
const video = await videoProbe(packageRoot, cwd);
let modelDocsRoots;
const modelDocResults = new Map();
const model = createServer(async (request, response) => {
	let body = "";
	for await (const chunk of request) body += chunk;
	const data = JSON.parse(body);
	const toolCalls = data.messages.flatMap((message) => message.tool_calls ?? []);
	const called = toolCalls.map((call) => call.function.name);
	modelDocsRoots ??= data.messages
		.filter(
			(message) => ["system", "developer"].includes(message.role) && typeof message.content === "string",
		)
		.flatMap((message) => [...message.content.matchAll(/^Percho docs: (.+)$/gm)].map((match) => match[1]));
	for (const message of data.messages) {
		if (message.role === "tool" && message.tool_call_id.startsWith("artifact-doc-"))
			modelDocResults.set(message.tool_call_id, message.content);
	}
	response.writeHead(200, { "Content-Type": "text/event-stream" });
	const send = (delta, finish_reason = null) =>
		response.write(
			`data: ${JSON.stringify({ id: "artifact", object: "chat.completion.chunk", created: 1, model: "m", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
		);
	send({ role: "assistant" });
	let calls;
	if (!called.includes("write"))
		calls = [
			{ name: "write", args: { path: "proof.txt", content: "ARTIFACT_ORIGINAL\n" } },
			{ name: "bash", args: { command: "printf ARTIFACT_BASH" } },
		];
	else if (!called.includes("codemode"))
		calls = [
			{ name: "edit", args: { path: "proof.txt", oldText: "ARTIFACT_ORIGINAL", newText: "ARTIFACT_EDITED" } },
			{ name: "grep", args: { pattern: "ARTIFACT", path: cwd } },
			{ name: "find", args: { pattern: "*.txt", path: cwd } },
			{ name: "ls", args: { path: cwd } },
			{ name: "read", args: { path: "proof.txt" } },
			{
				name: "codemode",
				args: {
					code: 'text("ARTIFACT_CODEMODE");text(await tools.read({path:"proof.txt"}));text((await tools.mcp__fixture__echo({text:"ARTIFACT_MCP"})).content[0].text);',
				},
			},
		];
	else if (
		!toolCalls.some((call) => call.id === "artifact-doc-0") &&
		modelDocsRoots.length === 1 &&
		modelDocsRoots[0] === expectedDocsRoot
	) {
		// The model calls read using the path it received, never a lookup from the project or checkout.
		calls = readTopics.map((topic, index) => ({
			id: `artifact-doc-${index}`,
			name: "read",
			args: { path: join(modelDocsRoots[0], topic) },
		}));
	} else calls = await video.next(data.messages);
	if (calls) {
		send({
			tool_calls: calls.map((call, index) => ({
				index,
				id: call.id ?? `${called.length}-${index}`,
				type: "function",
				function: { name: call.name, arguments: JSON.stringify(call.args) },
			})),
		});
		send({}, "tool_calls");
	} else {
		send({ content: "ARTIFACT_TOOLS_DONE" });
		send({}, "stop");
	}
	response.end("data: [DONE]\n\n");
});
await new Promise((resolve) => model.listen(0, "127.0.0.1", resolve));
await writeFile(
	`${root}/agent/models.json`,
	JSON.stringify({
		providers: {
			artifact: {
				api: "openai-completions",
				baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
				apiKey: "isolated-artifact",
				models: [
					{
						id: "m",
						name: "Artifact",
						contextWindow: 128000,
						maxTokens: 1024,
						reasoning: false,
						input: ["text", "image"],
						cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
					},
				],
			},
		},
	}),
);
const cli = async (command) =>
	JSON.parse((await exec(process.execPath, [entry, command, "--root", root], { timeout: 90000 })).stdout);
let client;
try {
	const info = await cli("start");
	assert.equal(info.runtimeVersion, manifest.version);
	assert.equal(info.sdkVersion, manifest.dependencies["@earendil-works/pi-coding-agent"]);
	assert.equal(info.canonicalAgentDir, `${root}/agent`);
	client = await RuntimeClient.connect(
		`${root}/run/${createHash("sha256").update(`${process.getuid()}:${root}`).digest("hex").slice(0, 12)}.sock`,
	);
	await client.attach("artifact-tools");
	await Promise.all([client.invoke("getLoadedSessions"), client.invoke("getPendingInteractions")]);
	const session = await client.invoke("createSession", {
		options: { cwd, provider: "artifact", modelId: "m", thinkingLevel: "off" },
	});
	assert.equal(dirname(dirname(session.sessionFile)), `${root}/agent/sessions`);
	await client.invoke("setPermissionMode", { sessionId: session.sessionId, mode: "fullAccess" });
	await client.invoke("prompt", { sessionId: session.sessionId, text: "ARTIFACT_TOOLS" });
	let messages = [];
	const deadline = Date.now() + 120000;
	while (Date.now() < deadline) {
		messages = await client.invoke("getSessionMessages", { sessionId: session.sessionId });
		if (JSON.stringify(messages).includes("ARTIFACT_TOOLS_DONE")) break;
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
	assert.match(JSON.stringify(messages), /ARTIFACT_TOOLS_DONE/);
	assert.ok((await client.invoke("closeSession", { sessionId: session.sessionId })).closed);
	const reopened = await client.invoke("openSession", { filePath: session.sessionFile });
	assert.equal(reopened.sessionId, session.sessionId);
	await video.verify(client.invoke.bind(client), session.sessionId, "ARTIFACT_TOOLS_DONE");
	const media = { sessionId: session.sessionId, target: "demo%20clip.mp4" };
	const { version, size, mime, data } = await client.invoke("readSessionMedia", media);
	assert.equal(mime, "video/mp4");
	assert.equal(data, undefined);
	const trailer = await client.invoke("readSessionMedia", { ...media, version, offset: size - 16 });
	assert.deepEqual(
		Buffer.from(trailer.data, "base64"),
		(await readFile(join(cwd, "demo clip.mp4"))).subarray(-16),
	);
	await assert.rejects(client.invoke("readSessionMedia", { ...media, version: "old", offset: 0 }));
	const tools = messages.flatMap((message) => message.tools ?? []);
	for (const name of ["read", "write", "edit", "bash", "grep", "find", "ls", "codemode"]) {
		const tool = tools.find((item) => item.name === name);
		assert.ok(tool, `Missing ${name}`);
		assert.ok(!tool.isError, `${name} failed: ${tool.output}`);
	}
	assert.ok((await realpath(session.sessionFile)).startsWith(`${root}/agent/sessions/`));
	assert.deepEqual(
		modelDocsRoots,
		[expectedDocsRoot],
		"Model must see exactly one release-local manual root",
	);
	for (const [index, topic] of readTopics.entries()) {
		const id = `artifact-doc-${index}`;
		const tool = tools.find((item) => item.id === id && item.name === "read");
		assert.ok(tool && !tool.isError, `Packaged read failed for ${topic}: ${tool?.output}`);
		assert.equal(modelDocResults.get(id)?.trimEnd(), docs.get(topic).trimEnd(), `${topic} sent to model`);
	}
	const codeOutput = tools.find((tool) => tool.name === "codemode").output;
	assert.match(codeOutput, /ARTIFACT_CODEMODE/);
	assert.match(codeOutput, /ok:.*ARTIFACT_MCP/);
	assert.equal(await readFile(`${cwd}/proof.txt`, "utf8"), "ARTIFACT_EDITED\n");
	const jsonl = await client.invoke("exportSession", { sessionId: session.sessionId, format: "jsonl" });
	for (const line of jsonl.trim().split("\n")) JSON.parse(line);
	const html = await client.invoke("exportSession", { sessionId: session.sessionId, format: "html" });
	assert.match(html, /<script id="session-data"/);
	client.close();
	client = undefined;
	assert.equal((await cli("stop")).stopped, true);
	console.log(
		JSON.stringify({
			passed: true,
			arch: process.arch,
			fullFileTools: true,
			videoSkillsVerified: true,
			agentDocsInArchive: docs.size,
			agentDocsReadBySession: readTopics,
			codemodeWorkerWasm: true,
			mcpStdio: true,
			htmlAndJsonlExport: true,
		}),
	);
} finally {
	client?.close();
	await cli("stop").catch(() => {});
	await new Promise((resolve) => model.close(resolve));
}
