import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdir, readFile, realpath } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, sep } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { videoProbe } from "./packaged-video.mjs";

// Use the packaged application's own session, not a standalone SDK with a fixture-supplied prompt.
export async function checkPackagedHandbook(ui, paths, resources) {
	const invoke = (method, input) =>
		ui.evaluate(
			`window.pi.forEnvironment({kind:'local'})[${JSON.stringify(method)}](${JSON.stringify(input)})`,
		);
	const expected = join(resources, "agent-docs");
	const overview = await readFile(join(expected, "overview.md"), "utf8");
	const video = await videoProbe(resources, paths.project);
	let reviewing = false;
	let failure,
		requests = 0;
	const model = createServer(async (request, response) => {
		try {
			let raw = "";
			for await (const chunk of request) raw += chunk;
			const { messages, tools } = JSON.parse(raw);
			const prompt = messages
				.filter((m) => m.role === "system" || m.role === "developer")
				.map((m) => m.content)
				.join("\n");
			const roots = [...prompt.matchAll(/^Percho docs: (.+)$/gm)].map((m) => m[1]);
			assert.deepEqual(roots, [expected]);
			assert.ok(tools.some((t) => t.function.name === "read"));
			assert.ok(!prompt.includes("# Percho 使用与工具参考"));
			assert.ok(++requests <= 12);
			const result = messages.find((m) => m.role === "tool" && m.tool_call_id === "handbook");
			if (!reviewing && requests === 2) assert.equal(result?.content.trimEnd(), overview.trimEnd());
			const calls = reviewing
				? await video.next(messages)
				: result
					? undefined
					: [{ id: "handbook", name: "read", args: { path: join(roots[0], "overview.md") } }];
			const delta = calls
				? {
						tool_calls: calls.map(({ id, name, args }, index) => ({
							id,
							index,
							type: "function",
							function: { name, arguments: JSON.stringify(args) },
						})),
					}
				: { content: reviewing ? "VIDEO_OK" : "HANDBOOK_OK" };
			response.writeHead(200, { "Content-Type": "text/event-stream" });
			const send = (change, finish_reason = null) =>
				response.write(
					`data: ${JSON.stringify({
						id: "handbook",
						object: "chat.completion.chunk",
						created: 1,
						model: "fixture",
						choices: [{ index: 0, delta: change, finish_reason }],
					})}\n\n`,
				);
			send({ role: "assistant" });
			send(delta);
			send({}, calls ? "tool_calls" : "stop");
			response.end("data: [DONE]\n\n");
		} catch (error) {
			failure = error;
			response.writeHead(400).end();
		}
	});
	model.listen(0, "127.0.0.1");
	await once(model, "listening");
	try {
		await invoke("setCacheWarming", { mode: "off" });
		await invoke("setCodemodeOnly", { only: false });
		await invoke("setCodemodeEnabled", { enabled: false });
		await invoke("setChannelWatchEnabled", { enabled: false });
		await invoke("addCustomProvider", {
			input: {
				id: "handbook",
				api: "openai-completions",
				apiKey: "offline-fixture",
				baseUrl: `http://127.0.0.1:${model.address().port}/v1`,
				models: [{ id: "fixture", imageInput: true, contextWindow: 128000, maxTokens: 1024 }],
			},
		});
		// Force a real trust decision even on hosts without ancestor skills. Never load checkout resources.
		assert.equal(await realpath(paths.project), paths.project);
		await mkdir(join(paths.project, ".agents", "skills"), { recursive: true });
		const trust = invoke("ensureProjectTrust", { cwd: paths.project });
		const limit = Date.now() + 8000;
		for (;;) {
			const { trust: pending } = await invoke("getPendingInteractions");
			const request = pending.find((item) => item.cwd === paths.project);
			if (request) {
				const answer = request.options.findIndex((option) => option.key === "deny");
				assert.notEqual(answer, -1);
				await invoke("respondTrust", { requestId: request.id, answer });
				break;
			}
			assert.ok(Date.now() < limit, "Missing isolated project trust prompt");
			await pause(50);
		}
		assert.equal(await trust, false);
		const { sessionId, sessionFile } = await invoke("createSession", {
			options: { cwd: paths.project, provider: "handbook", modelId: "fixture", thinkingLevel: "off" },
		});
		const sessions = join(paths.agent, "sessions");
		assert.equal(await realpath(sessions), sessions);
		assert.equal(dirname(dirname(sessionFile)), sessions);
		await invoke("prompt", { sessionId, text: "Percho help" });
		const deadline = Date.now() + 15000;
		while (!JSON.stringify(await invoke("getSessionBaseline", { sessionId })).includes("HANDBOOK_OK")) {
			if (failure) throw failure;
			assert.ok(Date.now() < deadline, `Handbook request timed out after ${requests} requests`);
			await pause(80);
		}
		assert.equal(requests, 2);
		assert.ok((await realpath(sessionFile)).startsWith(sessions + sep));
		await invoke("closeSession", { sessionId });
		const reopened = await invoke("openSession", { filePath: sessionFile });
		assert.equal(reopened.sessionId, sessionId);
		reviewing = true;
		await invoke("setPermissionMode", { sessionId, mode: "fullAccess" });
		await invoke("prompt", { sessionId, text: "Render and inspect the sample" });
		const videoDeadline = Date.now() + 60000;
		while (!JSON.stringify(await invoke("getSessionBaseline", { sessionId })).includes("VIDEO_OK")) {
			if (failure) throw failure;
			assert.ok(Date.now() < videoDeadline, `Video request timed out after ${requests} requests`);
			await pause(100);
		}
		await video.verify(invoke, sessionId, "VIDEO_OK");
		await invoke("closeSession", { sessionId });
	} finally {
		model.closeAllConnections();
		await new Promise((resolve) => model.close(resolve));
	}
}
