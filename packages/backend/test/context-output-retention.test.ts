import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { callReply, lastUser, lastUserIndex, textReply, workflow } from "./helpers/subagent-workflow";

test.each([
	{ name: "below 80%", usage: 102000, summary: false },
	{ name: "at 80%", usage: 102400, summary: true },
	{ name: "earlier native reserve", usage: 17000, window: 32000, summary: true },
	{ name: "explicit guard threshold", usage: 80000, guard: { thresholdPct: 60 }, summary: true },
	{ name: "disabled guard keeps native reserve", usage: 102400, guard: { enabled: false }, summary: false },
	{ name: "disabled SDK compaction", usage: 120000, enabled: false, summary: false },
])("production compaction preserves $name after stopping evaporation", async (scenario) => {
	let summaries = 0;
	const app = await workflow((context) => {
		if (
			context.messages.some(
				(message) =>
					message.role === "system" &&
					JSON.stringify(message.content).includes("context summarization assistant"),
			)
		) {
			summaries++;
			return textReply("Actual SDK summary of the earlier saved turn.");
		}
		const response = textReply("Finished the accepted turn");
		response.usage.input = lastUser(context).includes("SEED_BUDGET") ? scenario.usage : 10;
		response.usage.totalTokens = response.usage.input + 1;
		return response;
	});
	try {
		const path = join(app.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(path, "utf8"));
		settings.compaction = { enabled: scenario.enabled ?? true, reserveTokens: 16384, keepRecentTokens: 100 };
		if (scenario.guard) settings.compactionGuard = scenario.guard;
		await writeFile(path, JSON.stringify(settings));
		if (scenario.window)
			await app.backend.settings.addCustomProvider({
				id: "async-fixture",
				api: "openai-completions",
				baseUrl: "https://example.invalid",
				apiKey: "private-fixture",
				models: [{ id: "fixture", contextWindow: scenario.window, maxTokens: 1024 }],
			});
		const session = await app.create();
		await app.run(session.sessionId, `Earlier completed turn ${"Earlier facts. ".repeat(100)}`);
		await app.run(session.sessionId, `SEED_BUDGET ${"Saved earlier user facts. ".repeat(100)}`);
		expect(summaries).toBe(0);
		await app.run(session.sessionId, "Continue with one new request");
		expect(summaries > 0).toBe(scenario.summary);
		expect(await readFile(path, "utf8")).toBe(JSON.stringify(settings));
	} finally {
		await app.close();
	}
});

test("old evaporation settings cannot replace saved long output before native compaction", async () => {
	const source = Array.from({ length: 180 }, (_, n) => `line ${n}: 原始🙂 ${"facts ".repeat(16)}`).join("\n");
	const app = await workflow((context) => {
		const answer =
			lastUser(context).includes("Read long source") &&
			!context.messages.some((message) => message.role === "toolResult")
				? callReply("read", { path: "source.txt" }, "saved-long-read")
				: textReply("Continue from the saved facts without rerunning the tool");
		answer.usage.input = 3000;
		answer.usage.totalTokens = 3001;
		return answer;
	});
	try {
		const settingsPath = join(app.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(settingsPath, "utf8"));
		settings.contextEvaporation = { enabled: true, budgetTokens: 4000, protectionTokens: 1 };
		await writeFile(settingsPath, JSON.stringify(settings));
		await writeFile(join(app.cwd, "source.txt"), source);
		const session = await app.create();
		await app.run(session.sessionId, "Read long source");
		const saved = (await readFile(session.sessionFile as string, "utf8"))
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		const result = saved.find(
			(entry) =>
				entry.type === "message" &&
				entry.message.role === "toolResult" &&
				entry.message.toolCallId === "saved-long-read",
		);
		expect(result.message.content).toEqual([{ type: "text", text: source }]);
		await app.run(session.sessionId, "Use the earlier facts in a new turn");
		const wire = app.requests
			.at(-1)
			?.messages.find(
				(message) => message.role === "toolResult" && message.toolCallId === "saved-long-read",
			) as ToolResultMessage;
		expect(wire.content).toEqual(result.message.content);
		expect(app.requests).toHaveLength(3);
		const after = await readFile(session.sessionFile as string, "utf8");
		expect(after.startsWith(saved.map((entry) => JSON.stringify(entry)).join("\n"))).toBe(true);
		expect(after).not.toContain('"type":"compaction"');
		expect(await readFile(settingsPath, "utf8")).toBe(JSON.stringify(settings));
	} finally {
		await app.close();
	}
});

