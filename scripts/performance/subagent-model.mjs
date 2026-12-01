import assert from "node:assert/strict";
import http from "node:http";

/** Only the external model HTTP boundary is synthetic; read tools and delegations are real. */
export async function subagentModel() {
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
				if (working) tools = [{ name: "read", arguments: { path: "probe.txt" } }];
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
			if (text) send({ content: text });
			if (tools)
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
			configuration = { rate, cycles: Math.ceil((12000 * rate) / 15000), released: false };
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
