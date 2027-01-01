import { existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { AgentMessage } from "@earendil-works/pi-agent-core";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { SessionControlStore } from "../src/session/control-store";
import { CHANNEL_POST_RULES } from "../src/tools/channels/prompt";
import type { ChannelService } from "../src/tools/channels/service";

const fixture = vi.hoisted(() => ({ agent: "", root: "", inject: (_session: unknown) => {} }));
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
	const sdk = await original<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...sdk,
		getAgentDir: () => fixture.agent,
		createAgentSession: async (...args: Parameters<typeof sdk.createAgentSession>) => {
			const result = await sdk.createAgentSession(...args);
			fixture.inject(result.session);
			return result;
		},
	};
});
vi.mock("../src/tools/channels/project", () => ({ resolveChannelProject: async () => fixture.root }));
const { PiBackend } = await import("../src/pi-backend");
type Session = NonNullable<ReturnType<import("../src/session/registry").SessionRegistry["get"]>>["session"];

const model: Model<"openai-completions"> = {
	id: "offline",
	name: "offline",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
function response(error = false): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: error ? "error" : "stop",
		content: error ? [] : [{ type: "text", text: "done" }],
		...(error ? { errorMessage: "offline failure" } : {}),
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
function deferred() {
	let release!: () => void;
	const promise = new Promise<void>((resolve) => {
		release = resolve;
	});
	return { promise, release };
}

async function withFixture(
	run: (f: {
		backend: InstanceType<typeof PiBackend>;
		service: ChannelService;
		receiver: string;
		sender: string;
		requests: Array<{ id: string; context: unknown }>;
		nextRequest: (id: string) => Promise<void>;
		gates: Map<string, Promise<void>>;
		readNext: Set<string>;
		transforms: Map<string, (messages: AgentMessage[]) => AgentMessage[]>;
		errors: Set<string>;
		file: string;
		sessions: Map<string, Session>;
		restart: () => Promise<InstanceType<typeof PiBackend>>;
	}) => Promise<void>,
	options: { nestedCwd?: boolean } = {},
) {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/channel-wakeup");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	fixture.root = join(dir, "project");
	fixture.agent = join(dir, "agent");
	mkdirSync(fixture.root);
	mkdirSync(fixture.agent);
	const cwd = options.nestedCwd ? join(fixture.root, "child") : fixture.root;
	mkdirSync(cwd, { recursive: true });
	const home = process.env.HOME,
		agent = process.env.PI_CODING_AGENT_DIR;
	process.env.HOME = dir;
	process.env.PI_CODING_AGENT_DIR = fixture.agent;
	writeFileSync(
		join(fixture.agent, "settings.json"),
		JSON.stringify({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } }),
	);
	new ProjectTrustStore(fixture.agent).set(fixture.root, true);
	const requests: Array<{ id: string; context: unknown }> = [];
	const requestWaiters = new Map<string, () => void>();
	const gates = new Map<string, Promise<void>>();
	const errors = new Set<string>();
	const readNext = new Set<string>();
	const transforms = new Map<string, (messages: AgentMessage[]) => AgentMessage[]>();
	const sessions = new Map<string, Session>();
	fixture.inject = (value) => {
		const session = value as Session;
		sessions.set(session.sessionId, session);
		session.agent.state.model = model;
		const originalTransform = session.agent.transformContext;
		session.agent.transformContext = async (messages, signal) => {
			const result = originalTransform ? await originalTransform(messages, signal) : messages;
			return transforms.get(session.sessionId)?.(result) ?? result;
		};
		const runtime = (session as unknown as { _modelRuntime: { checkAuth: () => Promise<unknown> } })
			._modelRuntime;
		runtime.checkAuth = async () => ({ type: "api_key", key: "fixture" });
		session.agent.streamFunction = async (_model, context) => {
			requests.push({ id: session.sessionId, context: structuredClone(context) });
			requestWaiters.get(session.sessionId)?.();
			requestWaiters.delete(session.sessionId);
			await gates.get(session.sessionId);
			const message = response(errors.has(session.sessionId));
			if (readNext.delete(session.sessionId)) {
				message.stopReason = "toolUse";
				message.content = [
					{ type: "toolCall", id: "human-read", name: "channel_read", arguments: { topic: "work" } },
				];
			}
			const stream = createAssistantMessageEventStream();
			if (message.stopReason === "error") stream.push({ type: "error", reason: "error", error: message });
			else stream.push({ type: "done", reason: "stop", message });
			return stream;
		};
	};
	let backend = new PiBackend({ permissionGates: false });
	try {
		const receiver = (await backend.createSession({ cwd })).sessionId;
		const sender = (await backend.createSession({ cwd: fixture.root })).sessionId;
		await backend.prompt(receiver, "initialize history");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		// A second accepted prompt is not a settlement barrier; wait for the SDK's public state instead.
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		const file = backend.getSessionBaseline(receiver).meta.sessionFile;
		if (!file) throw new Error("missing history file");
		const service = await (
			backend as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(fixture.root, fixture.root);
		await service.manage({ sessionId: receiver }, { action: "create", topic: "work" });
		await service.manage({ sessionId: sender }, { action: "subscribe", topic: "work" });
		requests.length = 0;
		await run({
			backend,
			service,
			receiver,
			sender,
			requests,
			nextRequest: (id) => new Promise<void>((resolve) => requestWaiters.set(id, resolve)),
			gates,
			readNext,
			transforms,
			errors,
			file,
			sessions,
			restart: async () => {
				await backend.shutdown();
				backend = new PiBackend({ permissionGates: false });
				return backend;
			},
		});
	} finally {
		await backend.shutdown();
		fixture.inject = () => {};
		if (home === undefined) delete process.env.HOME;
		else process.env.HOME = home;
		if (agent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = agent;
		rmSync(dir, { recursive: true, force: true });
	}
}

test("human post wakes idle subscriber and SDK reads its full author and body", async () => {
	await withFixture(async ({ backend, receiver, requests, readNext, sessions }) => {
		const databaseId = (await backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("missing channel database");
		const request = {
			databaseId,
			projectRoot: fixture.root,
			topic: "work",
			requestId: "human-idle",
			body: "完整的人类消息",
		};
		readNext.add(receiver);
		await backend.postChannelMessage(request);
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
		const context = JSON.stringify(requests.filter((r) => r.id === receiver)[1].context);
		expect(context).toContain(CHANNEL_POST_RULES);
		expect(sessions.get(receiver)?.messages).toContainEqual(
			expect.objectContaining({
				customType: "channel-wakeup",
				content: expect.stringContaining(CHANNEL_POST_RULES),
			}),
		);
		expect(context).toMatch(/authorKind\\*":\\*"human/);
		expect(context).toMatch(/name\\*":\\*"用户/);
		expect(context).toContain(request.body);
		expect(context).toMatch(/isSelf\\*":false/);
		expect((await backend.getChannelHistory(request)).messages).toEqual([
			expect.objectContaining({ authorKind: "human", name: "用户", body: request.body, handle: null }),
		]);
	});
}, 30000);

test("human post reopens a closed subscriber in the background", async () => {
	await withFixture(async ({ backend, receiver, requests }) => {
		const databaseId = (await backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("missing channel database");
		const request = {
			databaseId,
			projectRoot: fixture.root,
			topic: "work",
			requestId: "human-cold",
			body: "cold human",
		};
		await backend.setSessionPermissionMode(receiver, "default");
		await backend.closeSession(receiver);
		const open = vi.spyOn(backend, "openSession");
		try {
			await backend.postChannelMessage(request);
			// Cold reopen loads the real SDK and extensions before dispatch; it is not an in-memory wake.
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1), {
				timeout: 5_000,
			});
			expect(JSON.stringify(requests.find((r) => r.id === receiver)?.context)).toContain("work");
			expect(open).toHaveBeenCalledTimes(1);
			expect(open.mock.calls[0][1]).toBe(true);
			expect(backend.getSessionPermissionMode(receiver)).toBe("default");
			expect((await backend.getChannelHistory(request)).messages).toEqual([
				expect.objectContaining({ body: request.body }),
			]);
		} finally {
			open.mockRestore();
		}
	});
}, 30000);

test("paused subscriber retains its stopped state and permission on human post", async () => {
	await withFixture(async ({ backend, receiver, sender, requests, file, service }) => {
		const databaseId = (await backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("missing channel database");
		const request = {
			databaseId,
			projectRoot: fixture.root,
			topic: "work",
			requestId: "human-paused",
			body: "paused human",
		};
		await backend.setSessionPermissionMode(receiver, "default");
		await backend.abort(receiver);
		await service.post({ sessionId: sender }, "work", "old pending", "old-pending-human-test");
		expect(await service.snapshot(receiver)).toEqual([{ topic: "work", unread: 1 }]);
		await backend.postChannelMessage(request);
		await service.notificationMembership(receiver);
		expect(requests.filter((r) => r.id === receiver)).toHaveLength(0);
		expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("stopped");
		expect(await new SessionControlStore(fixture.agent).permission(receiver, file)).toBe("default");
		expect(await service.snapshot(receiver)).toEqual([{ topic: "work", unread: 2 }]);
		expect((await backend.getChannelHistory(request)).messages).toEqual([
			expect.objectContaining({ body: "old pending" }),
			expect.objectContaining({ body: request.body }),
		]);
	});
}, 30000);

test("human replay does not duplicate a busy subscriber wake", async () => {
	await withFixture(async ({ backend, receiver, requests, gates }) => {
		const databaseId = (await backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("missing channel database");
		const request = {
			databaseId,
			projectRoot: fixture.root,
			topic: "work",
			requestId: "human-busy",
			body: "busy human",
		};
		const gate = deferred();
		gates.set(receiver, gate.promise);
		try {
			await backend.prompt(receiver, "busy");
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
			const first = await backend.postChannelMessage(request);
			expect(await backend.postChannelMessage(request)).toEqual(first);
			expect(await backend.postChannelMessage(request)).toEqual(first);
			expect(requests.filter((r) => r.id === receiver)).toHaveLength(1);
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
			);
			expect(await backend.postChannelMessage(request)).toEqual(first);
			const next = { ...request, requestId: "human-busy-next", body: "next human" };
			await backend.postChannelMessage(next);
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(3));
			expect(JSON.stringify(requests.filter((r) => r.id === receiver)[1].context)).toContain("work");
			expect((await backend.getChannelHistory(request)).messages).toEqual([
				expect.objectContaining({ body: request.body }),
				expect.objectContaining({ body: next.body }),
			]);
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
}, 30000);

test("disabling channels cancels a dispatch already waiting on membership", async () => {
	await withFixture(async ({ backend, receiver, sender, service, requests }) => {
		const entered = deferred(),
			release = deferred();
		const original = service.notificationMembership.bind(service);
		const spy = vi.spyOn(service, "notificationMembership").mockImplementationOnce(async (id) => {
			const members = await original(id);
			entered.release();
			await release.promise;
			return members;
		});
		try {
			await service.post({ sessionId: sender }, "work", "pending when disabled", "disable-pending");
			await entered.promise;
			backend.setChannelWatchEnabled(false);
			release.release();
			await new Promise<void>((resolve) => setImmediate(resolve));
			expect(
				backend
					.getSessionBaseline(receiver)
					.transcript.messages.some((message) => message.kind === "system" && message.channelWake),
			).toBe(false);
			expect(requests.filter((request) => request.id === receiver)).toHaveLength(0);
		} finally {
			release.release();
			spy.mockRestore();
		}
	});
});

test("a handled extension command does not resume stopped channel collaboration", async () => {
	await withFixture(async ({ backend, receiver, sessions, requests }) => {
		await backend.abort(receiver);
		let handled = false;
		const extension = sessions.get(receiver)!.resourceLoader.getExtensions().extensions[0];
		if (!extension) throw new Error("missing extension fixture");
		extension.commands.set("fixture-handled", {
			name: "fixture-handled",
			handler: async () => {
				handled = true;
			},
		});
		await backend.prompt(receiver, "/fixture-handled");
		expect(handled).toBe(true);
		expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("stopped");
		expect(requests).toHaveLength(0);
	});
});

test("invalid permission input cannot invalidate an in-flight valid choice", async () => {
	await withFixture(async ({ backend, receiver, file }) => {
		const entered = deferred(),
			release = deferred();
		const original = SessionControlStore.prototype.setPermission;
		const spy = vi
			.spyOn(SessionControlStore.prototype, "setPermission")
			.mockImplementationOnce(async function (id, source, mode) {
				entered.release();
				await release.promise;
				return original.call(this, id, source, mode);
			});
		try {
			const upgrade = backend.setSessionPermissionMode(receiver, "fullAccess");
			await entered.promise;
			const invalid = backend
				.setSessionPermissionMode(receiver, "invalid" as "default")
				.catch((error) => error);
			release.release();
			await upgrade;
			expect(await invalid).toBeInstanceOf(Error);
			expect(backend.getSessionPermissionMode(receiver)).toBe("fullAccess");
			expect(await new SessionControlStore(fixture.agent).permission(receiver, file)).toBe("fullAccess");
		} finally {
			release.release();
			spy.mockRestore();
		}
	});
});

test("permission tightening is immediate and a stale upgrade cannot overtake it", async () => {
	await withFixture(async ({ backend, receiver, file }) => {
		await backend.setSessionPermissionMode(receiver, "fullAccess");
		const entered = deferred(),
			release = deferred();
		const original = SessionControlStore.prototype.setPermission;
		const spy = vi
			.spyOn(SessionControlStore.prototype, "setPermission")
			.mockImplementation(async function (id, source, mode) {
				entered.release();
				await release.promise;
				return original.call(this, id, source, mode);
			});
		try {
			const tightening = backend.setSessionPermissionMode(receiver, "default");
			expect(backend.getSessionPermissionMode(receiver)).toBe("default");
			await entered.promise;
			const upgrade = backend.setSessionPermissionMode(receiver, "fullAccess");
			const latest = backend.setSessionPermissionMode(receiver, "default");
			release.release();
			await Promise.all([tightening, upgrade, latest]);
			expect(backend.getSessionPermissionMode(receiver)).toBe("default");
			expect(await new SessionControlStore(fixture.agent).permission(receiver, file)).toBe("default");
		} finally {
			release.release();
			spy.mockRestore();
		}
	});
});

test("a rejected concurrent input while resuming cannot clear post-resume updates", async () => {
	await withFixture(async ({ backend, receiver, sender, service, gates, requests }) => {
		await backend.abort(receiver);
		const entered = deferred(),
			controlRelease = deferred(),
			modelRelease = deferred();
		const original = SessionControlStore.prototype.setPause;
		const spy = vi
			.spyOn(SessionControlStore.prototype, "setPause")
			.mockImplementation(async function (id, source, pause) {
				if (pause === null) {
					entered.release();
					await controlRelease.promise;
				}
				return original.call(this, id, source, pause);
			});
		const admissions: Promise<void>[] = [];
		gates.set(receiver, modelRelease.promise);
		try {
			admissions.push(backend.prompt(receiver, "first manual resume"));
			await entered.promise;
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await service.post({ sessionId: sender }, "work", "new after resume acceptance", "after-first-resume");
			await expect(backend.prompt(receiver, "concurrent input")).rejects.toThrow(
				"Another input is still being accepted",
			);
			controlRelease.release();
			await Promise.all(admissions);
			await backend.clearQueue(receiver);
			gates.delete(receiver);
			modelRelease.release();
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(2));
			expect(JSON.stringify(requests.filter((request) => request.id === receiver)[1]?.context)).toContain(
				"频道 work",
			);
		} finally {
			gates.delete(receiver);
			modelRelease.release();
			controlRelease.release();
			await Promise.allSettled(admissions);
			spy.mockRestore();
		}
	});
});

test("admitted input is not reported rejected when resume metadata cannot be saved", async () => {
	await withFixture(async ({ backend, receiver, requests }) => {
		await backend.abort(receiver);
		const spy = vi
			.spyOn(SessionControlStore.prototype, "setPause")
			.mockRejectedValueOnce(new Error("metadata unavailable"));
		try {
			await expect(backend.prompt(receiver, "accepted work")).resolves.toBeUndefined();
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			expect(backend.getSessionBaseline(receiver).channelWakePause).toMatchObject({
				reason: "unavailable",
				message: "metadata unavailable",
			});
		} finally {
			spy.mockRestore();
		}
	});
});

test("a later context transform cannot acknowledge notifications it removed", async () => {
	await withFixture(async ({ backend, receiver, sender, service, transforms, requests }) => {
		transforms.set(receiver, (messages) =>
			messages.filter(
				(message) =>
					message.role !== "custom" || !["channels-unread", "channel-wakeup"].includes(message.customType),
			),
		);
		await service.post({ sessionId: sender }, "work", "filtered update", "filtered");
		await vi.waitFor(() =>
			expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("unavailable"),
		);
		expect(requests.filter((request) => request.id === receiver)).toHaveLength(1);
	});
});

test("reading a message does not replace request-time notification acknowledgement", async () => {
	await withFixture(async ({ receiver, sender, service, requests, sessions }) => {
		const lease = sessions.get(receiver)!.tryAcquireIdleLease();
		expect(lease).toBeDefined();
		try {
			await service.post({ sessionId: sender }, "work", "read before notified", "read-first");
			const read = await service.read({ sessionId: receiver }, { topic: "work" }, "read-outside-request");
			expect(read.messages).toHaveLength(1);
		} finally {
			lease?.release();
		}
		await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
	});
});

test("cleared queued input cannot reclassify an automatic failure as manual", async () => {
	await withFixture(async ({ backend, receiver, sender, service, gates, errors, requests }) => {
		const gate = deferred();
		gates.set(receiver, gate.promise);
		errors.add(receiver);
		try {
			await service.post({ sessionId: sender }, "work", "automatic work", "auto-before-human");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await backend.prompt(receiver, "queued human work");
			await backend.clearQueue(receiver);
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() =>
				expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("failed"),
			);
			expect(requests.filter((request) => request.id === receiver)).toHaveLength(1);
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
});

test("queued input that reaches a request remains a manual task", async () => {
	await withFixture(async ({ backend, receiver, sender, service, gates, errors, requests }) => {
		const gate = deferred();
		gates.set(receiver, gate.promise);
		errors.add(receiver);
		try {
			await service.post({ sessionId: sender }, "work", "automatic work", "before-queued-consumption");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await backend.prompt(receiver, "queued human work");
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(2));
			await service.post({ sessionId: sender }, "work", "future automatic work", "after-human-error");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(3));
			await vi.waitFor(() =>
				expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("failed"),
			);
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
});

test("an ordinary queued input later removed cannot consume a late update", async () => {
	await withFixture(async ({ backend, receiver, sender, service, gates, requests }) => {
		const gate = deferred();
		gates.set(receiver, gate.promise);
		try {
			await backend.prompt(receiver, "busy manual request");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await service.post({ sessionId: sender }, "work", "late update", "late-queued-clear");
			await backend.prompt(receiver, "queued then removed");
			await backend.clearQueue(receiver);
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(2));
			expect(JSON.stringify(requests.filter((request) => request.id === receiver)[1]?.context)).toContain(
				"频道 work",
			);
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
});

test("a summary of one unread channel cannot acknowledge a different read channel", async () => {
	await withFixture(async ({ backend, receiver, sender, service, gates, requests }) => {
		await service.manage({ sessionId: sender }, { action: "create", topic: "review" });
		await service.manage({ sessionId: receiver }, { action: "subscribe", topic: "review" });
		const gate = deferred();
		gates.set(receiver, gate.promise);
		try {
			await backend.prompt(receiver, "busy manual request");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await service.post({ sessionId: sender }, "work", "read elsewhere", "work-outside-context");
			await service.post({ sessionId: sender }, "review", "still unread", "review-unread");
			await service.read({ sessionId: receiver }, { topic: "work" }, "outside-context");
			await backend.prompt(receiver, "queued human request");
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(3));
			const received = requests.filter((request) => request.id === receiver);
			expect(JSON.stringify(received[1]?.context)).toContain("review");
			expect(JSON.stringify(received[2]?.context)).toContain("频道 work");
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
});

test("new post wakes idle subscriber, not sender, and replay does not wake again", async () => {
	await withFixture(async ({ service, receiver, sender, requests }) => {
		await service.post({ sessionId: sender }, "work", "hello", "same-key");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		expect(requests.filter((r) => r.id === sender)).toHaveLength(0);
		expect(JSON.stringify(requests[0].context)).not.toContain("hello");
		await service.post({ sessionId: sender }, "work", "hello", "same-key");
		// A new genuine post proves delivery has advanced past the replay.
		await service.post({ sessionId: sender }, "work", "next", "next-key");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
	});
}, 30000);

test("closed subscriber reopens in background with its persisted permission and no UI acknowledgement", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests }) => {
		await backend.setSessionPermissionMode(receiver, "fullAccess");
		await backend.closeSession(receiver);
		await service.post({ sessionId: sender }, "work", "background", "background");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		expect(backend.getSessionPermissionMode(receiver)).toBe("fullAccess");
		expect(backend.getSessionBaseline(receiver)).toBeDefined();
	});
}, 30000);

test("message after the final request is delivered after the busy run settles", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests, gates }) => {
		const gate = deferred();
		gates.set(receiver, gate.promise);
		try {
			await backend.prompt(receiver, "busy");
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
			await service.post({ sessionId: sender }, "work", "late", "late");
			expect(requests.filter((r) => r.id === receiver)).toHaveLength(1);
			gates.delete(receiver);
			gate.release();
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
		} finally {
			gates.delete(receiver);
			gate.release();
		}
	});
}, 30000);

test("a held SDK idle lease defers a notification until release without another post", async () => {
	await withFixture(async ({ service, receiver, sender, requests, sessions }) => {
		const session = sessions.get(receiver);
		if (!session) throw new Error("missing session");
		const lease = session.tryAcquireIdleLease();
		if (!lease) throw new Error("session not idle");
		const original = session.tryAcquireIdleLease.bind(session);
		const spy = vi.spyOn(session, "tryAcquireIdleLease").mockImplementation((options) => {
			const result = original(options);
			return result;
		});
		try {
			await service.post({ sessionId: sender }, "work", "held", "lease-held");
			await vi.waitFor(() => expect(spy).toHaveBeenCalled());
			expect(requests.filter((r) => r.id === receiver)).toHaveLength(0);
			lease.release();
			await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1), {
				timeout: 3000,
			});
		} finally {
			lease.release();
			spy.mockRestore();
		}
	});
}, 30000);

test("stop survives close and manual prompt resumes without replaying stopped notifications", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests, file }) => {
		await backend.abort(receiver);
		await backend.closeSession(receiver);
		await service.post({ sessionId: sender }, "work", "while stopped", "stopped");
		await backend.openSession(file);
		await backend.prompt(receiver, "resume manually");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		await service.post({ sessionId: sender }, "work", "after resume", "resumed");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
	});
}, 30000);

