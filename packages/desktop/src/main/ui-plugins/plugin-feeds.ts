import { constants, watch } from "node:fs";
import { lstat, mkdir, open, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isUiPluginFeedId, type UiPluginFeedSnapshot, uiPluginFeedFilename } from "@percho/shared";
import { directoryIdentity, physicalDirectory } from "./local-directory";

const MAX_BYTES = 64 * 1024;
const MAX_DEPTH = 32;
const WINDOW_MS = 300;
const WATCH_CHECK_MS = 2000;
const MAX_RETRY_MS = 5000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const WAITING = { status: "waiting" } as const;
const WATCH_UNAVAILABLE = { status: "unavailable", reason: "watchUnavailable" } as const;
const READ_FAILED = { status: "error", reason: "readFailed" } as const;
const TOO_LARGE = { status: "error", reason: "tooLarge" } as const;
const INVALID_JSON = { status: "error", reason: "invalidJson" } as const;
const REPLACED_DURING_OPEN = Symbol("replaced during open");
const utf8 = new TextDecoder("utf-8", { fatal: true });

type Publish = (snapshot: UiPluginFeedSnapshot) => void;
type Watch = (
	directory: string,
	onChange: (event: "rename" | "change", filename: string | null) => void,
) => { on(event: "error" | "close", listener: () => void): unknown; close(): void };
type Identity = Awaited<ReturnType<typeof directoryIdentity>>;
type DirectoryIdentity = { root: Identity; installation: Identity };

type Feed = {
	listeners: Set<Publish>;
	snapshot?: UiPluginFeedSnapshot;
	window?: NodeJS.Timeout;
	reading: boolean;
	pending: boolean;
};
type WatchRun = {
	watcher?: ReturnType<Watch>;
	identity?: DirectoryIdentity;
	check?: NodeJS.Timeout;
};
type Directory = {
	path: string;
	feeds: Map<string, Feed>;
	run?: WatchRun;
	retry?: NodeJS.Timeout;
	retryMs: number;
};

function hasCode(error: unknown, code: string): boolean {
	return (error as NodeJS.ErrnoException | null)?.code === code;
}

function sameEntry(a: Identity, b: Identity): boolean {
	return a.dev === b.dev && a.ino === b.ino;
}

async function verifyDirectory(path: string, expected?: DirectoryIdentity): Promise<DirectoryIdentity> {
	const root = await directoryIdentity(dirname(path));
	const installation = await directoryIdentity(path);
	if (expected && (!sameEntry(expected.root, root) || !sameEntry(expected.installation, installation))) {
		throw new Error("Feed directory changed");
	}
	return { root, installation };
}

async function privateDirectory(path: string): Promise<Identity> {
	await mkdir(path, { mode: 0o700 }).catch((error) => {
		if (!hasCode(error, "EEXIST")) throw error;
	});
	return directoryIdentity(path);
}

// Keep deep comparisons and the desktop IPC clone within a bounded recursion depth.
function isBoundedJson(value: unknown, depth = 0): boolean {
	if (depth > MAX_DEPTH) return false;
	if (typeof value === "number") return Number.isFinite(value);
	if (!value || typeof value !== "object") return true;
	return Object.values(value).every((item) => isBoundedJson(item, depth + 1));
}

