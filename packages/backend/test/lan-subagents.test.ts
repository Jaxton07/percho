import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { dirname, join, resolve } from "node:path";
import {
	emptyTranscript,
	type LanSubagentInspection,
	type LanSubagentReference,
	type SessionMeta,
	type SubagentRunData,
	UI_RESULT_CUSTOM_TYPE,
} from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";
import { LanConfigService } from "../src/lan/config";
import { type LanObserverBackend, LanObserverServer } from "../src/lan/server";
import { LanSubagentSource } from "../src/lan/subagent-source";
import { callReply, isParentReport, lastUser, latch, textReply, workflow } from "./helpers/subagent-workflow";

const shutdown: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const stop of shutdown.splice(0).reverse()) await stop();
});
const timestamp = "2026-12-01T00:00:00.000Z";

async function makeFixture() {
	const sandbox = resolve(import.meta.dirname, "../../../.local/tmp/lan-web-implementation/subagent-tests");
	await mkdir(sandbox, { recursive: true });
	const dir = await realpath(await mkdtemp(join(sandbox, "instance-")));
	shutdown.push(() => rm(dir, { recursive: true, force: true }));
	const childRoot = join(dir, "sessions-subagents");
	const cwd = join(dir, "project");
	const meta = (id: string, sessionFile: string): SessionMeta => ({
		sessionId: id,
		sessionFile,
		cwd,
		active: false,
		createdAt: 1,
		messageCount: 1,
	});
	const parent = meta("parent", join(dir, "sessions", "parent.jsonl"));
	const other = meta("other", join(dir, "sessions", "other.jsonl"));
	const child = { ...meta("internal-child", join(childRoot, "child.jsonl")), readOnly: true };
	const sibling = { ...meta("other-child", join(childRoot, "other.jsonl")), readOnly: true };
	const file = async (m: SessionMeta, entries: unknown[] = []) => {
		await mkdir(dirname(m.sessionFile!), { recursive: true });
		await writeFile(
			m.sessionFile!,
			[{ type: "session", id: m.sessionId, version: 3, timestamp, cwd }, ...entries]
				.map((entry) => JSON.stringify(entry))
				.join("\n") + "\n",
		);
	};
	const result: SubagentRunData = {
		shortId: "A1",
		round: 1,
		parentSessionId: parent.sessionId,
		childSessionId: child.sessionId,
		sessionFile: child.sessionFile,
		artifactsDir: join(dir, "private-artifacts"),
		agent: "worker",
		status: "running",
	};
	const siblingResult = {
		...result,
		shortId: "A2",
		childSessionId: sibling.sessionId,
		sessionFile: sibling.sessionFile,
		status: "done" as const,
	};
	let runs: SubagentRunData[] = [result, siblingResult, { shortId: "A3", status: "queued", agent: "worker" }];
	const entry = (id: string, parentId: string | null, message: object) => ({
		type: "message",
		id,
		parentId,
		timestamp,
		message,
	});
	const persistParent = async () =>
		file(parent, [
			entry("tool-source", null, {
				role: "assistant",
				content: [{ type: "toolCall", id: "delegate", name: "subagent", arguments: {} }],
			}),
			{
				type: "custom",
				customType: UI_RESULT_CUSTOM_TYPE,
				id: "facts",
				parentId: "tool-source",
				timestamp,
				data: {
					version: 1,
					sourceEntryId: "tool-source",
					rootToolCallId: "delegate",
					toolCallId: "delegate",
					order: 0,
					timestamp: 1,
					payload: { kind: "subagent", runs },
				},
			},
		]);
	await persistParent();
	await file(other);
	await file(child, [
		entry("child-user", null, {
			role: "user",
			timestamp: 1,
			content: `Final child result ${child.sessionFile} ${child.sessionId}`,
		}),
	]);
	await file(sibling, [
		entry("sibling-user", null, { role: "user", timestamp: 1, content: "Other child only" }),
	]);
	let parentLoaded = true;
	let parentReadable = true;
	let owner = parent.sessionId;
	let sequence = 1;
	let streamText = "Streaming first";
	const source = new LanSubagentSource({
		root: () => childRoot,
		liveParent: (m) => (m.sessionId === parent.sessionId && parentLoaded ? runs : undefined),
		liveChild: (id) =>
			result.status === "running" && id === child.sessionId
				? {
						parentSessionId: owner,
						source: {
							sessionId: child.sessionId,
							sessionFile: child.sessionFile,
							sessionManager: { getCwd: () => cwd },
						} as never,
						sequence,
						snapshot: () => ({
							...emptyTranscript(),
							agentActive: true,
							messages: [
								{
									id: "transient",
									kind: "assistant",
									text: streamText,
									timestamp: 1,
									thinking: "private-thinking",
									tools: [
										{
											key: "tool",
											id: "real-tool-id",
											args: "private-args",
											output: "private-result",
											name: "read",
											state: "running",
										},
									],
								},
							],
						}),
					}
				: undefined,
	});
	const prompt = vi.fn(async () => {});
	const config = new LanConfigService(join(dir, "lan-observer.json"));
	const token = Buffer.from("test-token-1").toString("base64url");
	const lease = createServer();
	await new Promise<void>((resolve) => lease.listen(0, "127.0.0.1", resolve));
	const { port } = lease.address() as { port: number };
	await config.save({ enabled: true, port, token, remoteControl: false });
	await new Promise<void>((resolve) => lease.close(() => resolve()));
	const backend: LanObserverBackend = {
		lanSubagentSource: source,
		verifySessionCatalog: async (refs) =>
			refs.map((reference) => {
				const present = [parentReadable && parent, other, child, sibling].find(
					(m) => m && m.sessionId === reference.sessionId,
				);
				return present ? { reference, status: "present", meta: present } : { reference, status: "missing" };
			}),
		querySessionCatalog: async () => ({
			sessions: [parent, other],
			revision: "1",
			complete: true,
			errors: 0,
		}),
		getLoadedSessions: () => [],
		listActiveSessionRuntime: () => [],
		getPendingPermissionRequests: () => [],
		getSessionMessages: async () => [],
		peekSessionMessages: async () => [],
		getTodos: async () => [],
		getStats: async () => ({ inputTokens: 0, outputTokens: 0, cost: 0 }),
		checkSessionWritable: (id) => (id === child.sessionId ? "read_only" : "not_found"),
		prompt,
		abort: async () => {},
		respondPermission: () => {},
		onEvent: () => () => {},
		onPermissionRequest: () => () => {},
		onPermissionResolved: () => () => {},
	};
	const server = new LanObserverServer(backend, config, { pageHtml: "" });
	shutdown.push(() => server.stop());
	await server.start();
	const request = (path: string, init?: RequestInit) =>
		fetch(`http://127.0.0.1:${server.status().port}${path}`, {
			...init,
			headers: { Authorization: `Bearer ${token}` },
		});
	const path = (p = parent.sessionId) => `/api/sessions/${p}/subagents`;
	const stream = (ref: LanSubagentReference, p?: string) => `${path(p)}/${ref.shortId}/${ref.ref}/stream`;
	const references = async (): Promise<LanSubagentReference[]> =>
		((await (await request(path())).json()) as { refs: LanSubagentReference[] }).refs;
	return {
		request,
		path,
		stream,
		references,
		prompt,
		child,
		result,
		sibling,
		config,
		token,
		persistParent,
		unload: () => {
			parentLoaded = false;
		},
		finish: () => {
			result.status = "done";
		},
		removeRelationship: () => {
			runs = runs.filter((run) => run !== result);
		},
		revokeParent: () => {
			parentReadable = false;
		},
		update: (s: string) => {
			streamText = s;
			sequence++;
		},
		stallBeforePublishing: (operation: "list" | "inspect", ready: () => void, gate: Promise<void>) => {
			if (operation === "list") {
				const list = source.list.bind(source);
				vi.spyOn(source, "list").mockImplementationOnce(async (...args) => {
					const refs = await list(...args);
					ready();
					await gate;
					return refs;
				});
			} else {
				const inspect = source.inspect.bind(source);
				vi.spyOn(source, "inspect").mockImplementationOnce(async (...args) => {
					const sample = await inspect(...args);
					ready();
					await gate;
					return sample;
				});
			}
		},
		wrongOwner: () => {
			owner = other.sessionId;
		},
	};
}