test("manual model failure does not pause, but final automatic model failure does", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests, errors }) => {
		errors.add(receiver);
		await backend.prompt(receiver, "manual failure");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		expect(backend.getSessionBaseline(receiver).channelWakePause).toBeNull();
		await service.post({ sessionId: sender }, "work", "auto fails", "auto-fail");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		await vi.waitFor(() =>
			expect(backend.getSessionBaseline(receiver).channelWakePause?.reason).toBe("failed"),
		);
		errors.delete(receiver);
		await service.post({ sessionId: sender }, "work", "paused", "paused");
		await backend.prompt(receiver, "manual recovery");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(3));
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		await service.post({ sessionId: sender }, "work", "after recovery", "recovered");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(4));
	});
}, 30000);

test("cold wake honors the normal default trust policy without an explicit saved decision", async () => {
	await withFixture(async ({ backend, receiver, sender, service, requests }) => {
		new ProjectTrustStore(fixture.agent).set(fixture.root, null);
		const settingsFile = join(fixture.agent, "settings.json");
		const settings = JSON.parse(readFileSync(settingsFile, "utf8"));
		writeFileSync(settingsFile, JSON.stringify({ ...settings, defaultProjectTrust: "always" }));
		await backend.closeSession(receiver);
		await service.post({ sessionId: sender }, "work", "default trust permits this", "cold-default-trust");
		await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
		expect(backend.getSessionBaseline(receiver).channelWakePause).toBeNull();
	});
});

