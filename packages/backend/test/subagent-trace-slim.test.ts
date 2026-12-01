import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { PermissionGate } from "../src/permissions/gate";
import type { SessionTraces } from "../src/session/traces";

const { createAgentSessionMock } = vi.hoisted(() => ({ createAgentSessionMock: vi.fn() }));

vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const actual = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return { ...actual, createAgentSession: (...args: unknown[]) => createAgentSessionMock(...args) };
});

import { runSubagent } from "../src/tools/subagent/runner";

let root: string;

beforeEach(async () => {
	root = await mkdtemp(join(tmpdir(), "percho-subagent-trace-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(root, "agent"));
});

afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

it("子会话 trace 与主会话同样瘦身，onEvent 仍收到未改动的原始事件", async () => {
	const snapshot = { role: "assistant", content: [{ type: "text", text: "x".repeat(50_000) }] };
	const delta = {
		type: "message_update",
		assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "abc", partial: snapshot },
		message: snapshot,
	};
	const toolEnd = {
		type: "tool_execution_end",
		toolCallId: "t1",
		toolName: "read",
		isError: false,
		result: {
			content: [{ type: "image", data: "A".repeat(10_000), mimeType: "image/png" }],
			details: { keep: true },
		},
	};
	const settled = { type: "agent_settled", aborted: false };
	const events = [delta, toolEnd, settled];
	const original = structuredClone(events);
	const listeners = new Set<(event: unknown) => void>();
	createAgentSessionMock.mockResolvedValue({
		session: {
			sessionId: "child-session",
			sessionFile: undefined,
			model: { provider: "mock", id: "model" },
			thinkingLevel: "high",
			messages: [],
			sessionManager: { getSessionDir: () => join(root, "child") },
			subscribe: (fn: (event: unknown) => void) => {
				listeners.add(fn);
				return () => listeners.delete(fn);
			},
			setSessionName: () => undefined,
			getActiveToolNames: () => ["read"],
			bindExtensions: async () => undefined,
			prompt: async () => {
				for (const event of events) for (const fn of listeners) fn(event);
			},
			dispose: () => undefined,
			abort: async () => undefined,
		},
		extensionsResult: { extensions: [] },
	});
	const traced: unknown[] = [];
	const forwarded: unknown[] = [];

	await runSubagent(
		{
			getModelRuntime: async () => ({}) as ModelRuntime,
			getSubagentModel: async () => undefined,
			getSubagentThinkingLevel: async () => undefined,
			gate: { confirm: async () => false } as unknown as PermissionGate,
			traces: {
				start: async () => undefined,
				stop: async () => undefined,
				record: (_id: string, event: unknown) => traced.push(event),
			} as unknown as SessionTraces,
			onEvent: (_id, event) => forwarded.push(event),
		},
		{
			agent: { name: "scout", description: "test", tools: ["read"], systemPrompt: "test", source: "user" },
			title: "Trace",
			task: "trace",
			cwd: join(root, "project"),
			projectTrusted: false,
		},
	);

	expect(traced).toEqual([
		{
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: "abc" },
		},
		{
			...toolEnd,
			result: {
				content: [{ type: "image", data: "[image data stripped: 10000B]", mimeType: "image/png" }],
				details: { keep: true },
			},
		},
		settled,
	]);
	expect(forwarded).toHaveLength(events.length);
	for (const [index, event] of events.entries()) expect(forwarded[index]).toBe(event);
	expect(events).toEqual(original);
});
