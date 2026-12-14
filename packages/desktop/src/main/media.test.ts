import { expect, it } from "vitest";
import { mediaResponse } from "./media";

it("serves only the requested video bytes, including suffix ranges", async () => {
	const data = Buffer.from("0123456789");
	const read = async (start: number, end: number) => data.subarray(start, end + 1);
	const range = (r: string) =>
		mediaResponse(
			new Request("https://example.invalid", { headers: { Range: r } }),
			{ mime: "video/mp4", size: data.length },
			read,
		);
	const res = range("bytes=3-5");
	expect(res.status).toBe(206);
	expect(res.headers.get("Content-Range")).toBe("bytes 3-5/10");
	expect(await res.text()).toBe("345");
	expect(await range("bytes=-2").text()).toBe("89");
	expect(range("bytes=10-").status).toBe(416);
});

import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join, resolve } from "node:path";
import { vi } from "vitest";
import { RemoteMediaCache } from "./remote-media";

it("shares a remote download only for the same owner and version, and discards interrupted transfers", async () => {
	const dir = resolve("../../.local/tmp/chat-media/cache");
	await mkdir(dir, { recursive: true });
	const root = await mkdtemp(join(dir, "run-"));
	try {
		const cache = new RemoteMediaCache(root);
		const read = vi.fn(async () => Buffer.from("data"));
		const a = cache.acquire("a", 4, read);
		const b = cache.acquire("a", 4, read);
		await Promise.all([a.done, b.done]);
		expect(read).toHaveBeenCalledTimes(1);
		expect(await readFile(a.path, "utf8")).toBe("data");
		const bad = cache.acquire("b", 4, async () => {
			throw Error("offline");
		});
		await expect(bad.done).rejects.toThrow("offline");
		await expect(readFile(bad.path)).rejects.toThrow();
		const retry = cache.acquire("b", 4, read);
		await retry.done;
		expect(read).toHaveBeenCalledTimes(2);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("evicts an expired transfer even on a request for the same path and aborts a cancelled transfer", async () => {
	const dir = resolve("../../.local/tmp/chat-media/cache");
	await mkdir(dir, { recursive: true });
	const root = await mkdtemp(join(dir, "run-"));
	const now = vi.spyOn(Date, "now");
	try {
		const cache = new RemoteMediaCache(root);
		const first = cache.acquire("old", 3, async () => Buffer.from("one"));
		await first.done;
		cache.release("old");
		now.mockReturnValue(Date.now() + 3600000);
		const second = cache.acquire("old", 3, async () => Buffer.from("two"));
		await second.done;
		expect(await readFile(second.path, "utf8")).toBe("two");
		const cancelled = cache.acquire("cancel", 3, async () => Buffer.from("123"));
		cache.release("cancel");
		await expect(cancelled.done).rejects.toThrow();
		await expect(readFile(cancelled.path)).rejects.toThrow();
	} finally {
		now.mockRestore();
		await rm(root, { recursive: true, force: true });
	}
});
