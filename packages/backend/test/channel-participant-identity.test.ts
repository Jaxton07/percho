import {
	accessSync,
	chmodSync,
	constants,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	unlinkSync,
} from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, test, vi } from "vitest";
import { ChannelStore } from "../src/tools/channels/store";

test("does not recreate a v1 database removed between read and migration", () => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-race-"));
	const root = join(dir, "project");
	const store = new ChannelStore({ projectRoot: root, agentDir: dir });
	try {
		store.manage({ sessionId: "one" }, { action: "create", topic: "t" });
		store.close();
		const db = new DatabaseSync(store.databasePath);
		db.exec(
			"DROP TABLE participants; ALTER TABLE messages DROP COLUMN author_kind; UPDATE channel_meta SET version=1",
		);
		db.close();
		const close = DatabaseSync.prototype.close;
		const barrier = vi.spyOn(DatabaseSync.prototype, "close").mockImplementation(function (
			this: DatabaseSync,
		) {
			close.call(this);
			unlinkSync(store.databasePath);
			barrier.mockRestore();
		});
		try {
			expect(() => store.identity("one")).toThrow("Channel database missing");
			expect(existsSync(store.databasePath)).toBe(false);
		} finally {
			barrier.mockRestore();
		}
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rolls back migration failure after ALTER and preserves all existing data", () => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-rollback-"));
	const root = join(dir, "project");
	let store = new ChannelStore({ projectRoot: root, agentDir: dir });
	try {
		store.manage({ sessionId: "a" }, { action: "create", topic: "t" });
		store.manage({ sessionId: "b" }, { action: "subscribe", topic: "t" });
		store.post({ sessionId: "a" }, "t", "hello", "post");
		store.read({ sessionId: "b" }, { topic: "t", mode: "unread" }, "read");
		store.close();
		const db = new DatabaseSync(store.databasePath);
		db.exec(
			"DROP TABLE participants; ALTER TABLE messages DROP COLUMN author_kind; UPDATE channel_meta SET version=1",
		);
		const tables = ["channel_meta", "messages", "members", "receipts"];
		const before = tables.map((table) => JSON.stringify(db.prepare(`SELECT * FROM ${table}`).all()));
		const marker = readFileSync(store.markerPath, "utf8");
		expect(marker.length).toBeGreaterThan(0);
		db.close();
		const exec = DatabaseSync.prototype.exec;
		let injected = false;
		const spy = vi.spyOn(DatabaseSync.prototype, "exec").mockImplementation(function (
			this: DatabaseSync,
			sql: string,
		) {
			if (sql.startsWith("CREATE TABLE participants")) {
				injected = true;
				throw new Error("injected migration failure");
			}
			return exec.call(this, sql);
		});
		try {
			store = new ChannelStore({ projectRoot: root, agentDir: dir });
			expect(() => store.identity("a")).toThrow("injected migration failure");
			expect(injected).toBe(true);
		} finally {
			spy.mockRestore();
		}
		const check = new DatabaseSync(store.databasePath, { readOnly: true });
		try {
			expect(
				tables.every(
					(table, index) => JSON.stringify(check.prepare(`SELECT * FROM ${table}`).all()) === before[index],
				),
			).toBe(true);
			expect(
				check
					.prepare("PRAGMA table_info(messages)")
					.all()
					.some((row) => row.name === "author_kind"),
			).toBe(false);
			expect(readFileSync(store.markerPath, "utf8") === marker).toBe(true);
		} finally {
			check.close();
		}
		expect(store.identity("a")).toEqual({ sessionId: "a", handle: "S01" });
		expect(store.snapshot("b")).toEqual([{ topic: "t", unread: 0 }]);
		expect(store.post({ sessionId: "a" }, "t", "hello", "post").body).toBe("hello");
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("rejects migration on a read-only medium without creating a replacement", (context) => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-readonly-"));
	const store = new ChannelStore({ projectRoot: join(dir, "project"), agentDir: dir });
	const channelDir = join(dir, "channels");
	try {
		store.manage({ sessionId: "a" }, { action: "create", topic: "t" });
		store.close();
		const db = new DatabaseSync(store.databasePath);
		db.exec(
			"DROP TABLE participants; ALTER TABLE messages DROP COLUMN author_kind; UPDATE channel_meta SET version=1",
		);
		db.close();
		chmodSync(store.databasePath, 0o444);
		chmodSync(channelDir, 0o555);
		try {
			accessSync(store.databasePath, constants.W_OK);
			context.skip();
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EACCES") throw error;
		}
		expect(() => store.identity("a")).toThrow(/readonly|read.only|permission/i);
		expect(existsSync(store.databasePath)).toBe(true);
		const check = new DatabaseSync(store.databasePath, { readOnly: true });
		try {
			expect(check.prepare("SELECT version FROM channel_meta").get()?.version).toBe(1);
		} finally {
			check.close();
		}
	} finally {
		chmodSync(channelDir, 0o755);
		chmodSync(store.databasePath, 0o644);
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("assigns a persistent project identity only on participation", () => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-identity-"));
	const store = new ChannelStore({ projectRoot: join(dir, "project"), agentDir: dir });
	try {
		const actor = { sessionId: "one" };
		expect(store.manage(actor, { action: "list" }).self).toBeNull();
		expect(store.manage(actor, { action: "create", topic: "first" }).self).toEqual({
			sessionId: "one",
			handle: "S01",
		});
		expect(store.identity("one")).toEqual({ sessionId: "one", handle: "S01" });
		const db = store.open(true);
		db.prepare(
			"INSERT INTO messages(project,topic,sender,name,at,body,author_kind) VALUES (?,?,?,?,?,?,?)",
		).run(store.projectRoot, "first", "one", "Human", "now", "human", "human");
		expect(store.read(actor, { topic: "first", mode: "start" }, "history").messages[0]).toMatchObject({
			authorKind: "human",
			handle: null,
			isSelf: false,
		});
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});

test("upgrades an existing v1 database on a read and preserves historical identity", () => {
	mkdirSync(".local/tmp", { recursive: true });
	const dir = mkdtempSync(join(process.cwd(), ".local/tmp/channel-migration-"));
	const root = join(dir, "project");
	let store = new ChannelStore({ projectRoot: root, agentDir: dir });
	try {
		store.manage({ sessionId: "z" }, { action: "create", topic: "t" });
		store.manage({ sessionId: "a" }, { action: "subscribe", topic: "t" });
		store.post({ sessionId: "z" }, "t", "hello", "post");
		store.manage({ sessionId: "a" }, { action: "unsubscribe", topic: "t" });
		const path = store.databasePath;
		store.close();
		const db = new DatabaseSync(path);
		db.exec(
			"DROP TABLE participants; ALTER TABLE messages DROP COLUMN author_kind; UPDATE channel_meta SET version=1",
		);
		db.close();
		store = new ChannelStore({ projectRoot: root, agentDir: dir });
		expect(store.identity("a")).toEqual({ sessionId: "a", handle: "S01" });
		expect(store.identity("z")).toEqual({ sessionId: "z", handle: "S02" });
		expect(store.read({ sessionId: "z" }, { topic: "t", mode: "start" }, "read").messages[0]).toMatchObject({
			authorKind: "session",
			handle: "S02",
			isSelf: true,
			body: "hello",
		});
		expect(store.post({ sessionId: "z" }, "t", "hello", "post")).toMatchObject({
			authorKind: "session",
			handle: "S02",
		});
	} finally {
		store.close();
		rmSync(dir, { recursive: true, force: true });
	}
});
