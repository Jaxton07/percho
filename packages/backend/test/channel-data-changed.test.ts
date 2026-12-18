import { existsSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ChannelDataChange } from "@percho/shared";
import { expect, test } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { ChannelService } from "../src/tools/channels/service";

test("committed worker changes reach the public subscription before calls resolve", async () => {
	const base = resolve("../../.local/tmp/channel-data-changed");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	const agent = join(dir, "agent");
	const root = join(dir, "project");
	mkdirSync(agent);
	mkdirSync(root);
	const oldAgent = process.env.PI_CODING_AGENT_DIR;
	const oldHome = process.env.HOME;
	process.env.PI_CODING_AGENT_DIR = agent;
	process.env.HOME = dir;
	const backend = new PiBackend({ permissionGates: false });
	const events: ChannelDataChange[] = [];
	backend.onChannelDataChanged((event) => events.push(event));
	try {
		backend.setChannelWatchEnabled(false);
		expect(events).toEqual([{ databaseId: null, kind: "availability" }]);
		expect(existsSync(join(agent, "channels"))).toBe(false);
		const service = await (
			backend as unknown as { channelService(cwd: string, root: string): Promise<ChannelService> }
		).channelService(root, root);
		const actor = { sessionId: "one" };
		await service.manage(actor, { action: "create", topic: "work" });
		const databaseId = events[1]?.databaseId as string;
		expect(events[1]).toEqual({ databaseId, projectRoot: root, kind: "directory" });
		await service.manage(actor, { action: "subscribe", topic: "work" });
		await backend.getChannelDirectory({});
		await service.post(actor, "work", "hello", "call");
		expect(events[2]).toEqual({ databaseId, projectRoot: root, topic: "work", kind: "messages" });
		await service.post(actor, "work", "hello", "call");
		await backend.getChannelHistory({ databaseId, projectRoot: root, topic: "work" });
		expect(events).toHaveLength(3);
		const off = backend.onChannelDataChanged(() => {
			throw new Error("sink failed");
		});
		const observed: number[] = [];
		await Promise.all([
			service.post(actor, "work", "second", "call-2").then(() => observed.push(events.length)),
			service.post(actor, "work", "third", "call-3").then(() => observed.push(events.length)),
		]);
		off();
		expect(observed).toEqual([4, 5]);
		expect(events.slice(3)).toEqual([
			{ databaseId, projectRoot: root, topic: "work", kind: "messages" },
			{ databaseId, projectRoot: root, topic: "work", kind: "messages" },
		]);
		await service.prepareMaintenance("one", "op", "archive", join(root, "session"));
		expect(events[5]).toEqual({ databaseId, projectRoot: root, kind: "directory" });
		await service.completeMaintenance("one", "op", "active");
		expect(events).toHaveLength(6);
		await service.manage(actor, { action: "subscribe", topic: "work" });
		expect(events[6]).toEqual({ databaseId, projectRoot: root, kind: "directory" });
		await service.manage(actor, { action: "unsubscribe", topic: "work" });
		expect(events[7]).toEqual({ databaseId, projectRoot: root, kind: "directory" });
		await service.manage(actor, { action: "unsubscribe", topic: "work" });
		expect(events).toHaveLength(8);
	} finally {
		await backend.shutdown();
		if (oldAgent === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = oldAgent;
		if (oldHome === undefined) delete process.env.HOME;
		else process.env.HOME = oldHome;
		rmSync(dir, { recursive: true, force: true });
	}
}, 30000);
