import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { UI_RESULT_CUSTOM_TYPE } from "@percho/shared";
import { afterEach, beforeEach, expect, it } from "vitest";
import {
	collectSessionAssets,
	displayDetails,
	displayImageEntryIds,
	inlineSessionAssets,
} from "../src/session/media-entries";
import { prepareMediaFork } from "../src/session/media-fork";
import { SessionMediaStore } from "../src/session/media-store";
import { SessionSourceSnapshots } from "../src/session/source-snapshot";

let dir: string;
beforeEach(async () => {
	const root = resolve("../../.local/tmp/ui-result-media");
	await mkdir(root, { recursive: true });
	dir = await mkdtemp(join(root, "run-"));
});
afterEach(async () => {
	await rm(dir, { recursive: true, force: true });
});

it("持久图片在所有分支保留，分叉和自包含副本使用真实所有者", async () => {
	const store = new SessionMediaStore(join(dir, "media"));
	const manager = SessionManager.create(dir, join(dir, "sessions"));
	const owner = manager.getSessionId();
	const one = await store.put(
		store.lease(owner, () => true),
		Buffer.from("first image"),
		"image/png",
	);
	const two = await store.put(
		store.lease(owner, () => true),
		Buffer.from("second image"),
		"image/png",
	);
	manager.appendMessage({ role: "user", timestamp: 1, content: "hello" });
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 2,
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
	} as never);
	const data = (images: unknown[]) => ({
		version: 1,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/show",
		order: 0,
		timestamp: 3,
		payload: { kind: "image", images, paths: ["deleted.png"] },
	});
	const first = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, data([one]));
	manager.branch(source);
	const second = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, data([two]));
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing session");
	const before = await readFile(file, "utf8");
	const reopened = SessionManager.open(file);
	expect(
		collectSessionAssets(reopened.getEntries())
			.map((a) => a.id)
			.sort(),
	).toEqual([one.id, two.id].sort());
	expect(displayImageEntryIds(reopened.getEntries())).toEqual([first, second]);
	const copy = await inlineSessionAssets(reopened.getEntries(), owner, store);
	expect(JSON.stringify(copy)).toContain(Buffer.from("first image").toString("base64"));
	expect(JSON.stringify(copy)).toContain(Buffer.from("second image").toString("base64"));
	expect(await readFile(file, "utf8")).toBe(before);
	expect(JSON.stringify(reopened.getEntries())).not.toContain(Buffer.from("first image").toString("base64"));
	const forkFile = await prepareMediaFork(reopened, file, second, store, join(dir, "forks"));
	const fork = SessionManager.open(forkFile);
	expect(fork.getSessionId()).not.toBe(owner);
	expect((await store.read(fork.getSessionId(), two.id, two.revision)).data).toBe(
		Buffer.from("second image").toString("base64"),
	);
	const exported = await inlineSessionAssets(fork.getEntries(), fork.getSessionId(), store);
	expect(JSON.stringify(exported)).toContain(Buffer.from("second image").toString("base64"));
	await expect(inlineSessionAssets(reopened.getEntries(), owner, store, 1)).rejects.toThrow(/budget/);
	await rm(join(dir, "media", owner, `${one.revision}.bin`));
	await expect(inlineSessionAssets(reopened.getEntries(), owner, store)).rejects.toThrow();
});

it("未知版本历史跳过，但完整媒体操作拒绝且不修改源", async () => {
	const store = new SessionMediaStore(join(dir, "media"));
	const manager = SessionManager.create(dir, join(dir, "sessions"));
	const owner = manager.getSessionId();
	const ref = await store.put(
		store.lease(owner, () => true),
		Buffer.from("future image"),
		"image/png",
	);
	manager.appendMessage({ role: "user", timestamp: 1, content: "hello" });
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 2,
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
	} as never);
	const known = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
		version: 1,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/known",
		order: 0,
		timestamp: 3,
		payload: { kind: "image", images: [{ data: "AQID", mimeType: "image/png" }], paths: [] },
	});
	const id = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
		version: 99,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/show",
		order: 0,
		timestamp: 3,
		payload: { kind: "image", images: [ref], paths: [] },
	});
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing session");
	const before = await readFile(file, "utf8");
	const reopened = SessionManager.open(file);
	const entries = reopened.getEntries();
	const snapshots = new SessionSourceSnapshots();
	const key = {};
	const view = snapshots.openReadOnly(key, file);
	expect(snapshots.resolve(key, owner, `entry:${known}:show:0`, view.version).data).toBe("AQID");
	expect(displayDetails(reopened.getEntry(id), new Map())).toBeNull();
	expect(displayImageEntryIds(entries)).not.toContain(id);
	expect(() => collectSessionAssets(entries)).toThrow(/unsupported UI result version/i);
	await expect(inlineSessionAssets(entries, owner, store)).rejects.toThrow(/unsupported UI result version/i);
	await expect(prepareMediaFork(reopened, file, id, store, join(dir, "forks"))).rejects.toThrow(
		/unsupported UI result version/i,
	);
	expect(await readFile(file, "utf8")).toBe(before);
	expect((await store.read(owner, ref.id, ref.revision)).data).toBe(
		Buffer.from("future image").toString("base64"),
	);
});

it("损坏引用不能因为载荷验证失败被忽略", async () => {
	const store = new SessionMediaStore(join(dir, "media"));
	const manager = SessionManager.create(dir, join(dir, "sessions"));
	const owner = manager.getSessionId();
	const ref = await store.put(
		store.lease(owner, () => true),
		Buffer.from("original"),
		"image/png",
	);
	manager.appendMessage({ role: "user", timestamp: 1, content: "hello" });
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 2,
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
	} as never);
	manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
		version: 1,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/show",
		order: 0,
		timestamp: 3,
		payload: { kind: "image", images: [{ ...ref, revision: "bad" }], paths: [] },
	});
	expect(() => collectSessionAssets(manager.getEntries())).toThrow(/corrupt/);
	await expect(inlineSessionAssets(manager.getEntries(), owner, store)).rejects.toThrow(/corrupt/);
	const valid = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
		version: 1,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/other",
		order: 1,
		timestamp: 4,
		payload: { kind: "image", images: [ref], paths: [] },
	});
	await writeFile(join(dir, "media", owner, `${ref.revision}.bin`), "modified");
	await expect(inlineSessionAssets([manager.getEntry(valid)], owner, store)).rejects.toThrow(/size|checksum/);
});

it("自包含记录的内联图片可按持久记录和槽位重新读取", () => {
	const manager = SessionManager.create(dir, join(dir, "sessions"));
	manager.appendMessage({ role: "user", timestamp: 1, content: "hello" });
	const source = manager.appendMessage({
		role: "assistant",
		timestamp: 2,
		content: [{ type: "toolCall", id: "root", name: "codemode", arguments: {} }],
	} as never);
	const id = manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
		version: 1,
		sourceEntryId: source,
		rootToolCallId: "root",
		toolCallId: "root/show",
		order: 0,
		timestamp: 3,
		payload: { kind: "image", images: [{ data: "AQID", mimeType: "image/png" }], paths: [] },
	});
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing session");
	const snapshots = new SessionSourceSnapshots(),
		key = {};
	const view = snapshots.openReadOnly(key, file);
	expect(snapshots.resolve(key, manager.getSessionId(), `entry:${id}:show:0`, view.version).data).toBe(
		"AQID",
	);
});
