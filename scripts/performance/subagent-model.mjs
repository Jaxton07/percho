import assert from "node:assert/strict";
import http from "node:http";

/** Only the external model HTTP boundary is synthetic; read tools and delegations are real. */
export async function subagentModel({ writeContent, streamParent = false } = {}) {
	const errors = [];
	const controller = new AbortController();
	let configuration;
	const server = http.createServer(async (req, res) => {
		try {
			let body = "";
			for await (const chunk of req) body += chunk;
			const input = JSON.parse(body);
			const child = input.messages.some(
				(m) => m.role === "user" && /PERF_CHILD \d+/.test(JSON.stringify(m.content)),
			);
			const toolResults = input.messages.filter((m) => m.role === "tool").length;
			const marker = input.messages.findLastIndex(
				(m) => m.role === "user" && JSON.stringify(m.content).includes("PERF_START"),
			);
			let text, tools;
			if (child) {
				await new Promise((resolve) => {
					const timer = setTimeout(finish, 15000 / configuration.rate);
					function finish() {
						clearTimeout(timer);
						controller.signal.removeEventListener("abort", finish);
						resolve();
					}
					controller.signal.addEventListener("abort", finish, { once: true });
				});
				const working = toolResults < configuration.cycles || !configuration.released;
				text = working ? `Visible activity ${toolResults}` : "PERF_REPORT";
				if (working) {
					const worker = JSON.stringify(input.messages.find((m) => m.role === "user").content).match(
						/PERF_CHILD (\d+)/,
					)?.[1];
					tools = writeContent
						? [
								{
									name: "write",
									arguments: { path: `trace-write-${worker}-${toolResults}.txt`, content: writeContent },
								},
							]
						: [{ name: "read", arguments: { path: "probe.txt" } }];
				}
			} else if (marker >= 0 && !input.messages.slice(marker + 1).some((m) => m.role === "tool")) {
				tools = [
					{
						name: "subagent",
						arguments: {
							tasks: Array.from({ length: 5 }, (_, i) => ({
								title: `Live delegate ${i + 1}`,
								task: `PERF_CHILD ${i + 1}: read probe.txt`,
							})),
						},
					},
				];
			} else text = "PERF_PARENT_DONE";
			res.writeHead(200, { "Content-Type": "text/event-stream" });
			const send = (delta, finish_reason = null) =>
				res.write(
					`data: ${JSON.stringify({ id: "private-subagent-fixture", object: "chat.completion.chunk", created: 1, model: "fixture", choices: [{ index: 0, delta, finish_reason }] })}\n\n`,
				);
			send({ role: "assistant" });
			if (streamParent && !child && text === "PERF_PARENT_DONE") {
				while (!configuration.released && !controller.signal.aborted) {
					send({ content: "PERF_PARENT_STREAM " });
					await new Promise((resolve) => setTimeout(resolve, 80));
				}
			} else if (text) send({ content: text });
			if (tools && child && writeContent) {
				const tool = tools[0];
				send({
					tool_calls: [
						{
							index: 0,
							id: `perf-write-${toolResults}`,
							type: "function",
							function: { name: tool.name, arguments: "" },
						},
					],
				});
				const args = JSON.stringify(tool.arguments);
				for (let offset = 0; offset < args.length && !controller.signal.aborted; offset += 512) {
					send({ tool_calls: [{ index: 0, function: { arguments: args.slice(offset, offset + 512) } }] });
					await new Promise((resolve) => setTimeout(resolve, configuration.chunkDelayMs));
				}
			} else if (tools)
				send({
					tool_calls: tools.map((tool, index) => ({
						index,
						id: `perf-${child ? "read" : "delegate"}-${toolResults}`,
						type: "function",
						function: { name: tool.name, arguments: JSON.stringify(tool.arguments) },
					})),
				});
			send({}, tools ? "tool_calls" : "stop");
			res.end("data: [DONE]\n\n");
		} catch (error) {
			errors.push(error.message);
			res.writeHead(500);
			res.end("Private fixture rejected request");
		}
	});
	await new Promise((resolve, reject) => {
		server.once("error", reject);
		server.listen(0, "127.0.0.1", resolve);
	});
	return {
		url: `http://127.0.0.1:${server.address().port}/v1`,
		configure(rate) {
			configuration = {
				rate,
				cycles: writeContent ? 0 : Math.ceil((12000 * rate) / 15000),
				released: false,
				chunkDelayMs: 40,
			};
		},
		setChunkDelay(ms) {
			configuration.chunkDelayMs = ms;
		},
		setRate(rate) {
			configuration.rate = rate;
		},
		release() {
			configuration.released = true;
		},
		check() {
			assert.deepEqual(errors, [], "Private model fixture errors");
		},
		async close() {
			controller.abort();
			server.closeAllConnections();
			await new Promise((resolve) => server.close(resolve));
		},
	};
}
