import { execFileSync } from "node:child_process";
import { EventEmitter } from "node:events";
import * as fs from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { type UiPluginFeedSnapshot, uiPluginFeedFilename } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PluginFeedWatchers } from "./plugin-feeds";

vi.mock("node:fs/promises", async (importOriginal) => {
	const original = await importOriginal<typeof fs>();
	return { ...original, open: vi.fn(original.open) };
});

const testRoot = resolve(import.meta.dirname, "../../../../../.local/tmp/ui-plugin-feeds");
const installationId = "f525560f-82d7-4954-8f57-c6ffa2493bc3";
const otherInstallationId = "f525560f-82d7-4954-8f57-c6ffa2493bc4";
const watchUnavailable = { status: "unavailable", reason: "watchUnavailable" };
const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
let userData: string;
let watchers: PluginFeedWatchers;

class TestWatcher extends EventEmitter {
	close() {
		this.emit("close");
	}
}

function controlledWatchers() {
	const handles: TestWatcher[] = [];
	let change!: (event: "rename" | "change", filename: string | null) => void;
	const watch = vi.fn((_directory: string, onChange: typeof change) => {
		change = onChange;
		const handle = new TestWatcher();
		handles.push(handle);
		return handle;
	});
	watchers.dispose();
	watchers = new PluginFeedWatchers(userData, watch);
	return { handles, watch, change: (...args: Parameters<typeof change>) => change(...args) };
}

function collect(directory: string, feed = "status") {
	const values: UiPluginFeedSnapshot[] = [];
	const unsubscribe = watchers.subscribe(directory, feed, (value) => values.push(value));
	return { values, latest: () => values.at(-1), unsubscribe };
}

const feedPath = (directory: string, feed = "status") => join(directory, uiPluginFeedFilename(feed));
async function replace(directory: string, data: string, feed = "status") {
	const staging = join(directory, `${feed}.tmp`);
	await fs.writeFile(staging, data);
	await fs.rename(staging, feedPath(directory, feed));
}

beforeEach(async () => {
	await fs.mkdir(testRoot, { recursive: true });
	userData = await fs.mkdtemp(join(testRoot, "instance-"));
	watchers = new PluginFeedWatchers(userData);
});

afterEach(async () => {
	watchers.dispose();
	vi.mocked(fs.open).mockReset();
	vi.restoreAllMocks();
	await fs.rm(userData, { recursive: true, force: true });
});