test("control cleanup failure leaves history intact and deletion can be retried", async () => {
	await withFixture(async ({ backend, receiver, file }) => {
		await backend.setSessionPermissionMode(receiver, "fullAccess");
		const spy = vi
			.spyOn(SessionControlStore.prototype, "remove")
			.mockRejectedValueOnce(new Error("control cleanup unavailable"));
		try {
			await expect(backend.deleteSession(receiver, file)).rejects.toThrow("control cleanup unavailable");
			expect(existsSync(file)).toBe(true);
		} finally {
			spy.mockRestore();
		}
		await backend.deleteSession(receiver, file);
		expect(existsSync(file)).toBe(false);
		expect((await new SessionControlStore(fixture.agent).read(receiver)).permissionMode).toBe("default");
	});
});

test("delete recovery clears controls before completing its durable channel fence", async () => {
	await withFixture(async ({ backend, receiver, file, service, restart }) => {
		await backend.setSessionPermissionMode(receiver, "fullAccess");
		await backend.closeSession(receiver);
		await service.prepareMaintenance(receiver, "interrupted-delete", "delete", file);
		rmSync(file);
		const next = await restart();
		await (
			next as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(fixture.root, fixture.root);
		expect((await new SessionControlStore(fixture.agent).read(receiver)).permissionMode).toBe("default");
	});
});

test("a previous background instance cannot strand the replacement cleanup", async () => {
	await withFixture(async ({ backend, receiver, sender, service, requests }) => {
		await backend.closeSession(receiver);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await service.post({ sessionId: sender }, "work", "first incarnation", "background-first");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().find((item) => item.meta.sessionId === receiver)?.streaming).toBe(
					false,
				),
			);
			await service.notificationMembership(receiver);
			await backend.closeSession(receiver);
			await service.post({ sessionId: sender }, "work", "replacement incarnation", "background-second");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(2));
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().find((item) => item.meta.sessionId === receiver)?.streaming).toBe(
					false,
				),
			);
			await service.notificationMembership(receiver);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().some((item) => item.meta.sessionId === receiver)).toBe(false),
			);
		} finally {
			vi.useRealTimers();
		}
	});
}, 30_000);

