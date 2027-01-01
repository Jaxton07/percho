import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PackageCatalog } from "../src/packages/catalog-snapshot";

const root = fileURLToPath(new URL("../../../.local/tmp/package-catalog-test/", import.meta.url));
const seedDate = "2026-10-01T00:00:00.000Z";
const updateDate = "2026-10-02T00:00:00.000Z";
const feedUrl = "https://raw.githubusercontent.com/example/pi-package-catalog/main/catalog-v1.json";
const packageRow = (name: string, downloads = 0) => ({
	name,
	description: "fixture",
	author: "publisher",
	types: ["extension"],
	downloads,
	updatedAt: 0,
});
const feed = (generatedAt: string, ...packages: ReturnType<typeof packageRow>[]) => ({
	schemaVersion: 1,
	source: "https://pi.dev/packages",
	generatedAt,
	total: packages.length,
	packages,
});
const asResponse = (value: unknown, etag?: string) =>
	new Response(JSON.stringify(value), etag ? { headers: { ETag: etag } } : undefined);

let directory: string;
let cachePath: string;
let seedPath: string;
const fetcher = vi.fn<typeof fetch>();
const open = () => new PackageCatalog({ cachePath, seedPath, fetcher, feedUrl });
const useSeed = (value = feed(seedDate, packageRow("seed-demo"))) =>
	writeFile(seedPath, JSON.stringify(value));

beforeEach(async () => {
	fetcher.mockReset();
	await mkdir(root, { recursive: true });
	directory = await mkdtemp(join(root, "case-"));
	cachePath = join(directory, "cache.json");
	seedPath = join(directory, "seed.json");
});
afterEach(() => rm(directory, { recursive: true, force: true }));

