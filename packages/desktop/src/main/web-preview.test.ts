import { expect, it, vi } from "vitest";
import { WebPreviews } from "./web-preview";

it("does not fetch on hover, caches public metadata, and blocks private redirects and cover addresses", async () => {
	const get = vi.fn(
		async (url: URL) =>
			new Response(
				url.pathname === "/redirect"
					? null
					: '<meta property="og:title" content="A &amp; B"><meta name="description" content="Safe"><meta property="og:image" content="http://[::ffff:127.0.0.1]/x.png">',
				url.pathname === "/redirect"
					? { status: 302, headers: { location: "http://127.1/" } }
					: { headers: { "content-type": "text/html" } },
			),
	);
	const previews = new WebPreviews(async () => ["93.184.216.34"], get);
	const input = { sessionId: "one", url: "https://example.org/", load: false };
	expect(await previews.preview(input)).toBeNull();
	expect(get).not.toHaveBeenCalled();
	expect(await previews.preview({ ...input, load: true })).toEqual({ title: "A & B", description: "Safe" });
	expect(await previews.preview(input)).toMatchObject({ title: "A & B" });
	expect(get).toHaveBeenCalledTimes(1);
	await expect(
		previews.preview({ ...input, url: "https://example.org/redirect", load: true }),
	).rejects.toThrow();
	expect(get).toHaveBeenCalledTimes(2);
});
