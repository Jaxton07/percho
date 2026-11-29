import { mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { ChannelDatabaseService, ChannelService } from "../src/tools/channels/service";

test("public confirmation is read-only and post rejections are explicit, without hiding unknown errors", async () => {
	const base = resolve(
		process.cwd().endsWith("packages/backend")
			? "../../.local/tmp/channel-confirm"
			: ".local/tmp/channel-confirm",
	);
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	const root = join(dir, "project");
	const agent = join(dir, "agent");
	mkdirSync(root);
	mkdirSync(agent);
	const previousAgent = process.env.PI_CODING_AGENT_DIR;
	const previousHome = process.env.HOME;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = dir;
	const backend = new PiBackend({ permissionGates: false });
	try {
		const internal = backend as unknown as {
			channelService(cwd: string, root: string): Promise<ChannelService>;
			getChannelDatabase(): ChannelDatabaseService;
			trustStore: { set(path: string, decision: boolean): void };
		};
		const service = await internal.channelService(root, root);
		await service.manage({ sessionId: "subscriber" }, { action: "create", topic: "work" });
		const databaseId = (await backend.getChannelDirectory()).databaseId;
		if (!databaseId) throw new Error("missing database");
		const target = { databaseId, projectRoot: root, topic: "work", requestId: "one" };
		const db = internal.getChannelDatabase();
		const events: unknown[] = [];
		db.subscribePosts((event) => events.push(event));
		expect((await backend.confirmChannelPost(target)).message).toBeNull();
		backend.setChannelWatchEnabled(false);
		expect(await backend.postChannelMessage({ ...target, body: "hello" })).toMatchObject({
			...target,
			rejected: true,
			reason: "watch_disabled",
		});
		expect((await backend.confirmChannelPost(target)).message).toBeNull();
		expect(events).toHaveLength(0);
		backend.setChannelWatchEnabled(true);
		internal.trustStore.set(root, true);
		const result = await backend.postChannelMessage({ ...target, body: "hello" });
		if (!("message" in result)) throw new Error("post rejected");
		expect(events).toHaveLength(1);
		await service.manage({ sessionId: "subscriber" }, { action: "unsubscribe", topic: "work" });
		expect(
			await backend.postChannelMessage({ ...target, requestId: "no-active", body: "hello" }),
		).toMatchObject({ rejected: true, requestId: "no-active", reason: "no_subscribers" });
		expect(await backend.postChannelMessage({ ...target, requestId: "invalid", body: "   " })).toMatchObject({
			rejected: true,
			reason: "invalid_message",
		});
		expect((await backend.confirmChannelPost({ ...target, requestId: "no-active" })).message).toBeNull();
		expect(events).toHaveLength(1);
		const failure = vi.spyOn(db, "postHuman").mockRejectedValueOnce(new Error("worker lost"));
		await expect(
			backend.postChannelMessage({ ...target, requestId: "unknown", body: "hello" }),
		).rejects.toThrow("worker lost");
		failure.mockRestore();
		renameSync(root, `${root}-old`);
		expect(
			await backend.postChannelMessage({ ...target, requestId: "missing", body: "hello" }),
		).toMatchObject({
			rejected: true,
			reason: "directory_unavailable",
		});
		writeFileSync(root, "not a directory");
		expect(await backend.postChannelMessage({ ...target, requestId: "file", body: "hello" })).toMatchObject({
			rejected: true,
			reason: "not_directory",
		});
		rmSync(root);
		backend.setChannelWatchEnabled(false);
		expect(await backend.confirmChannelPost(target)).toEqual(result);
		expect(await backend.postChannelMessage({ ...target, body: "hello" })).toEqual(result);
		await expect(backend.confirmChannelPost({ ...target, databaseId: "wrong" })).rejects.toThrow();
	} finally {
		await backend.shutdown();
		if (previousAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previousAgent;
		if (previousHome === undefined) delete process.env.HOME;
		else process.env.HOME = previousHome;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);
