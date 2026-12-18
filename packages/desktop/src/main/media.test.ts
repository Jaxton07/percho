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

import { vi } from "vitest";
import { RemoteMediaCache } from "./remote-media";

it("shares only aligned chunks of the same session and version, and retries failed reads", async () => {
	const cache = new RemoteMediaCache();
	const block = 512 * 1024;
	const load = vi.fn(async (offset: number) => Buffer.alloc(block, offset / block));
	const read = (key: string, start: number) => cache.read(key, block * 3, start, start + 12, load);
	const [a, b] = await Promise.all([read("a", block + 12), read("a", block + 24)]);
	expect(load).toHaveBeenCalledExactlyOnceWith(block);
	expect(a).toEqual(Buffer.alloc(13, 1));
	expect(b).toEqual(a);
	await read("b", block + 12);
	cache.purge("a");
	await read("a", block + 12);
	expect(load).toHaveBeenCalledTimes(3);
	load.mockRejectedValueOnce(Error("offline"));
	await expect(read("a", 0)).rejects.toThrow("offline");
	expect(await read("a", 0)).toEqual(Buffer.alloc(13));
	expect((await read("a", block - 1)).length).toBe(1);
	expect(load).toHaveBeenCalledTimes(5);
});
it("evicts the oldest block at the memory cap", async () => {
	const cache = new RemoteMediaCache();
	const load = vi.fn(async () => Buffer.from("a"));
	for (let i = 0; i < 65; i++) await cache.read(String(i), 1, 0, 0, load);
	await cache.read("0", 1, 0, 0, load);
	expect(load).toHaveBeenCalledTimes(66);
});
