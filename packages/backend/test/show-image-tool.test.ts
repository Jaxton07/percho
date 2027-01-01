import { describe, expect, it } from "vitest";
import { toSessionMessages } from "../src/session/messages";

describe("toSessionMessages：show_image 历史回放", () => {
	it("show_image 的 toolResult.details 产出独立图片消息，紧随 assistant 之后", () => {
		const messages = toSessionMessages([
			{ role: "user", content: [{ type: "text", text: "给我看看 logo" }], timestamp: 1 },
			{
				role: "assistant",
				content: [
					{ type: "text", text: "好的" },
					{ type: "toolCall", id: "tc1", name: "show_image", arguments: { paths: ["logo.png"] } },
				],
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "Image displayed to the user in the chat: logo.png" }],
				details: { paths: ["logo.png"], images: [{ data: "AAAA", mimeType: "image/png" }] },
				isError: false,
				timestamp: 3,
			},
			{ role: "assistant", content: [{ type: "text", text: "就是这张" }], timestamp: 4 },
		]);
		// 同 turn 正文→工具拆分：正文消息在前，无正文工具组紧随，image 消息跟在工具组后
		expect(messages.map((m) => m.role)).toEqual(["user", "assistant", "assistant", "image", "assistant"]);
		expect(messages[3]).toMatchObject({
			role: "image",
			images: [{ data: "AAAA", mimeType: "image/png" }],
			paths: ["logo.png"],
		});
		// 工具卡在无正文工具组消息上，照常回填文本输出
		const toolGroup = messages[2];
		if (toolGroup?.role !== "assistant") throw new Error("expected assistant tool group");
		expect(toolGroup.tools[0]).toMatchObject({
			name: "show_image",
			output: expect.stringContaining("logo.png"),
		});
		// 正文消息不携带工具
		const bodyText = messages[1];
		if (bodyText?.role !== "assistant") throw new Error("expected assistant body");
		expect(bodyText.text).toContain("好的");
		expect(bodyText.tools).toHaveLength(0);
	});

	it("多图 details 完整还原为一条图片消息", () => {
		const messages = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "show_image", arguments: { paths: ["a.png", "b.png"] } },
				],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "2 images displayed" }],
				details: {
					paths: ["a.png", "b.png"],
					images: [
						{ data: "AAAA", mimeType: "image/png" },
						{ data: "BBBB", mimeType: "image/png" },
					],
				},
				isError: false,
				timestamp: 2,
			},
		]);
		expect(messages).toHaveLength(2);
		expect(messages[1]).toMatchObject({
			role: "image",
			images: [
				{ data: "AAAA", mimeType: "image/png" },
				{ data: "BBBB", mimeType: "image/png" },
			],
		});
	});

	it("兼容旧单图 details { path, image } 形状", () => {
		const messages = toSessionMessages([
			{
				role: "assistant",
				content: [{ type: "toolCall", id: "tc1", name: "show_image", arguments: { path: "old.png" } }],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "Image displayed" }],
				details: { path: "old.png", image: { data: "CCCC", mimeType: "image/png" } },
				isError: false,
				timestamp: 2,
			},
		]);
		expect(messages[1]).toMatchObject({
			role: "image",
			images: [{ data: "CCCC", mimeType: "image/png" }],
			paths: ["old.png"],
		});
	});

	it("其他工具的 details 不产生图片消息；show_image 出错也不产生", () => {
		const messages = toSessionMessages([
			{
				role: "assistant",
				content: [
					{ type: "toolCall", id: "tc1", name: "webfetch", arguments: { url: "https://x" } },
					{ type: "toolCall", id: "tc2", name: "show_image", arguments: { paths: ["a.png"] } },
				],
				timestamp: 1,
			},
			{
				role: "toolResult",
				toolCallId: "tc1",
				content: [{ type: "text", text: "page" }],
				details: { url: "https://x", status: 200 },
				isError: false,
				timestamp: 2,
			},
			{
				role: "toolResult",
				toolCallId: "tc2",
				content: [{ type: "text", text: "show_image: file not found" }],
				isError: true,
				timestamp: 3,
			},
		]);
		expect(messages.map((m) => m.role)).toEqual(["assistant"]);
	});
});