async function readSnapshot(
	path: string,
	identity: DirectoryIdentity,
	active: () => boolean,
): Promise<UiPluginFeedSnapshot | typeof REPLACED_DURING_OPEN | undefined> {
	try {
		const entry = await lstat(path, { bigint: true });
		// A hard link can alias a file outside this installation even if realpath agrees.
		if (!entry.isFile() || entry.nlink !== 1n || (await realpath(path)) !== path) return READ_FAILED;
		if (!active()) return;
		// Where available, refuse a raced symlink or a blocking special file at open time.
		const file = await open(
			path,
			constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
		);
		try {
			if (!active()) return;
			const opened = await file.stat({ bigint: true });
			const current = await lstat(path, { bigint: true });
			if (!opened.isFile() || !current.isFile() || current.nlink !== 1n || (await realpath(path)) !== path)
				return READ_FAILED;
			await verifyDirectory(dirname(path), identity);
			if (!sameEntry(opened, current)) {
				return sameEntry(opened, entry) && opened.nlink <= 1n ? REPLACED_DURING_OPEN : READ_FAILED;
			}
			if (opened.nlink !== 1n) return READ_FAILED;
			if (!active()) return;
			if (opened.size > BigInt(MAX_BYTES)) return TOO_LARGE;
			const bytes = Buffer.allocUnsafe(MAX_BYTES + 1);
			let length = 0;
			while (length < bytes.length && active()) {
				const { bytesRead } = await file.read(bytes, length, bytes.length - length, length);
				if (bytesRead === 0) break;
				length += bytesRead;
			}
			if (!active()) return;
			if (length > MAX_BYTES) return TOO_LARGE;
			const after = await file.stat({ bigint: true });
			if (opened.size !== after.size || opened.mtimeNs !== after.mtimeNs) return READ_FAILED;
			try {
				const data: unknown = JSON.parse(utf8.decode(bytes.subarray(0, length)));
				if (!data || typeof data !== "object" || Array.isArray(data) || !isBoundedJson(data))
					return INVALID_JSON;
				const updatedAt = Number(after.mtimeNs / 1_000_000n) + Number(after.mtimeNs % 1_000_000n) / 1e6;
				return { status: "ready", data: data as Record<string, unknown>, updatedAt };
			} catch {
				return INVALID_JSON;
			}
		} finally {
			await file.close();
		}
	} catch (error) {
		return hasCode(error, "ENOENT") ? WAITING : READ_FAILED;
	}
}

/** Main-process read-only service. The manager owns subscription eligibility and installation IDs. */
export class PluginFeedWatchers {
	private readonly issued = new Set<string>();
	private readonly directories = new Map<string, Directory>();
	private disposed = false;

	constructor(
		private readonly userData: string,
		private readonly watchDirectory: Watch = watch,
	) {}

	async openDirectory(installationId: string): Promise<string> {
		if (this.disposed || installationId.length !== 36 || !UUID.test(installationId)) {
			throw new Error("Invalid feed directory request");
		}
		try {
			const root = join(await physicalDirectory(resolve(this.userData)), "ui-plugin-feeds");
			const rootIdentity = await privateDirectory(root);
			const path = join(root, installationId);
			const installation = await privateDirectory(path);
			await verifyDirectory(path, { root: rootIdentity, installation });
			if (this.disposed) throw new Error();
			this.issued.add(path);
			return path;
		} catch {
			throw new Error("Unable to open feed directory");
		}
	}

	subscribe(path: string, name: string, publish: Publish): () => void {
		if (this.disposed) return () => {};
		const validName = isUiPluginFeedId(name);
		if (!validName || !this.issued.has(path)) {
			publish(validName ? WATCH_UNAVAILABLE : { status: "unavailable", reason: "undeclared" });
			return () => {};
		}
		const filename = uiPluginFeedFilename(name);
		let directory = this.directories.get(path);
		if (!directory) {
			directory = { path, feeds: new Map(), retryMs: WINDOW_MS };
			this.directories.set(path, directory);
		}
		let feed = directory.feeds.get(filename);
		const first = !feed;
		if (!feed) {
			feed = { listeners: new Set(), reading: false, pending: false };
			directory.feeds.set(filename, feed);
		}
		// Distinct subscriptions may supply the same publish function.
		const listener: Publish = (snapshot) => publish(snapshot);
		feed.listeners.add(listener);
		if (feed.snapshot) listener(feed.snapshot);
		else if (first && directory.run?.identity) void this.refresh(directory, directory.run, filename, feed);
		else if (directory.retryMs > WINDOW_MS) this.publish(feed, WATCH_UNAVAILABLE);
		else if (!directory.run) void this.start(directory);
		return () => {
			if (!feed.listeners.delete(listener) || feed.listeners.size > 0) return;
			this.clearWindow(feed);
			directory.feeds.delete(filename);
			if (directory.feeds.size === 0) {
				this.stop(directory);
				this.directories.delete(path);
			}
		};
	}

	dispose(): void {
		this.disposed = true;
		for (const directory of this.directories.values()) {
			this.stop(directory);
			for (const feed of directory.feeds.values()) feed.listeners.clear();
			directory.feeds.clear();
		}
		this.directories.clear();
		this.issued.clear();
	}