test("background cleanup retries a temporary close failure", async () => {
	await withFixture(async ({ backend, receiver, sender, service, requests }) => {
		await backend.closeSession(receiver);
		vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
		try {
			await service.post({ sessionId: sender }, "work", "temporary cleanup failure", "background-retry");
			await vi.waitFor(() => expect(requests.filter((request) => request.id === receiver)).toHaveLength(1));
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().find((item) => item.meta.sessionId === receiver)?.streaming).toBe(
					false,
				),
			);
			await service.notificationMembership(receiver);
			vi.spyOn(backend, "closeSession").mockRejectedValueOnce(new Error("temporary close failure"));
			await vi.advanceTimersByTimeAsync(30_000);
			expect(backend.getLoadedSessions().some((item) => item.meta.sessionId === receiver)).toBe(true);
			await vi.advanceTimersByTimeAsync(30_000);
			await vi.waitFor(() =>
				expect(backend.getLoadedSessions().some((item) => item.meta.sessionId === receiver)).toBe(false),
			);
		} finally {
			vi.useRealTimers();
		}
	});
}, 30_000);

test.each([false, true])("missing project stops automatic execution (cold=%s)", async (cold) => {
	await withFixture(async ({ backend, receiver, sender, service, requests, file }) => {
		if (cold) await backend.closeSession(receiver);
		rmSync(fixture.root, { recursive: true, force: true });
		await service.post({ sessionId: sender }, "work", "project disappeared", `missing-project-${cold}`);
		await vi.waitFor(async () =>
			expect((await new SessionControlStore(fixture.agent).read(receiver, file)).pause?.reason).toBe(
				"unavailable",
			),
		);
		expect(requests.filter((request) => request.id === receiver)).toHaveLength(0);
		expect(existsSync(fixture.root)).toBe(false);
	});
});