async function frames(response: Response) {
	expect(response.status).toBe(200);
	const reader = response.body!.getReader();
	const decoder = new TextDecoder();
	let text = "";
	return {
		close: () => reader.cancel(),
		async next() {
			while (true) {
				const end = text.indexOf("\n\n");
				if (end >= 0) {
					const [event, data] = text.slice(0, end).split("\n");
					text = text.slice(end + 2);
					if (event === "event: ping") continue;
					return { event, data: JSON.parse(data!.slice(6)), raw: data! };
				}
				const next = await reader.read();
				if (next.done) throw Error("Unexpected end of inspection stream");
				text += decoder.decode(next.value, { stream: true });
			}
		},
	};
}

it("authenticates terminal ownership from the unloaded parent branch without exposing child identifiers or allowing writes", async () => {
	const f = await makeFixture();
	f.finish();
	await f.persistParent();
	f.unload();
	const refs = await f.references();
	expect(refs.map((ref) => ref.shortId)).toEqual(["A1", "A2"]);
	expect(JSON.stringify(refs)).not.toContain(f.child.sessionId);
	const first = refs[0]!;
	expect((await f.request(f.stream(first, "other"))).status).toBe(404);
	expect((await f.request(f.stream({ ...first, shortId: "A2" }))).status).toBe(404);
	const sse = await frames(await f.request(f.stream(first)));
	const opening = await sse.next();
	expect(opening.data as LanSubagentInspection).toMatchObject({
		ref: first.ref,
		status: "done",
		state: { messages: [{ text: "Final child result [redacted] [redacted]" }] },
	});
	expect(opening.raw).not.toContain(f.child.sessionFile);
	await sse.close();
	await f.config.save({
		enabled: true,
		port: (await f.config.load()).port,
		token: f.token,
		remoteControl: true,
	});
	const post = { method: "POST", body: JSON.stringify({ text: "not allowed" }) };
	for (const id of [first.ref, f.child.sessionId]) {
		expect([403, 404]).toContain((await f.request(`/api/sessions/${id}/prompt`, post)).status);
		expect([403, 404]).toContain((await f.request(`/api/sessions/${id}/abort`, post)).status);
		expect((await f.request(`/api/sessions/${id}/transcript`)).status).toBe(404);
	}
	const submitted = await f.request(`/api/sessions/${f.child.sessionId}/prompt`, {
		...post,
		body: JSON.stringify({ text: "not allowed", submissionId: "a".repeat(32) }),
	});
	expect(await submitted.json()).toMatchObject({ state: "rejected" });
	expect(f.prompt).not.toHaveBeenCalled();
	f.revokeParent();
	expect((await f.request(f.path())).status).toBe(404);
	expect((await f.request(f.stream(first))).status).toBe(404);
});