test("one production session keeps full saved output before the 80% line and rereads it after automatic compaction", async () => {
	const original = Array.from(
		{ length: 200 },
		(_, n) => `Integrated ${n}: 甲🙂 ${"original evidence ".repeat(6)}`,
	).join("\n");
	let summaries = 0,
		beforeCompaction: ToolResultMessage | undefined;
	const chunks: string[] = [];
	const reasons: string[] = [];
	const app = await workflow((context) => {
		if (
			context.messages.some(
				(message) =>
					message.role === "system" &&
					JSON.stringify(message.content).includes("context summarization assistant"),
			)
		) {
			summaries++;
			return textReply("Earlier original output is saved; use its real reference rather than rerunning.");
		}
		const user = lastUser(context);
		const results = context.messages
			.slice(lastUserIndex(context) + 1)
			.filter((message) => message.role === "toolResult");
		if (user.includes("MAKE_LONG") && !results.length)
			return callReply("read", { path: "integrated.txt" }, "integrated-long");
		if (user.includes("RECOVER_LONG")) {
			const latest = results.at(-1);
			if (!latest)
				return callReply(
					"tool_result_read",
					{ toolCallId: "integrated-long", length: 16000 },
					"recover-first",
				);
			const data = latest.details as { text: string; range: { end: number; hasMore: boolean } };
			chunks.push(data.text);
			if (data.range.hasMore)
				return callReply(
					"tool_result_read",
					{ toolCallId: "integrated-long", offset: data.range.end, length: 16000 },
					"recover-rest",
				);
			return textReply("Recovered the saved facts without executing read again");
		}
		if (user.includes("KEEP_LONG"))
			beforeCompaction = context.messages.find(
				(message) => message.role === "toolResult" && message.toolCallId === "integrated-long",
			) as ToolResultMessage;
		const response = textReply("Completed the current step");
		response.usage.input = user.includes("KEEP_LONG") ? 102400 : 90000;
		response.usage.totalTokens = response.usage.input + 1;
		return response;
	});
	const off = app.backend.onEvent((_id, event) => {
		if (event.type === "compaction_start") reasons.push(event.reason);
	});
	try {
		const path = join(app.agentDir, "settings.json");
		const settings = JSON.parse(await readFile(path, "utf8"));
		settings.compaction = { enabled: true, keepRecentTokens: 100, reserveTokens: 16384 };
		settings.contextEvaporation = { enabled: true, budgetTokens: 4000, protectionTokens: 1 };
		await writeFile(path, JSON.stringify(settings));
		await writeFile(join(app.cwd, "integrated.txt"), original);
		const session = await app.create();
		await app.run(session.sessionId, "MAKE_LONG save the actual output");
		await app.run(session.sessionId, "KEEP_LONG use the original facts before normal compression");
		expect(summaries).toBe(0);
		expect(beforeCompaction?.content).toEqual([{ type: "text", text: original }]);
		const prefix = await readFile(session.sessionFile as string, "utf8");
		await app.run(session.sessionId, "RECOVER_LONG from the saved result after the normal threshold");
		expect(reasons).toEqual(["threshold"]);
		expect(summaries).toBeGreaterThan(0);
		expect(chunks.join("")).toBe(original);
		const saved = await readFile(session.sessionFile as string, "utf8");
		expect(saved.startsWith(prefix)).toBe(true);
		expect(saved).toContain('"type":"compaction"');
		const entries = saved
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(
			entries
				.filter((entry) => entry.type === "message" && entry.message.role === "assistant")
				.flatMap((entry) => entry.message.content)
				.filter((block) => block.type === "toolCall" && block.name === "read"),
		).toHaveLength(1);
		expect(app.requests.length - summaries).toBe(6);
		expect(await readFile(path, "utf8")).toBe(JSON.stringify(settings));
	} finally {
		off();
		await app.close();
	}
});
