import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { afterEach, expect, it } from "vitest";
import { SessionTraces } from "../src/session/traces";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

function assistant(text: string): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: "openai-completions",
		provider: "fixture",
		model: "fixture",
		stopReason: "stop",
		timestamp: 1,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

async function record(events: AgentSessionEvent[]) {
	const base = fileURLToPath(new URL("../../../.local/tmp/session-traces/", import.meta.url));
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	roots.push(root);
	const traces = new SessionTraces();
	await traces.start("session", root);
	try {
		for (const event of events) traces.record("session", event);
	} finally {
		await traces.stop("session");
	}
	const text = await readFile(join(root, "traces", "trace-session.jsonl"), "utf8");
	return {
		text,
		events: text
			.trim()
			.split("\n")
			.map((line) => JSON.parse(line))
			.filter((event) => event.kind !== "trace_segment"),
	};
}

it("records only the delta from a raw SDK update without modifying the SDK message", async () => {
	const message = assistant("Existing reply ".repeat(2000));
	const event: AgentSessionEvent = {
		type: "message_update",
		message,
		assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new", partial: message },
	};
	const before = JSON.stringify(event);
	const saved = await record([event]);
	expect(saved.events).toEqual([
		{
			ts: expect.any(Number),
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "new" },
		},
	]);
	expect(Buffer.byteLength(saved.text)).toBeLessThan(512);
	expect(JSON.stringify(event)).toBe(before);
});

it("keeps session-entry identity without copying its payload into the trace", async () => {
	const event: AgentSessionEvent = {
		type: "entry_appended",
		entry: {
			type: "custom",
			id: "entry-2",
			parentId: "entry-1",
			timestamp: "2026-12-01T00:00:00Z",
			customType: "percho-ui-result",
			data: { report: "Persisted result ".repeat(10_000) },
		},
	};
	const before = JSON.stringify(event);
	const saved = await record([event]);
	expect(saved.events).toEqual([
		{
			ts: expect.any(Number),
			type: "trace_custom",
			kind: "entry_appended",
			data: {
				id: "entry-2",
				parentId: "entry-1",
				timestamp: "2026-12-01T00:00:00Z",
				type: "custom",
				customType: "percho-ui-result",
			},
		},
	]);
	expect(Buffer.byteLength(saved.text)).toBeLessThan(512);
	expect(JSON.stringify(event)).toBe(before);
});

it.each([false, true])(
	"records run settlement and retry=%s without repeating the run messages",
	async (willRetry) => {
		const event: AgentSessionEvent = {
			type: "agent_end",
			willRetry,
			messages: [assistant("Already delivered ".repeat(10_000))],
		};
		const saved = await record([event, { type: "agent_settled", aborted: !willRetry }]);
		expect(saved.events).toEqual([
			{ ts: expect.any(Number), type: "agent_end", willRetry },
			{ ts: expect.any(Number), type: "agent_settled", aborted: !willRetry },
		]);
		expect(event.messages).toHaveLength(1);
	},
);

it("keeps tool names and block positions without copying earlier content on toolcall_start", async () => {
	const partial = assistant("Previous content ".repeat(10_000));
	partial.content.push({ type: "toolCall", id: "write-1", name: "write", arguments: { path: "out.txt" } });
	const event: AgentSessionEvent = {
		type: "message_update",
		message: partial,
		assistantMessageEvent: { type: "toolcall_start", contentIndex: 1, partial },
	};
	const saved = await record([event]);
	expect(saved.text).not.toContain("Previous content");
	expect(saved.events[0].assistantMessageEvent).toEqual({
		type: "toolcall_start",
		contentIndex: 1,
		partial: { content: [{ type: "text" }, { type: "toolCall", name: "write" }] },
	});
	expect(Buffer.byteLength(saved.text)).toBeLessThan(512);
});

