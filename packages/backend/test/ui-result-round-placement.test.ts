import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { buildChatRows, messagesToUIMessages, UI_RESULT_CUSTOM_TYPE } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { toBranchSessionMessages } from "../src/session/messages";

const root = { type: "toolCall" as const, id: "root", name: "codemode", arguments: {} };
const text = { type: "text" as const, text: "answer" };
const later = { type: "toolCall" as const, id: "later", name: "read", arguments: {} };

describe("同轮结果位置", () => {
	it.each([true, false])("嵌套图片位于所属正文侧，pre=%s", (pre) => {
		const manager = SessionManager.inMemory();
		const source = manager.appendMessage({
			role: "assistant",
			timestamp: 1,
			content: pre ? [root, text, later] : [text, root, later],
		} as AssistantMessage);
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: "root/0",
			order: 0,
			timestamp: 2,
			payload: { kind: "image", images: [{ data: "AQID", mimeType: "image/png" }], paths: ["a"] },
		});
		const messages = messagesToUIMessages(toBranchSessionMessages(manager.getBranch()));
		const rows = buildChatRows(
			{ messages, streaming: null, agentActive: false, phase: "idle", compacting: false },
			"session",
		);
		const kinds = rows.map((row) => (row.kind === "message" ? row.message.kind : row.kind));
		expect(kinds).toEqual(
			pre ? ["metaGroup", "image", "assistant", "metaGroup"] : ["assistant", "metaGroup", "image"],
		);
	});

	it("整体失败的直接子代理仍展示合法子任务终态", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({
			role: "assistant",
			timestamp: 1,
			content: [{ type: "toolCall", id: "direct", name: "subagent", arguments: {} }],
		} as AssistantMessage);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "direct",
			toolName: "subagent",
			content: [],
			isError: true,
			timestamp: 2,
			details: { results: [{ agent: "worker", status: "aborted" }] },
		});
		const messages = messagesToUIMessages(toBranchSessionMessages(manager.getBranch()));
		const rows = buildChatRows(
			{ messages, streaming: null, agentActive: false, phase: "idle", compacting: false },
			"session",
		);
		const groups = rows.flatMap((row) =>
			row.kind === "message" && row.message.kind === "subagent" ? [row.message.runs] : [],
		);
		expect(groups.map((runs) => runs.map((run) => [run.agent, run.status]))).toEqual([
			[["worker", "aborted"]],
		]);
	});

	it.each([true, false])("直接和嵌套子代理同组且按根调用排序，rootFirst=%s", (rootFirst) => {
		const manager = SessionManager.inMemory();
		const direct = {
			type: "toolCall" as const,
			id: "direct",
			name: "subagent",
			arguments: { agent: "direct", task: "work" },
		};
		const source = manager.appendMessage({
			role: "assistant",
			timestamp: 1,
			content: rootFirst ? [root, direct] : [direct, root],
		} as AssistantMessage);
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: "root/0",
			order: 0,
			timestamp: 3,
			payload: { kind: "subagent", runs: [{ agent: "nested", status: "done" }] },
		});
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "direct",
			toolName: "subagent",
			content: [],
			isError: true,
			timestamp: 2,
			details: { results: [{ agent: "direct", status: "failed" }] },
		});
		const messages = messagesToUIMessages(toBranchSessionMessages(manager.getBranch()));
		const rows = buildChatRows(
			{ messages, streaming: null, agentActive: false, phase: "idle", compacting: false },
			"session",
		);
		const groups = rows.flatMap((row) =>
			row.kind === "message" && row.message.kind === "subagent" ? [row.message.runs] : [],
		);
		expect(groups.map((runs) => runs.map((run) => [run.agent, run.status]))).toEqual([
			rootFirst
				? [
						["nested", "done"],
						["direct", "error"],
					]
				: [
						["direct", "error"],
						["nested", "done"],
					],
		]);
	});
});
