import { rmSync } from "node:fs";
import type { AssistantMessage } from "@earendil-works/pi-ai";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import type { MemoryTask, SessionMeta } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { MemoryHost, MemoryState } from "../src/memory/contracts";
import { approvalKeys, candidates, evidenceTools, history } from "../src/memory/evidence";
import { recordInstance } from "./helpers/record-instance";

const state: MemoryState = { settings: { enabled: true }, periods: [{ from: 0 }], tasks: [], processed: [] };
let root: string;
let sessions: SessionMeta[];
let host: MemoryHost;
beforeEach(() => {
	root = recordInstance();
	sessions = [];
	host = {
		agentDir: root,
		directory: root,
		list: async () => sessions,
		accessible: vi.fn(),
		changed: vi.fn(),
		finished: vi.fn(),
		runtime: vi.fn(),
	};
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

function add(manager: SessionManager): SessionMeta {
	const session = {
		sessionId: manager.getSessionId(),
		sessionFile: manager.getSessionFile(),
		cwd: root,
		active: false,
		messageCount: 0,
		createdAt: 0,
	};
	sessions.push(session);
	return session;
}

function assistant(text: string, timestamp: number) {
	return { role: "assistant", content: [{ type: "text", text }], timestamp } as AssistantMessage;
}

const task = {
	id: "query",
	createdAt: 10,
	status: "running",
	kind: "query",
	attempts: [],
	completed: 0,
	total: 0,
	changed: [],
} satisfies MemoryTask;
function toolFor(name: string, pages: Awaited<ReturnType<typeof candidates>>, batch = false) {
	const { tools } = evidenceTools(
		host,
		{
			...task,
			kind: batch ? "consolidate" : "query",
			source: batch
				? undefined
				: {
						sessionId: sessions[0].sessionId,
						entryId: "unused",
						callId: "call",
						toolCallId: "tool",
						cwd: root,
						timestamp: 1,
					},
		},
		pages,
		vi.fn(),
	);
	const tool = tools.find((value) => value.name === name);
	if (!tool) throw new Error(`Missing tool: ${name}`);
	return async (args: Record<string, unknown>) => {
		const response = await tool.execute("read", args, undefined, undefined, undefined as never);
		const first = response.content[0];
		if (first?.type !== "text") throw new Error("Missing response text");
		return JSON.parse(first.text);
	};
}

describe("persisted memory evidence", () => {
	it("resolves exact ancestry from the same branch, keeping pre-compaction material and applying only its edits", async () => {
		const manager = SessionManager.create(root, root);
		const source = add(manager);
		const first = manager.appendMessage({ role: "user", content: "original", timestamp: 1 });
		const omitted = manager.appendMessage(assistant("omit on live branch", 2));
		manager.appendContextEdit(first, {
			role: "user",
			content: "updated text\npassword: fixture",
			timestamp: 1,
		});
		manager.appendContextEdit(omitted, null);
		const kept = manager.appendMessage({ role: "user", content: "kept before compaction", timestamp: 3 });
		const compact = manager.appendCompaction("model-only summary", kept, 100);
		const stale = manager.appendMessage(assistant("withdrawn reply", 4));
		manager.appendContextEdit(first, null);
		manager.branch(compact);
		const anchor = manager.appendMessage(assistant("active answer", 5));
		manager.appendMessage({ role: "user", content: "after the anchor", timestamp: 6 });
		const exact = toolFor("session_read", []);
		await expect(exact({ entryId: stale })).rejects.toThrow("Source unavailable");
		await expect(exact({ entryId: omitted })).rejects.toThrow("Source unavailable");
		const quote = await exact({ sessionId: source.sessionId, entryId: anchor });
		expect(quote.messages.map((m: { text: string }) => m.text)).toEqual([
			"updated text\n[redacted]",
			"kept before compaction",
			"active answer",
		]);
	});

	it("does not move a stale preview to a later fork; ordinary evidence still uses that independent source once", async () => {
		const manager = SessionManager.create(root, root);
		const source = add(manager);
		manager.appendMessage({ role: "user", content: "only turn on original branch", timestamp: 1 });
		const oldReply = manager.appendMessage(assistant("obsolete on original, kept in fork", 2));
		const preview = await candidates(host, state, 0, 2);
		const list = toolFor("session_list", preview, true);
		if (!source.sessionFile) throw new Error("Missing original");
		const forkManager = SessionManager.open(source.sessionFile);
		if (!forkManager.createBranchedSession(oldReply)) throw new Error("Missing fork");
		const fork = add(forkManager);
		manager.resetLeaf();
		manager.appendCustomEntry("fixture-recall", {});
		manager.appendMessage({ role: "user", content: "replacement on original", timestamp: 3 });
		manager.appendMessage(assistant("replacement reply", 4));
		expect((await list({})).sessions[0]).not.toHaveProperty("overview");
		expect(await candidates(host, state, 0, 2, approvalKeys(preview))).toEqual([]);
		const batch = await candidates(host, state, undefined, 4);
		expect(batch.map(({ meta }) => meta.sessionId)).toEqual([source.sessionId, fork.sessionId]);
		const forkHistory = await history(host, fork);
		expect(forkHistory.map((item) => item.text)).toEqual([
			"only turn on original branch",
			"obsolete on original, kept in fork",
		]);
		const processed = { ...state, processed: forkHistory.map((item) => item.key) };
		expect((await candidates(host, processed, undefined, 4)).map(({ meta }) => meta.sessionId)).toEqual([
			source.sessionId,
		]);
	});
});