test.each([false, true])(
	"trusted channel root cannot override a denied session cwd (cold=%s)",
	async (cold) => {
		await withFixture(
			async ({ backend, receiver, sender, service, file, requests }) => {
				const cwd = backend.getSessionBaseline(receiver).meta.cwd;
				new ProjectTrustStore(fixture.agent).set(cwd, false);
				expect(new ProjectTrustStore(fixture.agent).get(fixture.root)).toBe(true);
				if (cold) await backend.closeSession(receiver);
				await service.post(
					{ sessionId: sender },
					"work",
					"denied actual working directory",
					`denied-cwd-${cold}`,
				);
				await vi.waitFor(async () =>
					expect((await new SessionControlStore(fixture.agent).read(receiver, file)).pause?.reason).toBe(
						"unavailable",
					),
				);
				expect(requests.filter((request) => request.id === receiver)).toHaveLength(0);
			},
			{ nestedCwd: true },
		);
	},
);

test.each([
	[false, false],
	[false, true],
	[true, false],
	[true, true],
])(
	"directory changes during eligibility cannot reach SDK execution (cold=%s replace=%s)",
	async (cold, replace) => {
		await withFixture(async ({ backend, receiver, sender, service, requests, file }) => {
			if (cold) await backend.closeSession(receiver);
			const entered = deferred(),
				release = deferred();
			const original = service.notificationMembership.bind(service);
			const spy = vi.spyOn(service, "notificationMembership").mockImplementationOnce(async (id) => {
				const members = await original(id);
				entered.release();
				await release.promise;
				return members;
			});
			try {
				await service.post(
					{ sessionId: sender },
					"work",
					"directory changes while checking eligibility",
					`directory-race-${cold}-${replace}`,
				);
				await entered.promise;
				renameSync(fixture.root, `${fixture.root}-previous`);
				if (replace) mkdirSync(fixture.root);
				release.release();
				await vi.waitFor(async () =>
					expect((await new SessionControlStore(fixture.agent).read(receiver, file)).pause?.reason).toBe(
						"unavailable",
					),
				);
				expect(requests.filter((request) => request.id === receiver)).toHaveLength(0);
				if (cold)
					expect(backend.getLoadedSessions().some((item) => item.meta.sessionId === receiver)).toBe(false);
			} finally {
				release.release();
				spy.mockRestore();
			}
		});
	},
);

