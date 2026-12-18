import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import {
	readUiResult,
	todosFromBranch,
	UI_RESULT_CUSTOM_TYPE,
	type UiResult,
	type UiResultPayload,
} from "@percho/shared";
import { describe, expect, it } from "vitest";
import { toBranchSessionMessages } from "../src/session/messages";

function fixture() {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 2,
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
	} as AssistantMessage);
	const append = (payload: UiResultPayload, order = 0, call = `root/${order}`) =>
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: call,
			order,
			timestamp: 3 + order,
			payload,
		} satisfies UiResult);
	return { manager, source, append };
}

describe("界面结果的权威分支恢复", () => {
	it("乱序结束的子代理合为原轮次的一组，保留终态与摘要而非报告", () => {
		const { manager, source, append } = fixture();
		append({ kind: "subagent", runs: [{ agent: "second", task: "later", status: "failed" }] }, 1);
		append({
			kind: "subagent",
			runs: [
				{
					agent: "first",
					status: "done",
					tokens: 8,
					summary: {
						changedFiles: [{ path: "done.ts", added: 1, removed: 0 }],
						commands: [{ command: "printf ok", isError: false }],
						durationMs: 9,
						failedCommands: 0,
					},
				},
			],
		});
		const history = toBranchSessionMessages(manager.getBranch(), "owner");
		const groups = history.filter((m) => m.role === "subagent");
		expect(groups).toHaveLength(1);
		expect(groups[0].runs[0].summary).toEqual({
			changedFiles: [{ path: "done.ts", added: 1, removed: 0 }],
			commands: [{ command: "printf ok", isError: false }],
			durationMs: 9,
			failedCommands: 0,
		});
		expect(groups[0]).toMatchObject({
			runs: [
				{ agent: "first", tokens: 8, status: "done" },
				{ agent: "second", status: "failed" },
			],
		});
		expect(history.findIndex((m) => m.role === "subagent")).toBeGreaterThan(
			history.findIndex((m) => m.entryId === source),
		);
	});

	it("图表派生工具不改根调用，图片使用自己的持久记录定位", () => {
		const { manager, source, append } = fixture();
		const chart = {
			version: 1 as const,
			palette: "sky" as const,
			option: { series: [{ type: "pie" as const, name: "s", data: [{ name: "a", value: 1 }] }] },
		};
		append({ kind: "chart", chart }, 0);
		const imageId = append(
			{ kind: "image", images: [{ data: "AQID", mimeType: "image/png" }], paths: ["old.png"] },
			1,
		);
		const history = toBranchSessionMessages(manager.getBranch(), "owner");
		const assistant = history.find((m) => m.role === "assistant" && m.entryId === source);
		expect(assistant).toMatchObject({
			tools: [
				{ id: "root", name: "codemode" },
				{ id: "root/0", name: "show_chart", chart },
			],
		});
		expect(history.find((m) => m.role === "image")).toMatchObject({
			entryId: imageId,
			ownerSessionId: "owner",
			images: [{ data: "AQID" }],
			paths: ["old.png"],
		});
	});

	it("重复记录只显示一次，相同内容的两个实际调用不合并；其他分支的来源无效", () => {
		const { manager, source, append } = fixture();
		const payload: UiResultPayload = {
			kind: "image",
			images: [{ data: "AQID", mimeType: "image/png" }],
			paths: [],
		};
		append(payload);
		append(payload);
		append(payload, 1);
		expect(toBranchSessionMessages(manager.getBranch()).filter((m) => m.role === "image")).toHaveLength(2);
		manager.branch(source);
		expect(toBranchSessionMessages(manager.getBranch()).filter((m) => m.role === "image")).toHaveLength(0);
	});

	it("TODO 空快照是清空，迟到直接结果不能覆盖，加载旧页不决定当前清单", () => {
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "start", timestamp: 1 });
		const source = manager.appendMessage({
			role: "assistant",
			timestamp: 2,
			content: [
				{ type: "toolCall", id: "direct", name: "todo", arguments: {} },
				{ type: "toolCall", id: "root", name: "codemode", arguments: {} },
			],
		} as AssistantMessage);
		const old = [{ content: "old", status: "pending" as const }];
		const add = (call: string, todos: typeof old) =>
			manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
				version: 1,
				sourceEntryId: source,
				rootToolCallId: call === "direct" ? call : "root",
				toolCallId: call,
				order: 0,
				timestamp: 3,
				payload: { kind: "todo", todos },
			});
		add("direct", old);
		add("root/1", []);
		manager.appendMessage({
			role: "toolResult",
			toolCallId: "direct",
			toolName: "todo",
			content: [],
			details: { todos: old },
			isError: false,
			timestamp: 4,
		});
		expect(todosFromBranch(manager.getBranch())).toEqual([]);
		add("root/2", [{ content: "new", status: "pending" }]);
		expect(todosFromBranch(manager.getBranch())).toEqual([{ content: "new", status: "pending" }]);
	});

	it("非法快照不伪装清空；可选缺失和未知版本不破坏历史", () => {
		const { manager, source, append } = fixture();
		append({ kind: "todo", todos: [{ content: "keep", status: "pending" }] });
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 7,
			sourceEntryId: source,
			payload: { kind: "todo", todos: [] },
		});
		expect(todosFromBranch(manager.getBranch())).toEqual([{ content: "keep", status: "pending" }]);
		expect(readUiResult({ version: 1, payload: { kind: "chart", chart: {} } })).toBeNull();
	});
});
