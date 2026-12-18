import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Worker } from "node:worker_threads";
import { afterEach, expect, test, vi } from "vitest";
import { ChannelDatabaseService, ChannelService } from "../src/tools/channels/service";
import { makeChannelTools } from "../src/tools/channels/tools";

test("project views share one worker without closing each other's lifetime", async () => {
	const base = resolve(".local/tmp/channels-shared-worker");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const agentDir = join(root, "agent");
	const database = new ChannelDatabaseService({ agentDir });
	const first = new ChannelService({ projectRoot: join(root, "a"), agentDir, database });
	const second = new ChannelService({ projectRoot: join(root, "b"), agentDir, database });
	try {
		await Promise.all(
			[first, second].map((view) => view.manage({ sessionId: "same" }, { action: "create", topic: "work" })),
		);
		const pending = first.post({ sessionId: "same" }, "work", "accepted before closing a view", "post");
		await first.close();
		await expect(pending).resolves.toMatchObject({ body: "accepted before closing a view" });
		await expect(second.post({ sessionId: "same" }, "work", "second project", "post")).resolves.toMatchObject(
			{ body: "second project" },
		);
		await database.close();
		await expect(second.snapshot("same")).rejects.toThrow(/closed/i);
	} finally {
		await database.close();
		await rm(root, { recursive: true, force: true });
	}
});

let dir = "";
let service: ChannelService | undefined;
afterEach(async () => {
	await service?.close();
	vi.useRealTimers();
	service = undefined;
	if (dir) await rm(dir, { recursive: true, force: true });
});
test("close drains accepted work before closing the worker database", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "close-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	const pending = service.manage({ sessionId: "alice" }, { action: "create", topic: "work" });
	const closing = service.close();
	await expect(pending).resolves.toMatchObject({ channels: expect.any(Array) });
	await closing;
	await expect(service.snapshot("alice")).rejects.toThrow("closed");
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	await expect(service.snapshot("alice")).resolves.toEqual([{ topic: "work", unread: 0 }]);
});
test("idle workers close and reopen without losing messages, read positions or receipts", async () => {
	vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "idle-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	const state = service.database as unknown as { worker?: Worker; idleClosing?: Promise<void> };
	const creating = service.manage({ sessionId: "alice" }, { action: "create", topic: "work" });
	const original = state.worker;
	vi.advanceTimersByTime(30_000);
	expect(state.worker).toBe(original);
	await creating;
	const subscribing = service.manage({ sessionId: "bob" }, { action: "subscribe", topic: "work" });
	vi.advanceTimersByTime(30_000);
	expect(state.worker).toBe(original);
	await subscribing;
	const posted = await service.post({ sessionId: "alice" }, "work", "hello", "post-1");
	const read = await service.read({ sessionId: "bob" }, { topic: "work" }, "read-1");
	vi.advanceTimersByTime(30_000);
	expect(state.idleClosing).toBeDefined();
	const reopened = service.snapshot("bob");
	await expect(reopened).resolves.toEqual([{ topic: "work", unread: 0 }]);
	expect(state.worker).not.toBe(original);
	const receipt = await service.post({ sessionId: "alice" }, "work", "hello", "post-1");
	expect(receipt).toEqual(posted);
	await expect(service.read({ sessionId: "bob" }, { topic: "work" }, "read-1")).resolves.toEqual(read);
	await expect(service.snapshot("bob")).resolves.toEqual([{ topic: "work", unread: 0 }]);
	vi.advanceTimersByTime(30_000);
	const accepted = service.snapshot("bob");
	const closing = service.close();
	expect(service.close()).toBe(closing);
	await expect(accepted).resolves.toEqual([{ topic: "work", unread: 0 }]);
	await closing;
});

test("unexpected worker exit permits a new worker", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "exit-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	await service.manage({ sessionId: "alice" }, { action: "create", topic: "work" });
	const state = service.database as unknown as { worker?: Worker };
	const original = state.worker;
	if (!original) throw new Error("Expected a worker");
	await original.terminate();
	await expect(service.snapshot("alice")).resolves.toEqual([{ topic: "work", unread: 0 }]);
	expect(state.worker).not.toBe(original);
});

