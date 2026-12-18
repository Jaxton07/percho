import type { ExtensionAPI, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { makeChannelsExtension } from "../src/tools/channels/extension";
import { resolveChannelProject } from "../src/tools/channels/project";
import { CHANNEL_POST_RULES } from "../src/tools/channels/prompt";
import type { ChannelService } from "../src/tools/channels/service";

test("unread projection is ephemeral, fails softly and never wakes sessions", async () => {
	const handlers = new Map<string, (...args: any[]) => any>();
	const tools: string[] = [];
	const registered: any[] = [];
	const pi = {
		on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
		registerTool: (tool: { name: string }) => {
			tools.push(tool.name);
			registered.push(tool);
		},
	} as unknown as ExtensionAPI;
	const ctx = {
		cwd: process.cwd(),
		isProjectTrusted: () => true,
		sessionManager: { getSessionId: () => "s", getSessionName: () => "name" },
	} as unknown as ExtensionContext;
	let unread = 2;
	const modes: Array<boolean | undefined> = [];
	const service = {
		snapshot: async () => [{ topic: "work", unread }],
		identity: async () => null,
		manage: async () => ({ channels: [] }),
	} as unknown as ChannelService;
	const extension = makeChannelsExtension({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		service: async (readOnly) => {
			modes.push(readOnly);
			return service;
		},
		isEnabled: () => true,
		authorizeRoot: async () => true,
	});
	await extension.factory(pi);
	await handlers.get("session_start")!({}, ctx);
	const event = { messages: [{ role: "system", content: "system" }] };
	const result = await handlers.get("context_with_system")!(event, ctx);
	expect(tools).toEqual(["channel_manage", "channel_post", "channel_read"]);
	expect(result.messages[1]).toMatchObject({ role: "custom", display: false, customType: "channels-unread" });
	expect(event.messages).toHaveLength(1);
	expect(result.messages[1].content).toContain("可自行决定是否读取");
	expect(result.messages[1].content).toContain(CHANNEL_POST_RULES);
	expect(registered.find((tool) => tool.name === "channel_post").description).toContain(CHANNEL_POST_RULES);
	unread = 0;
	expect(await handlers.get("context_with_system")!(event, ctx)).toBeUndefined();
	expect(modes).toEqual([true, true, true]);
	await registered[0].execute("id", { action: "create", topic: "work" });
	expect(modes).toEqual([true, true, true, false, true]);
	await handlers.get("session_shutdown")!({}, ctx);
	expect(await handlers.get("context_with_system")!(event, ctx)).toBeUndefined();
});

test("confirms only a constructed unread context snapshot", async () => {
	const handlers = new Map<string, (...args: any[]) => any>();
	const confirmations: unknown[] = [];
	const ctx = { sessionManager: { getSessionId: () => "s" } } as unknown as ExtensionContext;
	const extension = makeChannelsExtension({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		isEnabled: () => true,
		authorizeRoot: async () => true,
		service: async () =>
			({
				snapshot: async () => [{ topic: "x", unread: 1 }],
				notificationSnapshot: async () => [{ topic: "x", unread: 1, epoch: 1, upper: "42" }],
				identity: async () => null,
			}) as unknown as ChannelService,
		onContextSnapshot: (id, root, entries) => confirmations.push({ id, root, entries }),
	});
	await extension.factory({
		on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
		registerTool: () => {},
	} as unknown as ExtensionAPI);
	await handlers.get("session_start")!({}, ctx);
	expect(confirmations).toEqual([]);
	await handlers.get("context_with_system")!({ messages: [] }, ctx);
	expect(confirmations).toEqual([
		{
			id: "s",
			root: await resolveChannelProject(process.cwd()),
			entries: [{ topic: "x", unread: 1, epoch: 1, upper: "42" }],
		},
	]);
});

test("identity is independent of unread coverage and respects subscription and cleanup", async () => {
	const handlers = new Map<string, (...args: any[]) => any>();
	const confirmations: unknown[] = [];
	const ctx = { sessionManager: { getSessionId: () => "s" } } as unknown as ExtensionContext;
	let entries = [{ topic: "x", unread: 0, epoch: 1, upper: "0" }];
	let identity: { sessionId: string; handle: string } | null = { sessionId: "s", handle: "S01" };
	let release: (() => void) | undefined;
	let pause = false;
	let fail = false;
	let calls = 0;
	const extension = makeChannelsExtension({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		isEnabled: () => true,
		authorizeRoot: async () => true,
		service: async () =>
			({
				snapshot: async () => entries,
				notificationSnapshot: async () => entries,
				identity: async () => {
					calls++;
					if (fail) throw new Error("identity unavailable");
					if (pause)
						await new Promise<void>((resolve) => {
							release = resolve;
						});
					return identity;
				},
			}) as unknown as ChannelService,
		onContextSnapshot: (...args) => confirmations.push(args),
	});
	await extension.factory({
		on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
		registerTool: () => {},
	} as unknown as ExtensionAPI);
	await handlers.get("session_start")!({}, ctx);
	const event = { messages: [] };
	const result = await handlers.get("context_with_system")!(event, ctx);
	expect(result.messages).toEqual([
		expect.objectContaining({
			customType: "channels-identity",
			content: expect.stringContaining("你是 S01"),
		}),
	]);
	expect(confirmations).toEqual([]);
	identity = null;
	expect(await handlers.get("context_with_system")!(event, ctx)).toBeUndefined();
	entries = [];
	expect(await handlers.get("context_with_system")!(event, ctx)).toBeUndefined();
	expect(calls).toBe(2);
	entries = [{ topic: "x", unread: 1, epoch: 1, upper: "1" }];
	fail = true;
	const log = vi.spyOn(console, "error").mockImplementation(() => {});
	const unreadResult = await handlers.get("context_with_system")!(event, ctx);
	expect(unreadResult.messages).toEqual([expect.objectContaining({ customType: "channels-unread" })]);
	expect(confirmations).toHaveLength(1);
	log.mockRestore();
	confirmations.length = 0;
	fail = false;
	entries = [{ topic: "x", unread: 0, epoch: 1, upper: "0" }];
	identity = { sessionId: "s", handle: "S01" };
	pause = true;
	const pending = handlers.get("context_with_system")!(event, ctx);
	await vi.waitFor(() => expect(release).toBeDefined());
	await handlers.get("session_shutdown")!({}, ctx);
	release!();
	expect(await pending).toBeUndefined();
	expect(confirmations).toEqual([]);
});

test("disabled at load exposes no tools and remains disabled until reload", async () => {
	let enabled = false;
	const tools: string[] = [];
	const pi = {
		on: () => {},
		registerTool: (tool: { name: string }) => tools.push(tool.name),
	} as unknown as ExtensionAPI;
	const extension = makeChannelsExtension({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		isEnabled: () => enabled,
	});
	await extension.factory(pi);
	enabled = true;
	expect(tools).toEqual([]);
});

test("cleanup does not report an empty subscription snapshot", async () => {
	const handlers = new Map<string, (...args: any[]) => any>();
	const reports: unknown[] = [];
	const pi = {
		on: (name: string, handler: (...args: any[]) => any) => handlers.set(name, handler),
		registerTool: () => {},
	} as unknown as ExtensionAPI;
	const ctx = { sessionManager: { getSessionId: () => "s" } } as unknown as ExtensionContext;
	const extension = makeChannelsExtension({
		cwd: process.cwd(),
		agentDir: process.cwd(),
		isEnabled: () => true,
		authorizeRoot: async () => true,
		service: async () => ({ snapshot: async () => [{ topic: "x", unread: 1 }] }) as unknown as ChannelService,
		onSnapshot: (_id, entries) => reports.push(entries),
	});
	await extension.factory(pi);
	await handlers.get("session_start")!({}, ctx);
	await handlers.get("session_shutdown")!({}, ctx);
	expect(reports).toEqual([[{ topic: "x", unread: 1 }]]);
});
