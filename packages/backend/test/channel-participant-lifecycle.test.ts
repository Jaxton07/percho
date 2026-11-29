import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join } from "node:path";
import { expect, test } from "vitest";
import { ChannelService } from "../src/tools/channels/service";

test("real worker preserves identities across concurrent subscriptions and lifecycle", async () => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-lifecycle-"));
	const options = { projectRoot: join(dir, "project"), agentDir: dir };
	let service = new ChannelService(options);
	try {
		const owner = { sessionId: "owner" };
		await service.manage(owner, { action: "create", topic: "one" });
		await service.manage(owner, { action: "create", topic: "two" });
		const actor = { sessionId: "actor" };
		const subscriptions = await Promise.all([
			service.manage(actor, { action: "subscribe", topic: "one" }),
			service.manage(actor, { action: "subscribe", topic: "two" }),
		]);
		expect(subscriptions.map((result) => result.self)).toEqual([
			{ sessionId: "actor", handle: "S02" },
			{ sessionId: "actor", handle: "S02" },
		]);
		await service.manage(actor, { action: "unsubscribe", topic: "one" });
		expect((await service.manage(actor, { action: "subscribe", topic: "one" })).self).toEqual(
			subscriptions[0].self,
		);
		await service.close();
		service = new ChannelService(options);
		expect(await service.identity("actor")).toEqual(subscriptions[0].self);
		await service.prepareMaintenance("actor", "delete", "delete", join(dir, "actor.jsonl"));
		await service.completeMaintenance("actor", "delete", "deleted");
		expect((await service.manage({ sessionId: "new" }, { action: "subscribe", topic: "one" })).self).toEqual({
			sessionId: "new",
			handle: "S03",
		});
		for (let number = 4; number <= 100; number++) {
			const sessionId = `session-${number}`;
			const result = await service.manage({ sessionId }, { action: "subscribe", topic: "one" });
			expect(result.self).toEqual({ sessionId, handle: `S${String(number).padStart(2, "0")}` });
		}
	} finally {
		await service.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
