import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { Window } from "happy-dom";
import { expect, it } from "vitest";
import { callReply, textReply, workflow } from "../../backend/test/helpers/subagent-workflow";

function usage(weight: number): Usage {
	return {
		input: weight,
		output: 2 * weight,
		cacheRead: 3 * weight,
		cacheWrite: 4 * weight,
		totalTokens: 10 * weight,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: weight / 128 },
	};
}

it("HTML 页眉统计完整会话，JSONL 保留活动分支与原始父子关系", async () => {
	const f = await workflow(() => textReply("unused"));
	// 在 DOM 中运行 HTML 自带的查看器，只加载本测试生成的 HTML 和 SDK 内联脚本。
	const window = new Window({
		url: "https://example.invalid/",
		settings: {
			enableJavaScriptEvaluation: true,
			disableJavaScriptFileLoading: true,
			suppressInsecureJavaScriptEnvironmentWarning: true,
		},
	});
	try {
		const history = SessionManager.create(f.cwd);
		history.appendModelChange("async-fixture", "fixture");
		const user = history.appendMessage({ role: "user", content: "before compaction", timestamp: 1 });
		history.appendMessage({ ...callReply("fixture-tool", {}), usage: usage(1), timestamp: 2 });
		history.appendMessage({
			role: "toolResult",
			toolCallId: "fixture-tool",
			toolName: "fixture-tool",
			content: [{ type: "text", text: "fixture result" }],
			isError: false,
			usage: usage(2),
			timestamp: 3,
		});
		history.appendUsage("cache_warm", "async-fixture", "fixture", usage(4));
		const kept = history.appendMessage({ role: "user", content: "kept turn", timestamp: 4 });
		const compaction = history.appendCompaction("fixture compaction", kept, 1024, undefined, false, usage(8));
		const abandoned = history.appendMessage({
			...textReply("abandoned branch"),
			usage: usage(32),
			timestamp: 5,
		});
		const branchSummary = history.branchWithSummary(
			compaction,
			"fixture branch summary",
			undefined,
			false,
			usage(16),
		);
		const leaf = history.appendMessage({ role: "user", content: "active branch", timestamp: 6 });
		const file = history.getSessionFile();
		if (!file) throw new Error("Missing persisted session file");
		const { sessionId } = await f.backend.openSession(file);
		const source = await readFile(file, "utf8");
		const persisted = SessionManager.open(file);
		const stats = await f.backend.getStats(sessionId);
		expect(stats).toEqual({
			inputTokens: 63,
			outputTokens: 126,
			cacheReadTokens: 189,
			cacheWriteTokens: 252,
			cost: 63 / 128,
		});

		window.document.write(await f.backend.exportSession(sessionId, "html"));
		await window.happyDOM.whenAsyncComplete();
		const header = Object.fromEntries(
			Array.from(window.document.querySelectorAll("#header-container .info-item"), (item) => [
				item.querySelector(".info-label")?.textContent,
				item.querySelector(".info-value")?.textContent,
			]),
		);
		expect(header).toMatchObject({
			"Tokens:": `↑${stats.inputTokens} ↓${stats.outputTokens} R189 W252`,
			"Cost:": `$${stats.cost.toFixed(3)}`,
			"Messages:": "3 user, 2 assistant, 1 tool results, 1 compactions, 1 branch summaries",
			"Tool Calls:": "1",
		});

		const exported = (await f.backend.exportSession(sessionId, "jsonl"))
			.trimEnd()
			.split("\n")
			.map((line) => JSON.parse(line));
		expect(persisted.getEntries().map((entry) => entry.id)).toContain(abandoned);
		expect(exported.map((entry) => entry.id)).not.toContain(abandoned);
		expect(exported.map((entry) => entry.id)).toContain(user);
		expect(exported).toContainEqual(expect.objectContaining({ id: leaf, parentId: branchSummary }));
		expect(exported).toEqual([persisted.getHeader(), ...persisted.getBranch()]);
		expect(await readFile(file, "utf8")).toBe(source);
	} finally {
		await window.happyDOM.close();
		await f.close();
	}
}, 30_000);

it("makes standalone manual compaction usage readable at the SDK's successful completion event", async () => {
	const f = await workflow(() => ({ ...textReply("fixture summary"), usage: usage(4) }));
	try {
		await writeFile(
			join(f.agentDir, "settings.json"),
			JSON.stringify({ cacheWarming: "off", compaction: { enabled: false, keepRecentTokens: 64 } }),
		);
		const history = SessionManager.create(f.cwd);
		history.appendModelChange("async-fixture", "fixture");
		for (let i = 0; i < 4; i++) {
			history.appendMessage({
				role: "user",
				content: `Earlier request ${i}: ${"long text ".repeat(40)}`,
				timestamp: i * 2,
			});
			history.appendMessage({ ...textReply("earlier response"), usage: usage(1), timestamp: i * 2 + 1 });
		}
		const file = history.getSessionFile();
		if (!file) throw new Error("Missing persisted session file");
		const { sessionId } = await f.backend.openSession(file);
		const events: string[] = [];
		const readAtCompletion: ReturnType<typeof f.backend.getStats>[] = [];
		const off = f.backend.onEvent((id, event) => {
			if (id !== sessionId) return;
			if (event.type === "agent_settled") events.push(event.type);
			if (event.type === "compaction_end" && event.reason === "manual" && event.result && !event.aborted) {
				events.push(event.type);
				readAtCompletion.push(f.backend.getStats(sessionId));
			}
		});
		try {
			await f.backend.compact(sessionId);
			const totals = await Promise.all(readAtCompletion);
			expect(events).toEqual(["compaction_end"]);
			expect(totals).toEqual([
				{ inputTokens: 8, outputTokens: 16, cacheReadTokens: 24, cacheWriteTokens: 32, cost: 8 / 128 },
			]);
		} finally {
			off();
		}
	} finally {
		await f.close();
	}
}, 30_000);