describe("package catalog snapshot", () => {
	it("reads the packaged first-run snapshot in popularity order without calling the network", async () => {
		await useSeed(feed(seedDate, packageRow("z-demo"), packageRow("a-demo"), packageRow("popular", 11)));
		const snapshot = await open().read();
		expect(snapshot?.generatedAt).toBe(seedDate);
		expect(snapshot?.packages.map((item) => item.name)).toEqual(["popular", "a-demo", "z-demo"]);
		expect(fetcher).not.toHaveBeenCalled();
	});

	it("serves the old snapshot during a shared refresh, then persists the new one and its ETag", async () => {
		await useSeed();
		const catalog = open();
		let respond!: (response: Response) => void;
		fetcher.mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
		const refresh = catalog.refresh();
		expect(catalog.refresh()).toBe(refresh);
		expect((await catalog.read())?.generatedAt).toBe(seedDate);
		const npmPackage = packageRow("@scope/new-pkg");
		const untrusted = { ...npmPackage, installSource: "file:/untrusted" };
		respond(asResponse(feed(updateDate, untrusted), 'W/"rev2"'));
		const updated = { generatedAt: updateDate, packages: [npmPackage] };
		expect(await refresh).toEqual(updated);
		expect(fetcher).toHaveBeenCalledTimes(1);
		expect(fetcher).toHaveBeenCalledWith(feedUrl, expect.objectContaining({ redirect: "error" }));

		const restarted = open();
		expect(await restarted.read()).toEqual(updated);
		expect(fetcher).toHaveBeenCalledTimes(1);
		fetcher.mockResolvedValueOnce(new Response(null, { status: 304 }));
		expect(await restarted.refresh()).toBeNull();
		expect(new Headers(fetcher.mock.calls[1]?.[1]?.headers).get("If-None-Match")).toBe('W/"rev2"');
		expect(await restarted.read()).toEqual(updated);
	});

	it("does not leave first-run users with a misleading empty catalog if there is no local data", async () => {
		const catalog = open();
		expect(await catalog.read()).toBeNull();
		fetcher.mockRejectedValueOnce(new Error("offline"));
		await expect(catalog.refresh()).rejects.toThrow("offline");
		expect(await catalog.read()).toBeNull();
		fetcher.mockResolvedValueOnce(asResponse(feed(updateDate, packageRow("available"))));
		expect((await catalog.refresh())?.packages[0]?.name).toBe("available");
	});

	it("retains the last persisted catalog for blocked, unavailable, or invalid responses", async () => {
		const catalog = open();
		const base = feed(
			seedDate,
			...["fifth", "fourth", "known", "other", "third"].map((name) => packageRow(name)),
		);
		fetcher.mockResolvedValueOnce(asResponse(base, '"base"'));
		await catalog.refresh();
		const contents = await readFile(cachePath, "utf8");
		const row = packageRow("unsafe");
		const invalid = [
			new Response("Just a moment...", { status: 403 }),
			new Response("<html>upstream error</html>"),
			asResponse({ ...feed(updateDate, row), schemaVersion: 2 }),
			asResponse({ ...feed(updateDate, row), total: 17 }),
			asResponse(feed(updateDate, row)), // Internally consistent but suspiciously short.
			asResponse(
				feed(seedDate, ...base.packages.map((pkg) => ({ ...pkg, description: "different revision" }))),
				'"wrong-etag"',
			),
			asResponse(feed(updateDate, row, row)),
			asResponse(feed(updateDate, packageRow("pkg@latest"))),
			asResponse(feed(updateDate, { ...row, types: ["unknown"] })),
			new Response("x".repeat(8 * 1024 * 1024 + 1)),
		];
		for (const response of invalid) {
			fetcher.mockResolvedValueOnce(response);
			await expect(catalog.refresh()).rejects.toThrow();
			expect(await readFile(cachePath, "utf8")).toBe(contents);
		}
		fetcher.mockRejectedValueOnce(new DOMException("timeout", "TimeoutError"));
		await expect(catalog.refresh()).rejects.toThrow("timeout");
		expect(await open().read()).toEqual({ generatedAt: seedDate, packages: base.packages });
	});

	it("uses the packaged seed if the persisted file is invalid and never downgrades it", async () => {
		await useSeed(feed(updateDate, packageRow("new-seed")));
		await writeFile(cachePath, "invalid JSON");
		const catalog = open();
		fetcher.mockResolvedValueOnce(asResponse(feed(seedDate, packageRow("old"))));
		await expect(catalog.refresh()).rejects.toThrow("older than the saved snapshot");
		expect((await catalog.read())?.packages[0]?.name).toBe("new-seed");
		expect(await readFile(cachePath, "utf8")).toBe("invalid JSON");
	});

	it("does not overwrite a newer snapshot committed by another catalog while a request was in flight", async () => {
		await useSeed();
		const slow = open();
		const fast = open();
		await Promise.all([slow.read(), fast.read()]);

		let respond!: (response: Response) => void;
		fetcher.mockReturnValueOnce(new Promise((resolve) => (respond = resolve)));
		const pending = slow.refresh();
		await vi.waitFor(() => expect(fetcher).toHaveBeenCalledTimes(1));
		const latest = feed("2026-10-03T00:00:00.000Z", packageRow("latest"));
		fetcher.mockResolvedValueOnce(asResponse(latest, '"latest"'));
		const saved = await fast.refresh();
		const committed = await readFile(cachePath, "utf8");
		respond(asResponse(feed(updateDate, packageRow("slow")), '"slow"'));
		expect(await pending).toEqual(saved);
		expect(await readFile(cachePath, "utf8")).toBe(committed);
		expect(await open().read()).toEqual(saved);
	});

	it("does not replace an unreadable cache or publish a candidate before saving", async () => {
		await useSeed();
		await mkdir(cachePath);
		const catalog = open();
		fetcher.mockResolvedValueOnce(asResponse(feed(updateDate, packageRow("new"))));
		await expect(catalog.refresh()).rejects.toThrow();
		expect((await catalog.read())?.generatedAt).toBe(seedDate);
	});
});