test("list and history tools resolve services without unrelated maintenance", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "readonly-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	await service.manage({ sessionId: "alice" }, { action: "create", topic: "work" });
	await service.manage({ sessionId: "bob" }, { action: "subscribe", topic: "work" });
	await service.post({ sessionId: "alice" }, "work", "message", "post");
	const resolveService = vi.fn(async (_readOnly?: boolean) => {
		if (!service) throw new Error("Missing service");
		return service;
	});
	const tools = makeChannelTools({ service: resolveService, actor: () => ({ sessionId: "bob" }) });
	for (const [name, params] of [
		["channel_manage", { action: "list" }],
		["channel_read", { topic: "work", mode: "recent" }],
		["channel_read", { topic: "work", mode: "start" }],
	] as const) {
		const tool = tools.find((item) => item.name === name);
		if (!tool) throw new Error("Missing channel tool");
		const result = await tool.execute(name, params, undefined, undefined, {} as never);
		expect(result.isError).not.toBe(true);
	}
	expect(resolveService.mock.calls).toEqual([[true], [true], [true]]);
	expect(await service.snapshot("bob")).toEqual([{ topic: "work", unread: 1 }]);
});

test("unread tools preserve own committed messages without their bodies", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "own-unread-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	let id = "alice";
	const tools = makeChannelTools({ service: async () => service!, actor: () => ({ sessionId: id }) });
	const call = (name: string, callId: string, params: object) =>
		tools.find((tool) => tool.name === name)!.execute(callId, params, undefined, undefined, {} as never);
	await call("channel_manage", "create", { action: "create", topic: "work" });
	id = "bob";
	await call("channel_manage", "subscribe", { action: "subscribe", topic: "work" });
	await call("channel_post", "other", { topic: "work", message: "external" });
	id = "alice";
	const post = await call("channel_post", "own", { topic: "work", message: "secret own body" });
	const result = await call("channel_read", "read", { topic: "work" });
	expect(post.details).toMatchObject({ id: expect.any(String), handle: "S01", at: expect.any(String) });
	expect(result.details).toMatchObject({
		projectionVersion: 2,
		count: 2,
		unread: 0,
		messages: [
			{ body: "external", isSelf: false },
			{ id: (post.details as { id: string }).id, isSelf: true, bodyOmitted: true, status: "sent" },
		],
	});
	expect(JSON.stringify(result)).not.toContain("secret own body");
});

test("own placeholders use projected budget and preserve history bodies", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "budget-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	const actor = { sessionId: "alice" };
	await service.manage(actor, { action: "create", topic: "work" });
	for (let i = 0; i < 20; i++) await service.post(actor, "work", "x".repeat(1000), `p${i}`);
	const page = await service.read(actor, { topic: "work", limit: 20 }, "read");
	expect(page).toMatchObject({ count: 20, hasMore: false, unread: 0 });
	expect(page.messages.every((message) => message.bodyOmitted === true)).toBe(true);
	const history = await service.read(actor, { topic: "work", mode: "start", limit: 1 }, "history");
	expect(history.messages[0]).toMatchObject({ isSelf: true, body: "x".repeat(1000) });
});

test("history identifies the real session author even when names match", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "identity-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	let id = "alice";
	const tools = makeChannelTools({
		service: async () => {
			if (!service) throw new Error("Missing service");
			return service;
		},
		actor: () => ({ sessionId: id, sessionName: "same" }),
	});
	const call = async (name: string, callId: string, params: object) => {
		const tool = tools.find((item) => item.name === name);
		if (!tool) throw new Error("Missing channel tool");
		return tool.execute(callId, params, undefined, undefined, {} as never);
	};
	await call("channel_manage", "create", { action: "create", topic: "work" });
	id = "bob";
	await call("channel_manage", "subscribe", { action: "subscribe", topic: "work" });
	await call("channel_post", "bob-post", { topic: "work", message: "from bob" });
	id = "alice";
	await call("channel_post", "alice-post", { topic: "work", message: "from alice" });
	const history = await call("channel_read", "history", { topic: "work", mode: "start" });
	expect(history.details).toMatchObject({
		messages: [
			{ sender: "bob", authorKind: "session", isSelf: false, body: "from bob" },
			{ sender: "alice", authorKind: "session", isSelf: true, body: "from alice" },
		],
	});
});

