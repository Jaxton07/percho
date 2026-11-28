import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { ToolResultMessage } from "@earendil-works/pi-ai";
import { expect, test } from "vitest";
import { callReply, lastUser, textReply, workflow } from "./helpers/subagent-workflow";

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