test("default cold session is found by SDK without a control file", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests, file }) => {
		expect(existsSync(join(fixture.agent, "session-controls.json"))).toBe(false);
		expect(SessionManager.findById(fixture.root, receiver)).toBe(file);
		await backend.closeSession(receiver);
		await service.post({ sessionId: sender }, "work", "cold", "cold-default");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		expect(backend.getSessionPermissionMode(receiver)).toBe("default");
	});
}, 30000);

test("missing cold history persists unavailable without creating a replacement", async () => {
	await withFixture(async ({ backend, service, receiver, sender, file, restart }) => {
		await backend.closeSession(receiver);
		rmSync(file);
		await service.post({ sessionId: sender }, "work", "missing", "missing");
		const controls = new SessionControlStore(fixture.agent);
		await vi.waitFor(async () => expect((await controls.read(receiver)).pause?.reason).toBe("unavailable"));
		expect(existsSync(file)).toBe(false);
		expect(SessionManager.findById(fixture.root, receiver)).toBeUndefined();
		await restart();
		expect((await new SessionControlStore(fixture.agent).read(receiver)).pause?.reason).toBe("unavailable");
	});
}, 30000);

test("stopped state survives restart and rejected preflight until an accepted manual prompt", async () => {
	await withFixture(async ({ backend, receiver, sender, requests, file, restart, sessions }) => {
		await backend.abort(receiver);
		const next = await restart();
		const service = await (
			next as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(fixture.root, fixture.root);
		await service.post({ sessionId: sender }, "work", "stopped", "stopped-restart");
		await next.openSession(file);
		expect(next.getSessionBaseline(receiver).channelWakePause?.reason).toBe("stopped");
		const session = sessions.get(receiver);
		if (!session) throw new Error("missing session");
		session.agent.state.model = undefined;
		await expect(next.prompt(receiver, "rejected")).rejects.toThrow();
		expect(next.getSessionBaseline(receiver).channelWakePause?.reason).toBe("stopped");
		session.agent.state.model = model;
		await next.prompt(receiver, "accepted");
		expect(next.getSessionBaseline(receiver).channelWakePause).toBeNull();
		await vi.waitFor(() =>
			expect(next.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		expect(requests.filter((r) => r.id === receiver)).toHaveLength(1);
		await service.post({ sessionId: sender }, "work", "resumed", "restart-resumed");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(2));
	});
}, 30000);

test("restart does not replay unread, but a new post wakes the subscriber", async () => {
	await withFixture(async ({ backend, service, receiver, sender, requests, nextRequest, restart }) => {
		await backend.abort(receiver);
		await service.post({ sessionId: sender }, "work", "old", "old");
		await backend.prompt(receiver, "resume");
		await vi.waitFor(() => expect(requests.filter((r) => r.id === receiver)).toHaveLength(1));
		await vi.waitFor(() =>
			expect(backend.getLoadedSessions().find((s) => s.meta.sessionId === receiver)?.streaming).toBe(false),
		);
		requests.length = 0;
		const next = await restart();
		const nextService = await (
			next as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(fixture.root, fixture.root);
		expect(requests).toHaveLength(0);
		// The cold catalog and SDK session may take longer than a polling assertion's default timeout.
		const wake = nextRequest(receiver);
		await nextService.post({ sessionId: sender }, "work", "new", "new");
		await wake;
		expect(requests.filter((r) => r.id === receiver)).toHaveLength(1);
	});
}, 30000);
