import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { ChannelService } from "../src/tools/channels/service";

// Exercise the public observation boundary against the backend's real shared worker.
test("observes the latest channel messages without advancing subscriber read state", async () => {
	const base = resolve(
		process.cwd().endsWith("packages/backend")
			? "../../.local/tmp/channel-observation"
			: ".local/tmp/channel-observation",
	);
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	const agent = join(dir, "agent");
	const root = join(dir, "project");
	mkdirSync(agent);
	mkdirSync(root);
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = dir;
	const backend = new PiBackend({ permissionGates: false });
	try {
		expect(await backend.getChannelDirectory()).toEqual({ databaseId: null, channels: [] });
		expect(existsSync(join(agent, "channels"))).toBe(false);
		const service = await (
			backend as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(root, root);
		const actor = { sessionId: "observer-fixture" };
		await service.manage(actor, { action: "create", topic: "work" });
		await service.manage({ sessionId: "sender" }, { action: "subscribe", topic: "work" });
		await service.post({ sessionId: "sender" }, "work", "first", "post-1");
		await service.post({ sessionId: "sender" }, "work", "second", "post-2");
		const before = await service.snapshot(actor.sessionId);
		backend.setChannelWatchEnabled(false);
		expect(backend.getChannelWatchConfig()).toEqual({ enabled: false });
		const directory = await backend.getChannelDirectory({});
		expect(directory.databaseId).toEqual(expect.any(String));
		const databaseId = directory.databaseId as string;
		expect(directory.channels).toEqual([
			expect.objectContaining({ projectRoot: root, topic: "work", subscriberCount: 2 }),
		]);
		const target = { databaseId, projectRoot: root, topic: "work" };
		await service.manage({ sessionId: "human-fixture" }, { action: "create", topic: "human-test" });
		backend.setChannelWatchEnabled(true);
		(backend as unknown as { trustStore: { set(path: string, decision: boolean): void } }).trustStore.set(
			root,
			true,
		);
		const request = { ...target, topic: "human-test", requestId: "human-1", body: "hello from human" };
		const posted = await backend.postChannelMessage(request);
		expect("message" in posted && posted.message).toMatchObject({
			authorKind: "human",
			body: "hello from human",
			handle: null,
		});
		await service.manage({ sessionId: "human-fixture" }, { action: "unsubscribe", topic: "human-test" });
		const trustStore = (backend as unknown as { trustStore: { set(path: string, decision: boolean): void } })
			.trustStore;
		trustStore.set(root, false);
		expect(await backend.postChannelMessage({ ...request, requestId: "denied" })).toMatchObject({
			rejected: true,
			requestId: "denied",
			reason: "trust_required",
		});
		expect(await backend.postChannelMessage(request)).toEqual(posted);
		backend.setChannelWatchEnabled(false);
		expect(await backend.postChannelMessage(request)).toEqual(posted);
		await expect(backend.postChannelMessage({ ...request, body: "different" })).rejects.toThrow();
		expect(await backend.postChannelMessage({ ...request, requestId: "human-2" })).toMatchObject({
			rejected: true,
			requestId: "human-2",
			reason: "watch_disabled",
		});
		rmSync(root, { recursive: true });
		expect(await backend.postChannelMessage(request)).toEqual(posted);
		await expect(backend.getChannelHistory({ ...target, databaseId: "wrong" })).rejects.toThrow();
		await expect(
			backend.getChannelHistory({ ...target, projectRoot: join(root, "other") }),
		).rejects.toThrow();
		await expect(backend.getChannelHistory({ ...target, topic: "missing" })).rejects.toThrow();
		const page = await backend.getChannelHistory({
			databaseId,
			projectRoot: root,
			topic: "work",
			limit: 1,
		});
		expect(page.messages).toEqual([
			expect.objectContaining({ body: "second", id: expect.any(String), handle: "S02" }),
		]);
		expect(page.hasMore).toBe(true);
		expect(await service.snapshot(actor.sessionId)).toEqual(before);
	} finally {
		await backend.shutdown();
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);

test("human post rejects cancelled trust and directory replacement while asking", async () => {
	const base = resolve(
		process.cwd().endsWith("packages/backend")
			? "../../.local/tmp/channel-human-trust"
			: ".local/tmp/channel-human-trust",
	);
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	const agent = join(dir, "agent");
	const root = join(dir, "project");
	mkdirSync(agent);
	mkdirSync(join(root, ".pi"), { recursive: true });
	writeFileSync(join(root, ".pi", "settings.json"), "{}");
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = dir;
	const backend = new PiBackend({ permissionGates: false });
	try {
		const service = await (
			backend as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(root, root);
		await service.manage({ sessionId: "subscriber" }, { action: "create", topic: "work" });
		const databaseId = (await backend.getChannelDirectory()).databaseId as string;
		const request = {
			databaseId,
			projectRoot: root,
			topic: "work",
			requestId: "trust-cancel",
			body: "hello",
		};
		const cancel = backend.onTrustRequest(({ id }) => backend.respondTrust(id, -1));
		expect(await backend.postChannelMessage(request)).toMatchObject({
			rejected: true,
			requestId: request.requestId,
			reason: "trust_required",
		});
		cancel();
		const replace = backend.onTrustRequest(({ id }) => {
			renameSync(root, `${root}-old`);
			mkdirSync(root);
			backend.respondTrust(id, 0);
		});
		expect(await backend.postChannelMessage({ ...request, requestId: "replaced" })).toMatchObject({
			rejected: true,
			requestId: "replaced",
			reason: "directory_changed",
		});
		replace();
		expect((await backend.getChannelHistory(request)).messages).toEqual([]);
	} finally {
		await backend.shutdown();
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);
