import { describe, expect, it } from "vitest";
import { readSessionMessagesFromContent, toSessionMessages } from "../src/session/messages";

/**
 * 压缩分割线的回放（重开会话）：磁盘上的 compaction entry 不参与模型上下文，
 * 但必须在 UI 历史里回到它当时的位置——否则重开历史会话分割线就没了。
 */

const line = (entry: Record<string, unknown>) => JSON.stringify(entry);
const header = (id: string) =>
	line({ type: "session", version: 3, id, timestamp: "2026-01-01T00:00:00.000Z", cwd: "/tmp" });
const userEntry = (id: string, parentId: string | null, text: string, timestamp: number) =>
	line({
		type: "message",
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		message: { role: "user", content: text, timestamp },
	});
const compactionEntry = (id: string, parentId: string, timestamp: number) =>
	line({
		type: "compaction",
		id,
		parentId,
		timestamp: new Date(timestamp).toISOString(),
		summary: "这段是被压掉的上下文摘要",
		firstKeptEntryId: parentId,
		tokensBefore: 330_930,
		details: { readFiles: ["src/a.ts"], modifiedFiles: [] },
		fromHook: false,
	});

describe("频道自动继续回放", () => {
	it("保留自定义消息的频道来源及历史位置，不显示后台正文", () => {
		const content = [
			header("wake"),
			userEntry("m1", null, "hello", 1),
			line({
				type: "message",
				id: "w1",
				parentId: "m1",
				timestamp: new Date(2).toISOString(),
				message: {
					role: "custom",
					customType: "channel-wakeup",
					content: "后台中文",
					details: { topics: ["work", "team"] },
					timestamp: 2,
				},
			}),
		].join("\n");
		expect(readSessionMessagesFromContent(content)).toEqual([
			expect.objectContaining({ role: "user", text: "hello" }),
			{
				role: "channel-wakeup",
				text: "",
				topics: ["work", "team"],
				timestamp: 2,
				entryId: "w1",
				historyId: "entry:w1:0",
			},
		]);
		expect(
			toSessionMessages([{ role: "custom", customType: "other", details: { topics: ["work"] } }]),
		).toEqual([]);
	});
});

describe("空白文本的工具回放边界", () => {
	const tool = (id: string) => ({ type: "toolCall", id, name: "read", arguments: {} });

	it("纯空白两侧的工具不拆分，保留原文本", () => {
		const result = toSessionMessages([
			{ role: "assistant", content: [tool("a"), { type: "text", text: " \n\t" }, tool("b")] },
		]);
		expect(result).toHaveLength(1);
		expect(result[0]).toMatchObject({ text: " \n\t", tools: [{ id: "a" }, { id: "b" }] });
	});

	it("空白后的工具仍在可见正文之前，正文后的工具单独排列", () => {
		const result = toSessionMessages([
			{
				role: "assistant",
				content: [{ type: "text", text: " \n" }, tool("a"), { type: "text", text: "正文" }, tool("b")],
			},
		]);
		expect(result).toHaveLength(2);
		expect(result[0]).toMatchObject({ text: " \n正文", tools: [{ id: "a" }] });
		expect(result[1]).toMatchObject({ text: "", tools: [{ id: "b" }] });
	});
});