describe("PluginFeedWatchers", () => {
	it("reads an initial snapshot with its mtime; observes atomic replace, deletion and per-feed recovery", async () => {
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const { mtimeMs } = await fs.stat(feedPath(directory));
		const status = collect(directory);
		const another = collect(directory, "another");
		await vi.waitFor(() => {
			expect(status.latest()).toEqual({ status: "ready", data: { progress: 1 }, updatedAt: mtimeMs });
			expect(another.latest()).toEqual({ status: "waiting" });
		});
		await replace(directory, '{"unrelated":true}', "another");
		await replace(directory, "[1, 2]");
		await vi.waitFor(() => {
			expect(status.latest()).toEqual({ status: "error", reason: "invalidJson" });
			expect(another.latest()).toMatchObject({ status: "ready", data: { unrelated: true } });
		});
		await replace(directory, '{"progress":2}');
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }));
		await fs.unlink(feedPath(directory));
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "waiting" }));
	});

	it("enforces the raw byte limit and rejects malformed UTF-8 before parsing JSON", async () => {
		const directory = await watchers.openDirectory(installationId);
		const max = JSON.stringify({ x: "é".repeat(32764) });
		expect(Buffer.byteLength(max)).toBe(65536);
		await replace(directory, max);
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()?.status).toBe("ready"));
		await replace(directory, `${max} `);
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "error", reason: "tooLarge" }));
		await fs.writeFile(feedPath(directory), Buffer.from([123, 34, 120, 34, 58, 34, 255, 34, 125]));
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "error", reason: "invalidJson" }));
	});

	it("rejects excessively nested objects before publishing, even if under 64 KiB", async () => {
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, `{"data":${"[".repeat(80)}0${"]".repeat(80)}}`);
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "error", reason: "invalidJson" }));
		await replace(directory, '{"progress":2}');
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }));
	});

	it("rejects directory paths not issued by this service and invalid feed names", async () => {
		const directory = await watchers.openDirectory(installationId);
		await expect(watchers.openDirectory("../outside")).rejects.toThrow();
		await expect(watchers.openDirectory(`${installationId}\n`)).rejects.toThrow();
		await expect(watchers.openDirectory(installationId)).resolves.toBe(directory);
		const unissued = join(dirname(directory), otherInstallationId);
		await fs.mkdir(unissued);
		await replace(unissued, '{"doNotRead":true}');
		const outside = collect(unissued);
		const invalid = collect(directory, "../outside");
		await vi.waitFor(() => {
			expect(outside.latest()).toEqual(watchUnavailable);
			expect(invalid.latest()).toEqual({ status: "unavailable", reason: "undeclared" });
		});
	});

	it("refuses symlinked storage roots and installations before any data is read", async () => {
		const outside = join(userData, "outside");
		await fs.mkdir(outside);
		const root = join(userData, "ui-plugin-feeds");
		await fs.symlink(outside, root, "junction");
		await expect(watchers.openDirectory(installationId)).rejects.toThrow();
		expect(await fs.readdir(outside)).toEqual([]);
		await fs.unlink(root);
		await fs.mkdir(root);
		await fs.symlink(outside, join(root, installationId), "junction");
		await expect(watchers.openDirectory(installationId)).rejects.toThrow();
	});

	// Node does not report a watched directory rename on Windows; use the controlled event there.
	it.each(process.platform === "win32" ? ["controlled"] : ["real", "controlled"])(
		"invalidates a %s watcher on installation replacement and does not read through a link",
		async (kind) => {
			const events = kind === "controlled" ? controlledWatchers() : undefined;
			const directory = await watchers.openDirectory(installationId);
			const outside = join(userData, "outside");
			await fs.mkdir(outside);
			await replace(outside, '{"doNotRead":true}');
			await replace(directory, '{"old":true}');
			const status = collect(directory);
			await vi.waitFor(() => expect(status.latest()?.status).toBe("ready"));
			await fs.rename(directory, `${directory}-moved`);
			await fs.symlink(outside, directory, "junction");
			events?.change("rename", installationId);
			await vi.waitFor(() => expect(status.latest()).toEqual(watchUnavailable));
			await delay(400);
			expect(status.latest()).toEqual(watchUnavailable);
			await fs.unlink(directory);
			await fs.mkdir(directory);
			await replace(directory, '{"new":true}');
			await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { new: true } }));
			expect(status.values.filter((state) => state.status === "ready").map((state) => state.data)).toEqual([
				{ old: true },
				{ new: true },
			]);
		},
	);

	it("recovers when a moved directory leaves a quiet watcher attached to the old directory", async () => {
		controlledWatchers();
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 1 } }));

		await fs.rename(directory, `${directory}-moved`);
		await fs.mkdir(directory);
		await replace(directory, '{"progress":2}');
		// A directory move need not emit any event on the old native watcher.
		await vi.waitFor(
			() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }),
			{ timeout: 4500 },
		);
		expect(status.values).toContainEqual(watchUnavailable);
	});

	it.skipIf(process.platform === "win32")(
		"does not open symbolic links, FIFOs or multiply linked files",
		async () => {
			const directory = await watchers.openDirectory(installationId);
			const outside = join(userData, "external.json");
			await fs.writeFile(outside, '{"doNotRead":true}');
			await fs.symlink(outside, feedPath(directory));
			execFileSync("mkfifo", [feedPath(directory, "pipe")]);
			await fs.link(outside, feedPath(directory, "hardlink"));
			const open = vi.mocked(fs.open);
			const status = collect(directory);
			const pipe = collect(directory, "pipe");
			const hardlink = collect(directory, "hardlink");
			await vi.waitFor(() => {
				for (const result of [status, pipe, hardlink]) {
					expect(result.latest()).toEqual({ status: "error", reason: "readFailed" });
				}
			});
			expect(open).not.toHaveBeenCalled();
		},
	);

	it("checks the opened handle before reading", async () => {
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"real":true}');
		const outside = join(userData, "external.json");
		await fs.writeFile(outside, '{"doNotRead":true}');
		const opened = await fs.open(outside);
		const read = vi.spyOn(opened, "read");
		vi.mocked(fs.open).mockResolvedValueOnce(opened);
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "error", reason: "readFailed" }));
		expect(read).not.toHaveBeenCalled();
	});

	it("resamples an atomic replacement during open without publishing a read error", async () => {
		controlledWatchers();
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const oldHandle = await fs.open(feedPath(directory));
		const stat = oldHandle.stat.bind(oldHandle);
		vi.spyOn(oldHandle, "stat").mockImplementationOnce(async (...args) => {
			await replace(directory, '{"progress":2}');
			return Reflect.apply(stat, oldHandle, args);
		});
		vi.mocked(fs.open).mockResolvedValueOnce(oldHandle);
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }));
		expect(status.values.some((value) => value.status === "error")).toBe(false);
	});

	it("publishes new snapshots under continuous writes before the writer stops", async () => {
		const directory = await watchers.openDirectory(installationId);
		const status = collect(directory);
		await vi.waitFor(() => expect(status.latest()).toEqual({ status: "waiting" }));
		for (let progress = 0; progress < 20; progress++) {
			await replace(directory, JSON.stringify({ progress }));
			await delay(50);
		}
		const progress = status.values
			.filter((value) => value.status === "ready")
			.map((value) => value.data.progress);
		expect(progress.length).toBeGreaterThanOrEqual(2);
		expect(progress[0]).toBeLessThan(15);
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ data: { progress: 19 } }));
	});

	it("resyncs if a new write races with the initial read (including events without a filename)", async () => {
		const events = controlledWatchers();
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const opened = await fs.open(feedPath(directory));
		const read = opened.read.bind(opened);
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const readSpy = vi.spyOn(opened, "read").mockImplementationOnce(async (...args) => {
			await hold;
			return Reflect.apply(read, opened, args);
		});
		vi.mocked(fs.open).mockResolvedValueOnce(opened);
		const status = collect(directory);
		try {
			await vi.waitFor(() => expect(readSpy).toHaveBeenCalled());
			await replace(directory, '{"progress":2}');
			events.change("rename", null);
			await delay(350);
		} finally {
			release();
		}
		await vi.waitFor(() => expect(status.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }));
	});

	it("clears stale data on watcher errors, shares subscriptions and resyncs after retry", async () => {
		const events = controlledWatchers();
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const a = collect(directory);
		const b = collect(directory);
		await vi.waitFor(() => expect(a.latest()?.status).toBe("ready"));
		expect(b.latest()).toEqual(a.latest());
		events.handles[0]?.emit("error", new Error("watch failed"));
		expect(a.latest()).toEqual(watchUnavailable);
		expect(b.latest()).toEqual(watchUnavailable);
		a.unsubscribe();
		await replace(directory, '{"progress":2}');
		await vi.waitFor(() => expect(b.latest()).toMatchObject({ status: "ready", data: { progress: 2 } }));
		events.change("rename", "status.tmp");
		events.change("change", uiPluginFeedFilename("status"));
		await delay(350);
		expect(a.values).toHaveLength(2);
		expect(b.values).toHaveLength(3);
		events.handles.at(-1)?.emit("close");
		expect(b.latest()).toEqual(watchUnavailable);
		b.unsubscribe();
		await delay(350);
		expect(events.watch).toHaveBeenCalledTimes(2);
	});

	it.each(["unsubscribe", "dispose"] as const)("suppresses in-flight results on %s", async (method) => {
		const directory = await watchers.openDirectory(installationId);
		await replace(directory, '{"progress":1}');
		const opened = await fs.open(feedPath(directory));
		const read = opened.read.bind(opened);
		let release!: () => void;
		const hold = new Promise<void>((resolve) => {
			release = resolve;
		});
		const readSpy = vi.spyOn(opened, "read").mockImplementationOnce(async (...args) => {
			await hold;
			return Reflect.apply(read, opened, args);
		});
		const close = vi.spyOn(opened, "close");
		vi.mocked(fs.open).mockResolvedValueOnce(opened);
		const status = collect(directory);
		try {
			await vi.waitFor(() => expect(readSpy).toHaveBeenCalled());
			if (method === "unsubscribe") status.unsubscribe();
			else watchers.dispose();
		} finally {
			release();
		}
		await vi.waitFor(() => expect(close).toHaveBeenCalled());
		expect(status.values).toEqual([]);
	});
});