	private async start(directory: Directory): Promise<void> {
		const run: WatchRun = {};
		directory.run = run;
		try {
			const identity = await verifyDirectory(directory.path);
			if (directory.run !== run) return;
			const watcher = this.watchDirectory(directory.path, (_event, filename) => {
				if (directory.run !== run || !run.identity) return;
				if (filename === null) {
					for (const [name, feed] of directory.feeds) this.schedule(directory, run, name, feed);
				} else {
					const feed = directory.feeds.get(filename);
					if (feed) this.schedule(directory, run, filename, feed);
					else if (filename === basename(directory.path)) {
						// macOS can report a move as a change under the directory's own name.
						void verifyDirectory(directory.path, run.identity).catch(() => this.invalidate(directory, run));
					}
				}
			});
			run.watcher = watcher;
			watcher.on("error", () => this.invalidate(directory, run));
			watcher.on("close", () => this.invalidate(directory, run));
			await verifyDirectory(directory.path, identity);
			if (directory.run !== run) return;
			run.identity = identity;
		} catch {
			this.invalidate(directory, run);
			return;
		}
		for (const [filename, feed] of directory.feeds) void this.refresh(directory, run, filename, feed);
		this.checkWatchDirectory(directory, run);
	}

	/** A native watch can stay quiet when its directory moves (notably on Windows). */
	private checkWatchDirectory(directory: Directory, run: WatchRun): void {
		if (directory.run !== run) return;
		run.check = setTimeout(() => {
			void verifyDirectory(directory.path, run.identity).then(
				() => this.checkWatchDirectory(directory, run),
				() => this.invalidate(directory, run),
			);
		}, WATCH_CHECK_MS).unref();
	}

	private invalidate(directory: Directory, run: WatchRun): void {
		if (directory.run !== run) return;
		this.stop(directory);
		directory.retry = setTimeout(() => {
			directory.retry = undefined;
			void this.start(directory);
		}, directory.retryMs);
		directory.retry.unref();
		directory.retryMs = Math.min(directory.retryMs * 2, MAX_RETRY_MS);
		for (const feed of directory.feeds.values()) this.publish(feed, WATCH_UNAVAILABLE);
	}

	private stop(directory: Directory): void {
		const run = directory.run;
		directory.run = undefined;
		clearTimeout(run?.check);
		run?.watcher?.close();
		clearTimeout(directory.retry);
		directory.retry = undefined;
		for (const feed of directory.feeds.values()) {
			this.clearWindow(feed);
			feed.reading = false;
		}
	}

	private clearWindow(feed: Feed): void {
		clearTimeout(feed.window);
		feed.window = undefined;
		feed.pending = false;
	}

	private schedule(directory: Directory, run: WatchRun, filename: string, feed: Feed): void {
		if (feed.window || feed.pending) return;
		// Start a window on the first event, not the last, so continuous writes still publish.
		feed.window = setTimeout(() => {
			feed.window = undefined;
			if (feed.reading) feed.pending = true;
			else void this.refresh(directory, run, filename, feed);
		}, WINDOW_MS);
		feed.window.unref();
	}

	private async refresh(directory: Directory, run: WatchRun, filename: string, feed: Feed): Promise<void> {
		const active = () => directory.run === run && directory.feeds.get(filename) === feed;
		const identity = run.identity;
		if (!active() || !identity) return;
		feed.reading = true;
		try {
			let snapshot: Awaited<ReturnType<typeof readSnapshot>>;
			try {
				await verifyDirectory(directory.path, identity);
				if (!active()) return;
				snapshot = await readSnapshot(join(directory.path, filename), identity, active);
				if (!active()) return;
				await verifyDirectory(directory.path, identity);
			} catch {
				if (active()) this.invalidate(directory, run);
				return;
			}
			if (snapshot && active()) {
				if (snapshot === REPLACED_DURING_OPEN) {
					this.schedule(directory, run, filename, feed);
				} else {
					directory.retryMs = WINDOW_MS;
					this.publish(feed, snapshot);
				}
			}
		} finally {
			if (active()) {
				feed.reading = false;
				if (feed.pending) {
					feed.pending = false;
					void this.refresh(directory, run, filename, feed);
				}
			}
		}
	}

	private publish(feed: Feed, snapshot: UiPluginFeedSnapshot): void {
		if (isDeepStrictEqual(feed.snapshot, snapshot)) return;
		feed.snapshot = snapshot;
		for (const listener of [...feed.listeners]) if (feed.listeners.has(listener)) listener(snapshot);
	}
}