it("preserves streamed text, thinking, tool arguments and tool output when the saved trace is replayed", async () => {
	const tool = {
		type: "toolCall" as const,
		id: "write-1",
		name: "write",
		arguments: { path: "out.txt", content: "你好" },
	};
	const partial = assistant("Before tool");
	partial.content.unshift({ type: "thinking", thinking: "Plan" });
	partial.content.push(tool);
	partial.stopReason = "toolUse";
	const result = {
		role: "toolResult" as const,
		toolCallId: "write-1",
		toolName: "write",
		content: [{ type: "text" as const, text: "Saved out.txt" }],
		isError: false,
		timestamp: 2,
	};
	const events: AgentSessionEvent[] = [
		{ type: "agent_start" },
		{ type: "turn_start" },
		{ type: "message_start", message: assistant("") },
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "Plan", partial },
		},
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "Before tool", partial },
		},
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_start", contentIndex: 2, partial },
		},
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 2,
				delta: '{"path":"out.txt","content":"你好"}',
				partial,
			},
		},
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "toolcall_end", contentIndex: 2, toolCall: tool, partial },
		},
		{ type: "message_end", message: partial },
		{ type: "tool_execution_start", toolCallId: "write-1", toolName: "write", args: tool.arguments },
		{
			type: "tool_execution_update",
			toolCallId: "write-1",
			toolName: "write",
			args: tool.arguments,
			partialResult: { output: "Saved out.txt" },
		},
		{ type: "tool_execution_end", toolCallId: "write-1", toolName: "write", result, isError: false },
		{ type: "turn_end", message: partial, toolResults: [result] },
		{ type: "agent_end", messages: [partial, result], willRetry: false },
		{ type: "agent_settled", aborted: false },
	];
	const saved = await record(events);
	let state = emptyTranscript();
	for (const event of saved.events) {
		state = reduceEvent(state, event as SessionEvent);
		if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_start") {
			expect(state.streaming).toMatchObject({
				text: "Before tool",
				thinking: "Plan",
				tools: [{ name: "write", blockIndex: 2 }],
			});
		}
		if (event.type === "message_update" && event.assistantMessageEvent.type === "toolcall_delta") {
			expect(state.streaming?.tools[0]?.args).toBe('{"path":"out.txt","content":"你好"}');
		}
	}
	expect(state).toMatchObject({ agentActive: false, phase: "idle", streaming: null });
	expect(state.messages).toEqual([
		expect.objectContaining({
			kind: "assistant",
			text: "Before tool",
			thinking: "Plan",
			tools: [],
		}),
		expect.objectContaining({
			kind: "assistant",
			tools: [
				expect.objectContaining({
					id: "write-1",
					name: "write",
					args: '{"path":"out.txt","content":"你好"}',
					output: "Saved out.txt",
					state: "done",
				}),
			],
		}),
	]);
});

it("trace size grows with new output rather than accumulated SDK snapshots", async () => {
	async function stream(chunks: number) {
		const events: AgentSessionEvent[] = [];
		for (let i = 1; i <= chunks; i++) {
			const partial = assistant("x".repeat(i * 64));
			events.push({
				type: "message_update",
				message: partial,
				assistantMessageEvent: {
					type: "text_delta",
					contentIndex: 0,
					delta: "x".repeat(64),
					partial,
				},
			});
		}
		const saved = await record(events);
		expect(saved.events).toHaveLength(chunks);
		expect(saved.events.map((event) => event.assistantMessageEvent.delta).join("")).toBe(
			"x".repeat(chunks * 64),
		);
		return Buffer.byteLength(saved.text);
	}
	const short = await stream(128);
	const long = await stream(256);
	expect(long).toBeLessThan(short * 2.1);
});

it.each([false, true])(
	"replays an error round with retry=%s using the same settlement rules",
	async (willRetry) => {
		const message = { ...assistant(""), stopReason: "error" as const, errorMessage: "Connection failed" };
		const saved = await record([
			{ type: "agent_start" },
			{ type: "turn_start" },
			{ type: "message_end", message },
			{ type: "turn_end", message, toolResults: [] },
			{ type: "agent_end", messages: [message], willRetry },
		]);
		const state = saved.events.reduce((state, event) => reduceEvent(state, event), emptyTranscript());
		expect(state.pendingLlmError).toBeNull();
		expect(state.agentActive).toBe(willRetry);
		expect(state.messages.filter((message) => message.kind === "error")).toHaveLength(willRetry ? 0 : 1);
	},
);

it("replays interrupted text when settlement is aborted without an agent_end", async () => {
	const partial = assistant("Unfinished reply");
	const saved = await record([
		{ type: "agent_start" },
		{ type: "turn_start" },
		{
			type: "message_update",
			message: partial,
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Unfinished reply", partial },
		},
		{ type: "agent_settled", aborted: true },
	]);
	const state = saved.events.reduce((state, event) => reduceEvent(state, event), emptyTranscript());
	expect(state).toMatchObject({ agentActive: false, phase: "idle", streaming: null });
	expect(state.messages).toEqual([expect.objectContaining({ kind: "assistant", text: "Unfinished reply" })]);
});
