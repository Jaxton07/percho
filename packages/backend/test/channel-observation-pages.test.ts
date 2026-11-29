import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "vitest";
import { ChannelDatabase } from "../src/tools/channels/database";
import { directory, history } from "../src/tools/channels/observation";

test("observes a real database without creating a missing store and pages fixed ranges", () => {
	const base = resolve("../../.local/tmp/channel-observation-pages");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "case-"));
	const database = new ChannelDatabase({ agentDir: dir });
	try {
		expect(directory(database, {})).toEqual({ databaseId: null, channels: [] });
		const db = database.open(true);
		db.exec(
			"INSERT INTO projects VALUES ('/project'); INSERT INTO topics(project,topic) VALUES ('/project','work'); INSERT INTO members VALUES ('/project','work','s',1,1,0); INSERT INTO participants VALUES ('/project','s','S01'); INSERT INTO messages(project,topic,sender,name,at,body) VALUES ('/project','work','s','Name','now','one'),('/project','work','s','Name','now','two'),('/project','work','s','Name','now','three')",
		);
		const result = directory(database, {});
		expect(result.channels).toEqual([expect.objectContaining({ topic: "work", subscriberCount: 1 })]);
		const target = { databaseId: result.databaseId as string, projectRoot: "/project", topic: "work" };
		const page = history(database, { ...target, limit: 2 });
		expect(page.messages.map((m) => m.body)).toEqual(["two", "three"]);
		expect(page.messages[0]?.handle).toBe("S01");
		expect(page.coveredThrough).toBe("3");
		expect(history(database, { ...target, cursor: page.nextCursor }).messages.map((m) => m.body)).toEqual([
			"one",
		]);
		db.exec(
			"INSERT INTO messages(id,project,topic,sender,name,at,body,author_kind) VALUES (9007199254740993,'/project','work','human','Person','now','four','human'),(9007199254740994,'/project','work','s','Name','now','five','session')",
		);
		const newer = history(database, { ...target, after: "3", limit: 1 });
		expect(newer).toMatchObject({
			upper: "9007199254740994",
			coveredThrough: "9007199254740993",
			direction: "newer",
			hasMore: true,
			messages: [{ id: "9007199254740993", handle: null, body: "four", authorKind: "human" }],
		});
		db.exec(
			"INSERT INTO messages(project,topic,sender,name,at,body) VALUES ('/project','work','s','Name','now','six')",
		);
		const continuation = history(database, { ...target, cursor: newer.nextCursor });
		expect(continuation).toMatchObject({
			upper: "9007199254740994",
			coveredThrough: "9007199254740994",
			hasMore: false,
			messages: [{ id: "9007199254740994" }],
		});
		expect(() => history(database, { ...target, cursor: newer.nextCursor, after: "3" })).toThrow();
		expect(() => history(database, { ...target, databaseId: "wrong" })).toThrow();
		expect(() => history(database, { ...target, projectRoot: "/unknown" })).toThrow();
		db.exec("INSERT INTO fences VALUES ('/project','s','archive','op','source')");
		expect(directory(database, {}).channels).toEqual([]);
		expect(directory(database, { filter: "archived" }).channels).toEqual([
			expect.objectContaining({ archived: true, subscriberCount: 0 }),
		]);
		db.exec("INSERT INTO topics(project,topic) VALUES ('/project','z')");
		const firstDirectory = directory(database, { filter: "all", limit: 1 });
		db.exec("INSERT INTO topics(project,topic) VALUES ('/project','zz')");
		expect(
			directory(database, { filter: "all", cursor: firstDirectory.nextCursor }).channels.map((c) => c.topic),
		).toEqual(["z"]);
		expect(() => directory(database, { filter: "active", cursor: firstDirectory.nextCursor })).toThrow();
		expect(() => history(database, { ...target, cursor: firstDirectory.nextCursor })).toThrow();
	} finally {
		database.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