it("attaches an early live baseline, reconnects to the same child, reaches terminal and invalidates a removed relationship", async () => {
	const f = await makeFixture();
	const [first, second] = await f.references();
	expect(first).toBeDefined();
	f.update("Early update before stream headers");
	const a = await frames(await f.request(f.stream(first!)));
	const initial = await a.next();
	expect(initial.raw).toContain("Early update");
	expect(initial.raw).not.toMatch(/private-args|private-thinking|private-result|real-tool-id/);
	f.update("New live update");
	expect((await a.next()).raw).toContain("New live update");
	await a.close();
	const b = await frames(await f.request(f.stream(second!)));
	expect((await b.next()).raw).toContain("Other child only");
	await b.close();
	const resumed = await frames(await f.request(f.stream(first!)));
	expect((await resumed.next()).raw).toContain("New live update");
	f.finish();
	expect((await resumed.next()).data).toMatchObject({ status: "done" });
	f.removeRelationship();
	expect(await resumed.next()).toMatchObject({ event: "event: invalid", data: "missing" });
	await resumed.close();
	expect((await f.request(f.stream(first!))).status).toBe(404);
});

it("does not mint refs for a runner owned by another parent", async () => {
	const f = await makeFixture();
	const [first] = await f.references();
	f.wrongOwner();
	expect((await f.references()).map((ref) => ref.shortId)).toEqual(["A2"]);
	expect((await f.request(f.stream(first!))).status).toBe(404);
});

