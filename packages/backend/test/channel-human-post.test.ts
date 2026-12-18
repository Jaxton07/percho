import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, it } from "vitest";
import { ChannelDatabaseService, ChannelService } from "../src/tools/channels/service";

it("persists and deduplicates human posts through the worker, including archived lookup and deletion", async () => {
	mkdirSync(".local/tmp", { recursive: true });
	const root = mkdtempSync(join(process.cwd(), ".local/tmp/human-"));
	const agentDir = join(root, "agent");
	const db = new ChannelDatabaseService({ agentDir });
	const service = new ChannelService({ projectRoot: root, agentDir, database: db });
	try {
		await db.register(root);
		await service.manage({ sessionId: "human" }, { action: "create", topic: "t" });
		const databaseId = (await db.directory({})).databaseId as string;
		const request = { databaseId, projectRoot: root, topic: "t", requestId: "r", body: " hello " };
		const posts: unknown[] = [];
		const changes: unknown[] = [];
		db.subscribePosts((post) => posts.push(post));
		db.subscribeChanges((change) => changes.push(change));
		const secondDb = new ChannelDatabaseService({ agentDir });
		secondDb.subscribePosts((post) => posts.push(post));
		secondDb.subscribeChanges((change) => changes.push(change));
		let first: Awaited<ReturnType<typeof db.postHuman>>;
		let second: Awaited<ReturnType<typeof db.postHuman>>;
		try {
			[first, second] = await Promise.all([db.postHuman(request), secondDb.postHuman(request)]);
		} finally {
			await secondDb.close();
		}
		expect(second).toEqual(first);
		expect(first.message).toMatchObject({ authorKind: "human", handle: null, body: "hello" });
		expect(posts).toHaveLength(1);
		expect(posts[0]).toMatchObject({ recipients: [{ sessionId: "human" }] });
		expect(changes).toHaveLength(1);
		expect((await service.read({ sessionId: "human" }, { topic: "t" }, "read")).messages[0]).toMatchObject({
			isSelf: false,
			body: "hello",
		});
		const other = join(root, "other");
		await db.register(other);
		const otherService = new ChannelService({ projectRoot: other, agentDir, database: db });
		await otherService.manage({ sessionId: "x" }, { action: "create", topic: "t" });
		await expect(db.postHuman({ ...request, projectRoot: other })).rejects.toThrow(/conflict/i);
		await expect(db.lookupHumanPost({ ...request, body: "different" })).rejects.toThrow(/conflict/i);
		await expect(db.lookupHumanPost({ ...request, projectRoot: other })).rejects.toThrow(/conflict/i);
		await expect(db.postHuman({ ...request, actor: { sessionId: "x" } } as typeof request)).rejects.toThrow(
			/invalid/i,
		);
		await expect(db.postHuman({ ...request, databaseId: "wrong" })).rejects.toThrow(/identity/i);
		expect(
			(await db.lookupHumanPost({ databaseId, projectRoot: root, topic: "t", requestId: "missing" })).message,
		).toBeNull();
		await service.manage({ sessionId: "human" }, { action: "unsubscribe", topic: "t" });
		expect((await db.lookupHumanPost(request)).message).toEqual(first.message);
		expect(await db.postHuman(request)).toEqual(first);
		await expect(db.postHuman({ ...request, requestId: "new" })).rejects.toThrow();
		await service.prepareMaintenance("human", "delete", "delete", join(root, "source"));
		await service.completeMaintenance("human", "delete", "deleted");
		expect((await db.lookupHumanPost(request)).message).toEqual(first.message);
		expect((await db.history({ databaseId, projectRoot: root, topic: "t" })).messages).toEqual([
			first.message,
		]);
	} finally {
		await db.close();
		rmSync(root, { recursive: true, force: true });
	}
});
