import { mkdir, readFile } from "node:fs/promises";
import { dirname } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { type CatalogPackage, type CatalogSnapshot, updatableNpmPackageName } from "@percho/shared";
import lockfile from "proper-lockfile";
import { JsonStore, JsonStoreCorruptedError } from "../json-store";
import { createLogger } from "../log";

const log = createLogger("package-catalog");
const SOURCE = "https://pi.dev/packages";
const MAX_BYTES = 8 * 1024 * 1024;
const TYPES = new Set(["extension", "skill", "prompt", "theme"]);

interface Feed extends CatalogSnapshot {
	schemaVersion: 1;
	source: typeof SOURCE;
	total: number;
}

interface CachedCatalog {
	feed: Feed;
	etag?: string;
}

function record(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function nonnegativeInteger(value: unknown): value is number {
	return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function parseFeed(value: unknown): Feed {
	if (
		!record(value) ||
		value.schemaVersion !== 1 ||
		value.source !== SOURCE ||
		typeof value.generatedAt !== "string" ||
		!Array.isArray(value.packages) ||
		value.packages.length === 0 ||
		value.total !== value.packages.length
	) {
		throw new Error("Invalid package catalog header");
	}
	const time = Date.parse(value.generatedAt);
	if (!Number.isFinite(time) || new Date(time).toISOString() !== value.generatedAt) {
		throw new Error("Invalid package catalog date");
	}
	const names = new Set<string>();
	const packages = value.packages.map((row: unknown, index): CatalogPackage => {
		if (!record(row)) throw new Error(`Invalid package catalog row ${index + 1}`);
		const { name, description, author, types, downloads, updatedAt } = row;
		if (
			typeof name !== "string" ||
			updatableNpmPackageName(`npm:${name}`) !== name ||
			names.has(name) ||
			typeof description !== "string" ||
			typeof author !== "string" ||
			!Array.isArray(types) ||
			!types.every((type) => TYPES.has(type)) ||
			new Set(types).size !== types.length ||
			!nonnegativeInteger(downloads) ||
			!nonnegativeInteger(updatedAt)
		) {
			throw new Error(`Invalid package catalog row ${index + 1}`);
		}
		names.add(name);
		// Project only the display fields; external data cannot select a different install source.
		return { name, description, author, types, downloads, updatedAt };
	});
	packages.sort((a, b) => b.downloads - a.downloads || (a.name < b.name ? -1 : 1));
	return {
		schemaVersion: 1,
		source: SOURCE,
		generatedAt: value.generatedAt,
		total: packages.length,
		packages,
	};
}

function readEtag(value: unknown): string | undefined {
	return typeof value === "string" && value.length <= 256 && /^(?:W\/)?"[\x21\x23-\x7e]*"$/.test(value)
		? value
		: undefined;
}

async function readFeedResponse(response: Response): Promise<Feed> {
	if (!response.body) throw new Error("Empty package catalog response");
	const reader = response.body.getReader();
	const decoder = new TextDecoder("utf-8", { fatal: true });
	let bytes = 0;
	let text = "";
	try {
		for (;;) {
			const chunk = await reader.read();
			if (chunk.done) break;
			bytes += chunk.value.byteLength;
			if (bytes > MAX_BYTES) throw new Error("Package catalog response exceeds size limit");
			text += decoder.decode(chunk.value, { stream: true });
		}
		return parseFeed(JSON.parse(text + decoder.decode()));
	} finally {
		await reader.cancel().catch(() => {});
		reader.releaseLock();
	}
}

function snapshot({ generatedAt, packages }: Feed): CatalogSnapshot {
	return { generatedAt, packages };
}

/** One desktop-wide snapshot. Network refresh is deliberately separate from reading/searching it. */
export class PackageCatalog {
	private readonly cache: JsonStore<CachedCatalog | null>;
	private current?: Promise<CachedCatalog | null>;
	private refreshing?: Promise<CatalogSnapshot | null>;

	constructor(
		private readonly options: {
			cachePath: string;
			seedPath: string;
			feedUrl: string;
			fetcher?: typeof fetch;
		},
	) {
		this.cache = new JsonStore<CachedCatalog | null>({
			path: options.cachePath,
			defaultValue: () => null,
			parse: (text) => {
				const value: unknown = JSON.parse(text);
				if (!record(value)) throw new Error("Invalid package catalog cache");
				return { feed: parseFeed(value.feed), etag: readEtag(value.etag) };
			},
			stringify: (value) => JSON.stringify(value),
		});
	}

	private async readSeed(): Promise<Feed | null> {
		try {
			return parseFeed(JSON.parse(await readFile(this.options.seedPath, "utf8")));
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") log.warn("Invalid packaged catalog", error);
			return null;
		}
	}

	private async readCache(): Promise<CachedCatalog | null> {
		try {
			return await this.cache.readStrict();
		} catch (error) {
			// A bad snapshot is rebuildable. An I/O error is not evidence that there's no snapshot.
			if (!(error instanceof JsonStoreCorruptedError)) throw error;
			log.warn("Invalid local catalog cache", error);
			return null;
		}
	}

	private local(): Promise<CachedCatalog | null> {
		this.current ??= Promise.all([
			this.readCache().catch((error) => {
				log.warn("Cannot read local catalog cache; trying the bundled seed", error);
				return null;
			}),
			this.readSeed(),
		]).then(([cached, seed]) => {
			if (!seed || (cached && cached.feed.generatedAt >= seed.generatedAt)) return cached;
			return { feed: seed };
		});
		return this.current;
	}

	async read(): Promise<CatalogSnapshot | null> {
		const local = await this.local();
		return local ? snapshot(local.feed) : null;
	}

	refresh(): Promise<CatalogSnapshot | null> {
		this.refreshing ??= this.download().finally(() => {
			this.refreshing = undefined;
		});
		return this.refreshing;
	}

	private async download(): Promise<CatalogSnapshot | null> {
		const local = await this.local();
		const headers = new Headers({ Accept: "application/json" });
		if (local?.etag) headers.set("If-None-Match", local.etag);
		const response = await (this.options.fetcher ?? fetch)(this.options.feedUrl, {
			headers,
			redirect: "error",
			signal: AbortSignal.timeout(8_000),
		});
		if (response.status === 304 && local?.etag) {
			const saved = await this.readCache();
			return saved && saved.feed.generatedAt > local.feed.generatedAt ? this.adopt(saved, local) : null;
		}
		if (!response.ok) {
			void response.body?.cancel().catch(() => {});
			throw new Error(`Package catalog returned HTTP ${response.status}`);
		}
		const feed = await readFeedResponse(response);
		return this.commit({ feed, etag: readEtag(response.headers.get("etag")) }, local);
	}

	private adopt(entry: CachedCatalog, before: CachedCatalog | null): CatalogSnapshot | null {
		this.current = Promise.resolve(entry);
		return entry.feed.generatedAt === before?.feed.generatedAt ? null : snapshot(entry.feed);
	}

	private async commit(next: CachedCatalog, before: CachedCatalog | null): Promise<CatalogSnapshot | null> {
		const { cachePath } = this.options;
		await mkdir(dirname(cachePath), { recursive: true });
		let compromised = false;
		const unlock = await lockfile.lock(cachePath, {
			realpath: false,
			retries: { retries: 5, minTimeout: 25, maxTimeout: 125 },
			onCompromised: () => {
				compromised = true;
			},
		});
		try {
			// JsonStore provides atomic writes; the file lock also serializes the read/compare across app processes.
			const saved = await this.readCache();
			const anotherUpdate = saved && (!before || saved.feed.generatedAt > before.feed.generatedAt);
			const previous = anotherUpdate ? saved : before;
			if (previous) {
				if (next.feed.generatedAt < previous.feed.generatedAt) {
					if (anotherUpdate) return this.adopt(saved, before);
					throw new Error("Package catalog is older than the saved snapshot");
				}
				if (next.feed.generatedAt === previous.feed.generatedAt) {
					if (!isDeepStrictEqual(next.feed, previous.feed)) {
						throw new Error("Package catalog changed without a new revision date");
					}
					if (next.etag === previous.etag) return this.adopt(previous, before);
				}
				if (next.feed.total * 2 < previous.feed.total) {
					throw new Error("Package catalog lost more than half its packages");
				}
			}
			if (compromised) throw new Error("Lost package catalog cache lock");
			await this.cache.write(next);
			return this.adopt(next, before);
		} finally {
			if (!compromised) await unlock();
		}
	}
}