it.each(["list", "inspect"] as const)(
	"rechecks the parent after awaiting the %s projection",
	async (operation) => {
		const f = await makeFixture();
		const [ref] = await f.references();
		if (!ref) throw new Error("Fixture reference missing");
		const ready = latch();
		const release = latch();
		f.stallBeforePublishing(operation, ready.resolve, release.promise);
		const pending = f.request(operation === "list" ? f.path() : f.stream(ref));
		try {
			await ready.promise;
			f.revokeParent();
		} finally {
			release.resolve();
		}
		expect((await pending).status).toBe(404);
	},
);

it("borrows the real Pi runner and then its saved transcript without registering a child view", async () => {
	const requested = latch();
	const release = latch();
	const app = await workflow(async (context) => {
		if (lastUser(context).includes("LAN_CHILD_FIXTURE")) {
			if (!context.messages.some((m) => m.role === "toolResult"))
				return callReply("read", { path: "fixture.txt" });
			requested.resolve();
			await release.promise;
			return textReply("Completed delegated fixture");
		}
		return context.messages.some((m) => m.role === "toolResult" || isParentReport(m))
			? textReply("Parent idle")
			: callReply("subagent", { title: "Check LAN inspection", task: "LAN_CHILD_FIXTURE" });
	});
	try {
		await writeFile(join(app.cwd, "fixture.txt"), "This tool result is not an inspection field");
		const parent = await app.create();
		await app.run(parent.sessionId, "Check the delegation transcript");
		await requested.promise;
		let verified: SessionMeta | undefined;
		await expect
			.poll(async () => {
				const [target] = await app.backend.verifySessionCatalog([{ sessionId: parent.sessionId }]);
				verified = target?.status === "present" ? target.meta : undefined;
				return verified?.sessionId;
			})
			.toBe(parent.sessionId);
		const meta = verified;
		if (!meta) throw Error("fixture parent not readable");
		const source = app.backend.lanSubagentSource;
		const [ref] = await source.list(meta);
		if (!ref) throw Error("fixture child not readable");
		expect(ref.shortId).toBe("A1");
		const running = (await source.inspect(meta, ref))?.inspection;
		expect(running?.status).toBe("running");
		expect(JSON.stringify(running?.state.messages)).toContain("LAN_CHILD_FIXTURE");
		expect(JSON.stringify(running)).not.toContain("This tool result");
		expect(app.backend.getLoadedSessions().map(({ meta }) => meta.sessionId)).toEqual([parent.sessionId]);
		release.resolve();
		await expect.poll(async () => (await source.inspect(meta, ref))?.inspection?.status).toBe("done");
		const done = (await source.inspect(meta, ref))?.inspection;
		expect(JSON.stringify(done?.state.messages)).toContain("Completed delegated fixture");
		expect(app.backend.getLoadedSessions().map(({ meta }) => meta.sessionId)).toEqual([parent.sessionId]);
	} finally {
		release.resolve();
		await app.close();
	}
});
