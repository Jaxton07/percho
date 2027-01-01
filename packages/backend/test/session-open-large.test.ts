import { appendFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { expect, onTestFinished, test } from "vitest";
import { openSessionFile } from "../src/session/open-session-file";
import { SessionSourceSnapshots } from "../src/session/source-snapshot";

test("worker reads legacy JSONL intact across UTF-8 boundaries and retains SDK append semantics", async () => {
	const root = resolve("../../.local/tmp/chat-media/large-test");
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(join(root, "instance-"));
	onTestFinished(() => rmSync(dir, { recursive: true, force: true }));
	const file = join(dir, "history.jsonl");
	const session = SessionManager.inMemory(dir);
	const rows = [
		JSON.stringify(session.getHeader()),
		"not JSON",
		...Array.from({ length: 512 }, (_, i) =>
			JSON.stringify({
				id: String(i),
				parentId: i ? String(i - 1) : null,
				type: "custom",
				customType: "test",
				data: "历史记录".repeat(8500) + i,
			}),
		),
	];
	writeFileSync(file, rows.join("\r\n"));
	const sources = new SessionSourceSnapshots();
	const open = () => openSessionFile(file, sources.fileVersion(file));
	const manager = await open();
	expect(manager.getEntryCount()).toBe(512);
	expect(manager.getBranch().map((e) => e.id)).toEqual(rows.slice(2).map((_, i) => String(i)));
	expect(JSON.stringify(manager.getEntry("511"))).toBe(rows.at(-1));
	expect(readFileSync(file, "utf8")).toBe(`${rows.join("\r\n")}\n`);
	manager.appendSessionInfo("continued");
	expect(SessionManager.open(file).getSessionName()).toBe("continued");
	const stale = open();
	appendFileSync(file, "\n");
	await expect(stale).rejects.toThrow(/changed/);
});
