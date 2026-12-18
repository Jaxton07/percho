import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { UI_RESULT_CUSTOM_TYPE } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { toBranchSessionMessages } from "../src/session/messages";

const image = { data: "AQID", mimeType: "image/png" };

function round(manager: SessionManager, rootFirst = false, nested = true) {
	const calls = [
		{ type: "toolCall" as const, id: "direct", name: "show_image", arguments: {} },
		{ type: "toolCall" as const, id: "root", name: "codemode", arguments: {} },
	];
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 1,
		content: rootFirst ? calls.reverse() : calls,
	} as AssistantMessage);
	const addNested = (order: number) =>
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: `root/${order}`,
			order,
			timestamp: 10 - order,
			payload: { kind: "image", images: [image], paths: ["same.png"] },
		});
	const nestedIds = nested ? [addNested(2), addNested(1)] : [];
	manager.appendMessage({
		role: "toolResult",
		toolCallId: "root",
		toolName: "codemode",
		content: [],
		isError: false,
		timestamp: 2,
	});
	const direct = manager.appendMessage({
		role: "toolResult",
		toolCallId: "direct",
		toolName: "show_image",
		content: [],
		details: { images: [image], paths: ["same.png"] },
		isError: false,
		timestamp: 3,
	});
	return { source, direct, nestedIds };
}

const images = (manager: SessionManager) =>
	toBranchSessionMessages(manager.getBranch(), "owner").filter((message) => message.role === "image");

describe("混合图片历史顺序", () => {
	it.each([false, true])("按助手调用顺序和嵌套派发顺序恢复，rootFirst=%s", (rootFirst) => {
		const manager = SessionManager.inMemory();
		const { direct, nestedIds } = round(manager, rootFirst);
		const result = images(manager);
		const nested = [nestedIds[1], nestedIds[0]];
		expect(result.map((m) => m.entryId)).toEqual(rootFirst ? [...nested, direct] : [direct, ...nested]);
		expect(result.map((m) => m.paths)).toEqual([["same.png"], ["same.png"], ["same.png"]]);
		expect(result.find((m) => m.entryId === direct)).toMatchObject({
			ownerSessionId: "owner",
			historyId: `entry:owner:${direct}:0`,
		});
	});

	it("多轮调用标识相同时仍归属各自轮次", () => {
		const manager = SessionManager.inMemory();
		const first = round(manager);
		const second = round(manager, true);
		expect(images(manager).map((m) => m.entryId)).toEqual([
			first.direct,
			first.nestedIds[1],
			first.nestedIds[0],
			second.nestedIds[1],
			second.nestedIds[0],
			second.direct,
		]);
	});

	it("没有嵌套图片时保留直接图片的原位置和元数据", () => {
		const manager = SessionManager.inMemory();
		const { direct } = round(manager, false, false);
		const history = toBranchSessionMessages(manager.getBranch(), "owner");
		expect(history.at(-1)).toMatchObject({
			role: "image",
			entryId: direct,
			ownerSessionId: "owner",
			paths: ["same.png"],
		});
	});
});