test("a failed snapshot report does not undo or repeat a committed post", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "report-failure-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	await service.manage({ sessionId: "alice" }, { action: "create", topic: "work" });
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	try {
		const channelService = service;
		const tools = makeChannelTools({
			service: async () => channelService,
			actor: () => ({ sessionId: "alice" }),
			onChanged: () => {
				throw new Error("snapshot unavailable");
			},
		});
		const post = tools.find((tool) => tool.name === "channel_post");
		if (!post) throw new Error("Missing post tool");
		const result = await post.execute(
			"post",
			{ topic: "work", message: "once" },
			undefined,
			undefined,
			{} as never,
		);
		expect(result.isError).not.toBe(true);
		expect(log).toHaveBeenCalled();
		expect(await service.snapshot("alice")).toEqual([{ topic: "work", unread: 0 }]);
		const history = await service.read({ sessionId: "alice" }, { topic: "work", mode: "start" }, "history");
		expect(history.messages).toHaveLength(1);
		expect(history.messages[0]).toMatchObject({ body: "once" });
	} finally {
		log.mockRestore();
	}
});

test("real tools share a worker and preserve unread and call receipts", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "case-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	let id = "alice";
	const tools = makeChannelTools({ service: async () => service!, actor: () => ({ sessionId: id }) });
	const call = async (name: string, callId: string, params: object) => {
		const tool = tools.find((item) => item.name === name)!;
		return tool.execute(callId, params, undefined, undefined, {} as never);
	};
	expect((await call("channel_manage", "1", { action: "create", topic: "work" })).details).toMatchObject({
		channels: expect.any(Array),
	});
	id = "bob";
	expect((await call("channel_manage", "2", { action: "subscribe", topic: "work" })).isError).not.toBe(true);
	id = "alice";
	expect((await call("channel_post", "3", { topic: "work", message: "hello" })).isError).not.toBe(true);
	expect((await call("channel_post", "3", { topic: "work", message: "hello" })).isError).not.toBe(true);
	expect((await call("channel_post", "4", { topic: "work", message: "x", closed: true })).isError).toBe(true);
	id = "bob";
	expect(await service.snapshot(id)).toEqual([{ topic: "work", unread: 1 }]);
	const read = await call("channel_read", "5", { topic: "work" });
	expect(read.isError).not.toBe(true);
	expect(read.content[0]).toMatchObject({ text: expect.stringContaining("hello") });
	expect(await service.snapshot(id)).toEqual([{ topic: "work", unread: 0 }]);
});

test("list pagination errors explain how to retry without changing subscriptions", async () => {
	const base = resolve("../../.local/tmp/channels-tools");
	await mkdir(base, { recursive: true });
	dir = await mkdtemp(join(base, "list-guidance-"));
	service = new ChannelService({ projectRoot: dir, agentDir: dir });
	const currentService = service;
	const actor = { sessionId: "alice" };
	await service.manage(actor, { action: "create", topic: "alpha" });
	await service.manage({ sessionId: "bob" }, { action: "create", topic: "beta" });
	const tool = makeChannelTools({ service: async () => currentService, actor: () => actor }).find(
		(candidate) => candidate.name === "channel_manage",
	);
	if (!tool) throw new Error("Missing channel management tool");
	const list = (params: object) => tool.execute("list", params, undefined, undefined, {} as never);
	const invalid = await list({ action: "list", limit: 1 });
	expect(invalid.isError).toBe(true);
	expect(invalid.content[0]).toMatchObject({ text: expect.stringContaining('{action:"list"}') });
	expect(invalid.content[0]).toMatchObject({ text: expect.stringContaining('scope:"all"') });
	const subscribed = await list({ action: "list" });
	expect(subscribed.details).toMatchObject({
		channels: [{ topic: "alpha", subscribed: true }],
		self: { sessionId: "alice" },
	});
	const first = await list({ action: "list", scope: "all", limit: 1 });
	const page = first.details as { nextCursor: string };
	expect(first.details).toMatchObject({ channels: [{ topic: "alpha" }], nextCursor: expect.any(String) });
	const conflict = await list({ action: "list", scope: "subscribed", cursor: page.nextCursor });
	expect(conflict.isError).toBe(true);
	expect(conflict.content[0]).toMatchObject({ text: expect.stringContaining("omit scope") });
	const next = await list({ action: "list", cursor: page.nextCursor, limit: 1 });
	expect(next.isError).not.toBe(true);
	expect(next.details).toMatchObject({ channels: [{ topic: "beta", subscribed: false }] });
	expect((await list({ action: "list" })).details).toEqual(subscribed.details);
	const unknownCursor = await list({ action: "list", cursor: "not-a-cursor" });
	expect(unknownCursor.isError).toBe(true);
	expect(unknownCursor.content[0]).toMatchObject({ text: expect.stringContaining('scope:"all"') });
	expect(unknownCursor.content[0]).toMatchObject({ text: expect.stringContaining("nextCursor") });
});
