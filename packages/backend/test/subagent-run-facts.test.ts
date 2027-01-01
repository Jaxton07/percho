import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { readUiResult, type SubagentRunData } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { observeSubagent, terminalReport } from "../src/tools/subagent/observation";
import { summarizeSubagentRun } from "../src/tools/subagent/summary";

function branch(messages: unknown[]) {
	return {
		getBranch: () =>
			messages.map((message, i) => ({
				type: "message",
				id: String(i),
				parentId: i ? String(i - 1) : null,
				timestamp: new Date().toISOString(),
				message,
			})) as SessionEntry[],
	};
}

describe("子代理运行事实", () => {
	it("edit/write 去重累加；bash 改动不计，失败命令单独计数", () => {
		const summary = summarizeSubagentRun(
			branch([
				{ role: "user", content: "task" },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "w", name: "write", arguments: { path: "a", content: "one\ntwo" } },
						{
							type: "toolCall",
							id: "e",
							name: "edit",
							arguments: { path: "a", oldText: "one", newText: "three" },
						},
						{ type: "toolCall", id: "b", name: "bash", arguments: { command: "echo hidden > other" } },
						{ type: "toolCall", id: "f", name: "bash", arguments: { command: "npm test" } },
					],
				},
				{ role: "toolResult", toolCallId: "w", toolName: "write", content: [], isError: false },
				{
					role: "toolResult",
					toolCallId: "e",
					toolName: "edit",
					content: [],
					isError: false,
					details: { patch: "@@ -1 +1 @@\n-one\n+three" },
				},
				{ role: "toolResult", toolCallId: "b", toolName: "bash", content: [], isError: false },
				{ role: "toolResult", toolCallId: "f", toolName: "bash", content: [], isError: true },
			]),
			30,
		);
		expect(summary).toMatchObject({
			changedFiles: [{ path: "a", added: 3, removed: 1 }],
			commands: [
				{ command: "echo hidden > other", isError: false, outcome: "succeeded" },
				{ command: "npm test", isError: true, outcome: "failed" },
			],
			failedCommands: 1,
			durationMs: 30,
		});
	});
	it("取消时区分已完成、被打断和未获回执的命令，重开后不声称成功", () => {
		const summary = summarizeSubagentRun(
			branch([
				{ role: "user", content: "task" },
				{
					role: "assistant",
					content: [
						{ type: "toolCall", id: "a", name: "bash", arguments: { command: "true" } },
						{ type: "toolCall", id: "b", name: "bash", arguments: { command: "sleep 25" } },
						{ type: "toolCall", id: "c", name: "bash", arguments: { command: "echo maybe" } },
						{
							type: "toolCall",
							id: "d",
							name: "write",
							arguments: { path: "unconfirmed", content: "not verified" },
						},
					],
				},
				{ role: "toolResult", toolCallId: "a", toolName: "bash", isError: false, content: [] },
			]),
			2000,
			new Set(["b"]),
		);
		const saved = readUiResult({
			version: 1,
			sourceEntryId: "source",
			rootToolCallId: "root",
			toolCallId: "tool",
			order: 0,
			timestamp: 1,
			payload: { kind: "subagent", runs: [{ agent: "worker", status: "aborted", summary }] },
		});
		if (saved?.payload.kind !== "subagent") throw Error("missing persisted summary");
		const run = saved.payload.runs[0];
		expect(run.summary?.changedFiles).toEqual([]);
		expect(terminalReport(run).evidence).toMatchObject({
			commands: 3,
			succeededCommands: 1,
			failedCommands: 0,
			interruptedCommands: 1,
			unknownCommands: 1,
		});
		const commands = observeSubagent(run, () => "unknown").summary?.commands;
		expect(commands?.map((c) => c.outcome)).toEqual(["succeeded", "interrupted", "unknown"]);
		expect(commands?.[1]).not.toHaveProperty("isError");
	});
	it("旧记录没有失败标记不能证明成功", () => {
		const old: SubagentRunData = {
			agent: "worker",
			status: "aborted",
			summary: {
				durationMs: 1,
				changedFiles: [],
				commands: [{ command: "sleep 25", isError: false }],
				failedCommands: 0,
			},
		};
		expect(terminalReport(old).evidence).toMatchObject({ unknownCommands: 1, succeededCommands: 0 });
		expect(observeSubagent(old, () => "unknown").summary?.commands).toEqual([
			{ command: "sleep 25", outcome: "unknown" },
		]);
	});
	it("空分支与解析异常返回空事实", () => {
		for (const manager of [
			branch([]),
			{
				getBranch: () => {
					throw new Error("broken");
				},
			},
		])
			expect(summarizeSubagentRun(manager, 12)).toEqual({
				changedFiles: [],
				commands: [],
				failedCommands: 0,
				durationMs: 12,
			});
	});
});