describe("模型生成统计回放", () => {
	it("从历史文件保留普通回复、工具回复和空内容回复的统计，拆分片段不重复计量", () => {
		const messages = [
			{ content: [{ type: "text", text: "你好" }], usage: { output: 20 }, durationMs: 1000 },
			{
				content: [{ type: "toolCall", id: "t1", name: "read", arguments: {} }],
				usage: { output: 10 },
				durationMs: 500,
			},
			{
				content: [
					{ type: "text", text: "正在读取" },
					{ type: "toolCall", id: "t2", name: "read", arguments: {} },
				],
				usage: { output: 30 },
				durationMs: 2000,
			},
			{ content: [], usage: { output: 0 }, durationMs: 500 },
			{ content: [{ type: "text", text: "旧记录" }], usage: { output: 100 } },
		];
		const content = [
			header("stats"),
			...messages.map((message, i) =>
				line({
					type: "message",
					id: `m${i}`,
					parentId: i === 0 ? null : `m${i - 1}`,
					timestamp: new Date(i + 1).toISOString(),
					message: { role: "assistant", ...message, timestamp: i + 1 },
				}),
			),
		].join("\n");
		const result = readSessionMessagesFromContent(content);
		expect(result).toHaveLength(6);
		expect(result.map((message) => (message.role === "assistant" ? message.generation : undefined))).toEqual([
			{ outputTokens: 20, durationMs: 1000 },
			{ outputTokens: 10, durationMs: 500 },
			{ outputTokens: 30, durationMs: 2000 },
			null,
			{ outputTokens: 0, durationMs: 500 },
			undefined,
		]);
		expect(result[3]).toMatchObject({ entryId: "m2", tools: [{ id: "t2" }] });
		expect(result[4]).toMatchObject({ entryId: "m3", text: "", thinking: "", tools: [] });
	});

	it("无效、失败或缺少耗时的统计不被保留或伪造", () => {
		const invalid = [
			{ usage: { output: -1 }, durationMs: 100 },
			{ usage: { output: 1 }, durationMs: 0 },
			{ usage: { output: 1 }, durationMs: Number.POSITIVE_INFINITY },
			{ usage: { output: 1 } },
			...(["error", "aborted", "deferred", "pending"] as const).map((stopReason) => ({
				usage: { output: 1 },
				durationMs: 100,
				stopReason,
			})),
		];
		const result = toSessionMessages(
			invalid.map((fields) => ({ role: "assistant", content: "x", timestamp: 1, ...fields })),
		);
		expect(result).toHaveLength(invalid.length);
		for (const message of result) {
			expect(message.role === "assistant" && message.generation).toBeUndefined();
		}
		expect(toSessionMessages([{ role: "assistant", content: [], usage: { output: 1 } }])).toEqual([
			expect.objectContaining({ role: "assistant", text: "", thinking: "", tools: [] }),
		]);
	});
});

describe("压缩分割线回放（会话文件 → UI 历史）", () => {
	it("compaction entry 回到原位，摘要与压缩前 token 一起带出来", () => {
		const content = [
			header("s1"),
			userEntry("m1", null, "压缩前的消息", 1),
			compactionEntry("c1", "m1", 5_000),
			userEntry("m2", "c1", "压缩后的消息", 9_000),
		].join("\n");

		expect(readSessionMessagesFromContent(content)).toEqual([
			{
				role: "user",
				entryId: "m1",
				historyId: "entry:m1:0",
				text: "压缩前的消息",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 1,
			},
			{
				role: "compaction",
				entryId: "c1",
				historyId: "entry:c1:0",
				timestamp: 5_000,
				summary: "这段是被压掉的上下文摘要",
				tokensBefore: 330_930,
			},
			{
				role: "user",
				entryId: "m2",
				historyId: "entry:m2:0",
				text: "压缩后的消息",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 9_000,
			},
		]);
	});

	it("多次压缩 + 旧消息全留（UI 历史不裁，只有模型上下文被裁）", () => {
		const content = [
			header("s1"),
			userEntry("m1", null, "第一段", 1),
			compactionEntry("c1", "m1", 5_000),
			userEntry("m2", "c1", "第二段", 9_000),
			compactionEntry("c2", "m2", 12_000),
			userEntry("m3", "c2", "第三段", 20_000),
		].join("\n");

		expect(
			readSessionMessagesFromContent(content).map((m) => (m.role === "compaction" ? "「压缩」" : m.text)),
		).toEqual(["第一段", "「压缩」", "第二段", "「压缩」", "第三段"]);
	});

	it("timestamp 坏值的 compaction entry 退化成当前时刻，不产 NaN", () => {
		const content = [
			header("s1"),
			userEntry("m1", null, "a", 1),
			line({
				type: "compaction",
				id: "c1",
				parentId: "m1",
				timestamp: "not-a-date",
				summary: "s",
				tokensBefore: 1,
			}),
		].join("\n");

		const divider = readSessionMessagesFromContent(content).find((m) => m.role === "compaction");
		expect(Number.isNaN(divider?.timestamp)).toBe(false);
	});
});
