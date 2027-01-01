import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { SessionManager } from "@earendil-works/pi-coding-agent";
import { MARKDOWN_IMAGES } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { imageTargets } from "../src/session/markdown-images";
import { inlineSessionAssets } from "../src/session/media-entries";
import { readMediaFile } from "../src/session/media-file";
import { prepareMediaFork } from "../src/session/media-fork";
import { SessionMediaStore } from "../src/session/media-store";
import { toBranchSessionMessages } from "../src/session/messages";

let root: string;
beforeEach(async () => {
	const directory = resolve("../../.local/tmp/markdown-images");
	await mkdir(directory, { recursive: true });
	root = await mkdtemp(join(directory, "run-"));
});
afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});
const png = Buffer.from(
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
	"base64",
);
describe("Markdown image snapshots", () => {
	it("ignores code, external images and duplicate references; bounds a turn", () => {
		const text = [
			"`![inline](no.png)`",
			"~~~md\n![code](no.png)\n~~~",
			"![external](https://example.org/no.png)",
			"![a](./a.png) ![a](./a.png)",
			"![b][image]",
			"[image]: ./b.png",
		].join("\n\n");
		expect([...imageTargets(text)]).toEqual(["./a.png", "./b.png"]);
		expect(imageTargets(Array.from({ length: 12 }, (_, i) => `![](${i}.png)`).join("\n")).size).toBe(9);
	});
	it("recognizes Windows drive image targets with encoded separators but not network shares", () => {
		const text = [
			String.raw`![a](C:\Users\Test\preview.png)`,
			"![b](C:/Users/Test/preview.png)",
			"![c](C:%5CUsers%5CTest%5Cpreview.png)",
			"![share](%5C%5Chost%5Cshare%5Cpreview.png)",
		].join("\n");
		expect([...imageTargets(text)]).toEqual(
			expect.arrayContaining([String.raw`C:\Users\Test\preview.png`, "C:/Users/Test/preview.png"]),
		);
		expect([...imageTargets(text)].some((path) => /host/i.test(path))).toBe(false);
	});
	it("includes standalone image links but skips prose and external links", () => {
		expect([
			...imageTargets(
				"[Cover](./cover.png)\n\n[one](./1.png) [two](./2.png)\n\nSee [extra](./3.png).\n\n[Web](https://example.org/4.png)",
			),
		]).toEqual(["./cover.png", "./1.png", "./2.png"]);
	});
	it("retains the picture when forking at the reply, without retaining the following turn", async () => {
		const store = new SessionMediaStore(join(root, "media"));
		const manager = SessionManager.create(root, join(root, "sessions"));
		const owner = manager.getSessionId();
		const ref = await store.put(
			store.lease(owner, () => true),
			png,
			"image/png",
		);
		manager.appendMessage({ role: "user", timestamp: 1, content: "show" });
		const sourceEntryId = manager.appendMessage({
			role: "assistant",
			timestamp: 2,
			content: [{ type: "text", text: "![a](./a.png)" }],
		} as never);
		manager.appendCustomEntry(MARKDOWN_IMAGES, {
			version: 1,
			sourceEntryId,
			payload: { kind: "image", paths: ["./a.png"], images: [ref] },
		});
		manager.appendMessage({ role: "user", timestamp: 3, content: "next" });
		const source = manager.getSessionFile();
		if (!source) throw Error("Missing source");
		const file = await prepareMediaFork(manager, source, sourceEntryId, store, join(root, "forks"));
		const fork = SessionManager.open(file);
		await store.deleteOwner(owner);
		const branch = fork.getBranch();
		const messages = toBranchSessionMessages(branch, fork.getSessionId());
		expect(messages).toHaveLength(2);
		expect(messages[1]).toMatchObject({
			text: "![a](./a.png)",
			markdownImages: [{ path: "./a.png", asset: ref.revision }],
		});
		const exported = await inlineSessionAssets(branch, fork.getSessionId(), store);
		expect(JSON.stringify(exported)).toContain(png.toString("base64"));
		expect(JSON.stringify(branch)).not.toContain(png.toString("base64"));
	});
	it("pins the actual bytes per owner, serves ranges and rejects mismatched versions", async () => {
		const store = new SessionMediaStore(join(root, "media"));
		const put = (owner: string) =>
			store.put(
				store.lease(owner, () => true),
				png,
				"image/png",
			);
		const ref = await put("a");
		const request = { target: "./moved.png", asset: ref.revision };
		const read = (digest: string) => store.readForDisplay("a", digest);
		const info = await readMediaFile(root, request, read);
		expect(info.size).toBe(png.length);
		expect((await readMediaFile(root, { ...request, version: info.version, offset: 2 }, read)).data).toBe(
			png.subarray(2).toString("base64"),
		);
		await expect(readMediaFile(root, { ...request, version: "changed", offset: 0 }, read)).rejects.toThrow();
		await expect(store.read("b", ref.id, ref.revision)).rejects.toThrow();
		await put("b");
		await store.deleteOwner("a");
		expect((await store.read("b", ref.id, ref.revision)).data).toBe(png.toString("base64"));
	});
	it("删除使正在发布的图片租约失效，迟到写者不能重建目录", async () => {
		await writeFile(join(root, "a.png"), png);
		let resume!: () => void, entered!: () => void;
		const waiting = new Promise<void>((resolve) => {
				resume = resolve;
			}),
			started = new Promise<void>((resolve) => {
				entered = resolve;
			});
		const store = new SessionMediaStore(join(root, "media"), {
			beforePublish: async () => {
				entered();
				await waiting;
			},
		});
		const writing = store.put(
			store.lease("source", () => true),
			png,
			"image/png",
		);
		const failed = expect(writing).rejects.toThrow(/no longer writable/);
		await started;
		const deleting = store.deleteOwner("source");
		resume();
		await failed;
		await deleting;
		expect(await readdir(join(root, "media"))).toEqual([]);
	});
});
