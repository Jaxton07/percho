import {
	appendFile,
	mkdir,
	mkdtemp,
	readdir,
	readFile,
	rm,
	stat,
	symlink,
	writeFile,
} from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyTranscript, reduceEvent, type SessionEvent } from "@percho/shared";
import { afterEach, expect, it } from "vitest";
import { SessionTraces } from "../src/session/traces";

const roots: string[] = [];
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
async function directory() {
	const base = fileURLToPath(
		new URL("../../../.local/tmp/general-optimization/lifecycle/trace-resources/", import.meta.url),
	);
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	roots.push(root);
	return root;
}

it("limits encoded UTF-8 bytes rather than JavaScript string length", async () => {
	const root = await directory();
	const traces = new SessionTraces();
	await traces.start("unicode", root);
	traces.recordCustom("unicode", "large", { text: "中".repeat(200_000) });
	await traces.stop("unicode");
	const text = await readFile(join(root, "traces/trace-unicode.jsonl"), "utf8");
	expect(Buffer.byteLength(text)).toBeLessThan(1024);
	expect(text.trim().split("\n").map(JSON.parse)).toContainEqual(
		expect.objectContaining({ type: "trace_gap", originalType: "trace_custom", _truncated: true }),
	);
});

it("keeps dense JSON below the event limit instead of charging numeric values as full snapshots", async () => {
	const root = await directory();
	const traces = new SessionTraces();
	await traces.start("dense", root);
	traces.recordCustom("dense", "numbers", { items: Array(30_000).fill(1) });
	await traces.stop("dense");
	await traces.disposeAll();
	const rows = (await readFile(join(root, "traces/trace-dense.jsonl"), "utf8"))
		.trim()
		.split("\n")
		.map(JSON.parse);
	expect(rows.find((row) => row.kind === "numbers")?.data.items).toHaveLength(30_000);
	expect(rows.some((row) => row.type === "trace_gap")).toBe(false);
});

it("keeps JSONL replayable after an unencodable custom observation", async () => {
	const root = await directory();
	const traces = new SessionTraces();
	const circular: { self?: object } = {};
	circular.self = circular;
	await traces.start("replay", root);
	traces.recordCustom("replay", "before", null);
	traces.recordCustom("replay", "circular", circular);
	traces.recordCustom("replay", "after", { ok: true });
	await traces.stop("replay");
	await traces.disposeAll();
	const rows = (await readFile(join(root, "traces/trace-replay.jsonl"), "utf8"))
		.trim()
		.split("\n")
		.map(JSON.parse);
	expect(rows).toContainEqual(expect.objectContaining({ kind: "before", data: null }));
	expect(rows).toContainEqual(expect.objectContaining({ type: "trace_gap", reason: "serialize_failed" }));
	expect(rows).toContainEqual(expect.objectContaining({ kind: "after", data: { ok: true } }));
	const initial = emptyTranscript();
	expect(rows.reduce((state, event) => reduceEvent(state, event as SessionEvent), initial)).toBe(initial);
});

it("bounds all sessions including a stalled append and resumes with recent events and a gap", async () => {
	const root = await directory();
	let release!: () => void;
	const stalled = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered = false;
	const traces = new SessionTraces({
		limits: { maxBufferBytes: 8192, batchBytes: 1024 },
		io: {
			append: async (file: string, data: Buffer) => {
				entered = true;
				await stalled;
				await appendFile(file, data);
			},
		},
	});
	try {
		await traces.start("one", root);
		await traces.start("two", root);
		traces.recordCustom("one", "first", { text: "a".repeat(1500) });
		await expect.poll(() => entered).toBe(true);
		for (let i = 0; i < 100; i++) {
			traces.recordCustom(i % 2 ? "one" : "two", "progress", { i, text: "中".repeat(150) });
		}
		expect(traces.snapshot().queuedBytes + traces.snapshot().inFlightBytes).toBeLessThanOrEqual(8192);
		expect(traces.snapshot().inFlightBytes).toBeGreaterThan(0);
		expect(traces.snapshot().droppedEvents).toBeGreaterThan(0);
	} finally {
		release();
		await traces.disposeAll();
	}
	const one = await readFile(join(root, "traces/trace-one.jsonl"), "utf8");
	const two = await readFile(join(root, "traces/trace-two.jsonl"), "utf8");
	expect(one).toContain('"i":99');
	expect(two).toContain('"i":98');
	expect(one + two).toContain('"type":"trace_gap"');
	expect(traces.snapshot().queuedBytes + traces.snapshot().inFlightBytes).toBe(0);
});

it("reclaims old unopened projects within one disk budget without touching session history", async () => {
	const root = await directory();
	const old = join(root, "sessions-subagents", "old-project", "traces");
	await mkdir(old, { recursive: true });
	for (let i = 0; i < 3; i++) await writeFile(join(old, `trace-old-${i}.jsonl`), "x".repeat(900));
	const history = join(root, "sessions-subagents", "old-project", "history.jsonl");
	await writeFile(history, "KEEP_HISTORY");
	const project = join(root, "sessions", "new-project");
	const traces = new SessionTraces({
		agentDir: root,
		limits: { maxDiskBytes: 2048, segmentBytes: 1024, maxBufferBytes: 8192 },
	});
	await traces.start("new", project);
	traces.record("new", { type: "agent_start" });
	await traces.stop("new");
	await traces.disposeAll();
	let bytes = 0;
	for (const folder of [old, join(project, "traces")]) {
		for (const file of await readdir(folder)) bytes += (await stat(join(folder, file))).size;
	}
	expect(bytes).toBeLessThanOrEqual(2048);
	expect(await readFile(history, "utf8")).toBe("KEEP_HISTORY");
	expect(await readFile(join(project, "traces/trace-new.jsonl"), "utf8")).toContain("agent_start");
});

it("does not write beyond a blocked disk budget and resumes after deletion recovers", async () => {
	const root = await directory();
	const folder = join(root, "sessions", "old", "traces");
	await mkdir(folder, { recursive: true });
	for (let i = 0; i < 3; i++) await writeFile(join(folder, `trace-old-${i}.jsonl`), "x".repeat(900));
	let blocked = true;
	let now = Date.now();
	const traces = new SessionTraces({
		agentDir: root,
		now: () => now,
		limits: { maxDiskBytes: 2048 },
		io: {
			unlink: async (file) => {
				if (blocked) throw new Error("delete denied");
				await rm(file);
			},
		},
	});
	const project = join(root, "sessions", "new");
	await traces.start("new", project);
	traces.record("new", { type: "agent_start" });
	await traces.stop("new");
	expect(traces.snapshot().diskBytes).toBe(2700);
	expect(traces.snapshot().droppedEvents).toBeGreaterThan(0);
	await expect(readFile(join(project, "traces/trace-new.jsonl"))).rejects.toHaveProperty("code", "ENOENT");
	blocked = false;
	now += 6000;
	await traces.start("new", project);
	traces.record("new", { type: "agent_start" });
	await traces.stop("new");
	await traces.disposeAll();
	expect(traces.snapshot().diskBytes).toBeLessThanOrEqual(2048);
	expect(traces.snapshot().inventory).toBe("ready");
	const recovered = await readFile(join(project, "traces/trace-new.jsonl"), "utf8");
	expect(recovered).toContain("agent_start");
	expect(recovered).toContain("diagnostic_loss");
});

it("replaces the old per-session archive count with the global disk budget", async () => {
	const root = await directory();
	const traces = new SessionTraces({ limits: { segmentBytes: 1024, batchBytes: 512 } });
	await traces.start("many", root);
	for (let i = 0; i < 20; i++) traces.recordCustom("many", "part", { i, text: "x".repeat(350) });
	await traces.stop("many");
	await traces.disposeAll();
	const files = await readdir(join(root, "traces"));
	expect(files.length).toBeGreaterThan(6);
	const saved = (await Promise.all(files.map((file) => readFile(join(root, "traces", file), "utf8")))).join(
		"",
	);
	const parts = saved
		.trim()
		.split("\n")
		.filter(Boolean)
		.map(JSON.parse)
		.filter((row) => row.kind === "part");
	expect(parts).toHaveLength(20);
});

it("expires a quiet session without needing another event and preserves time across reopen", async () => {
	const root = await directory();
	const day = 24 * 60 * 60 * 1000;
	let now = Date.parse("2026-01-01T00:00:00Z");
	const options = {
		agentDir: root,
		now: () => now,
		limits: { flushIntervalMs: 10, maintenanceIntervalMs: 20 },
	};
	const first = new SessionTraces(options);
	await first.start("quiet", root);
	first.recordCustom("quiet", "original", { text: "old" });
	await first.stop("quiet");
	await first.disposeAll();
	now += 29 * day;
	const reopened = new SessionTraces(options);
	try {
		await reopened.start("quiet", root);
		reopened.recordCustom("quiet", "recent", { text: "keep" });
		await reopened.stop("quiet");
		now += 2 * day;
		await expect
			.poll(async () => {
				const files = await readdir(join(root, "traces"));
				return (await Promise.all(files.map((file) => readFile(join(root, "traces", file), "utf8")))).join(
					"",
				);
			})
			.not.toContain('"kind":"original"');
		const files = await readdir(join(root, "traces"));
		const text = (await Promise.all(files.map((file) => readFile(join(root, "traces", file), "utf8")))).join(
			"",
		);
		expect(text).toContain('"kind":"recent"');
	} finally {
		await reopened.disposeAll();
	}
});

it("does not revive deleted logs or stop a new instance when an old append settles late", async () => {
	const root = await directory();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let entered = false;
	const traces = new SessionTraces({
		limits: { closeTimeoutMs: 50, batchBytes: 1024 },
		io: {
			append: async (file, data) => {
				entered = true;
				await gate;
				await appendFile(file, data);
			},
		},
	});
	const old = {},
		reopened = {};
	try {
		await traces.start("same", root, old);
		traces.recordCustom("same", "old-instance", { text: "x".repeat(1500) }, old);
		await expect.poll(() => entered).toBe(true);
		await traces.remove("same", join(root, "session.jsonl"));
		expect(traces.snapshot().pendingDeletions).toBe(1);
		await traces.start("same", root, reopened);
		await traces.stop("same", old);
		traces.recordCustom("same", "new-instance", { text: "y".repeat(1500) }, reopened);
		release();
		await expect
			.poll(
				() =>
					traces.snapshot().pendingDeletions +
					traces.snapshot().queuedBytes +
					traces.snapshot().inFlightBytes,
			)
			.toBe(0);
		const saved = await readFile(join(root, "traces/trace-same.jsonl"), "utf8");
		expect(saved).not.toContain('"kind":"old-instance"');
		expect(saved).toContain('"kind":"new-instance"');
	} finally {
		release();
		await traces.disposeAll();
	}
});

it("shares the actual eight MiB limit across twenty concurrent writers, including reserved disk bytes", async () => {
	const root = await directory();
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const traces = new SessionTraces({
		io: {
			append: async (file, data) => {
				await gate;
				await appendFile(file, data);
			},
		},
	});
	try {
		for (let i = 0; i < 20; i++) await traces.start(`worker-${i}`, root);
		traces.recordCustom("worker-0", "first", { text: "x".repeat(200_000) });
		await expect.poll(() => traces.snapshot().reservedDiskBytes).toBeGreaterThan(0);
		for (let i = 0; i < 200; i++) {
			traces.recordCustom(`worker-${i % 20}`, "part", { i, text: "中".repeat(30_000) });
			const snapshot = traces.snapshot();
			expect(snapshot.queuedBytes + snapshot.inFlightBytes).toBeLessThanOrEqual(8 * 1024 ** 2);
		}
		const held = traces.snapshot();
		expect(held.queuedBytes + held.inFlightBytes).toBeGreaterThan(7.8 * 1024 ** 2);
		expect(held.reservedDiskBytes).toBe(held.inFlightBytes);
		expect(held.droppedEvents).toBeGreaterThan(0);
	} finally {
		release();
		await traces.disposeAll();
	}
	const saved = await readFile(join(root, "traces/trace-worker-19.jsonl"), "utf8");
	expect(saved).toContain('"i":199');
	expect(traces.snapshot()).toMatchObject({ queuedBytes: 0, inFlightBytes: 0, reservedDiskBytes: 0 });
});

it("keeps capacity unknown after an incomplete inventory and never spends the missing space", async () => {
	const root = await directory();
	const folder = join(root, "sessions", "old", "traces");
	await mkdir(folder, { recursive: true });
	await writeFile(join(folder, "trace-old.jsonl"), "occupied");
	let blocked = true;
	let now = Date.now();
	const traces = new SessionTraces({
		agentDir: root,
		now: () => now,
		io: {
			stat: async (file) => {
				if (blocked && file.endsWith("trace-old.jsonl")) throw new Error("inventory denied");
				return stat(file);
			},
		},
	});
	try {
		await traces.start("new", join(root, "sessions", "current"));
		traces.record("new", { type: "agent_start" });
		await expect.poll(() => traces.snapshot().droppedEvents).toBeGreaterThan(0);
		expect(traces.snapshot().inventory).toBe("unknown");
		await expect(readFile(join(root, "sessions/current/traces/trace-new.jsonl"))).rejects.toHaveProperty(
			"code",
			"ENOENT",
		);
		blocked = false;
		now += 6000;
		traces.record("new", { type: "agent_start" });
		await traces.stop("new");
		expect(traces.snapshot().inventory).toBe("ready");
		expect(await readFile(join(root, "sessions/current/traces/trace-new.jsonl"), "utf8")).toContain(
			"diagnostic_loss",
		);
	} finally {
		await traces.disposeAll();
	}
});

it("never follows a registered project's symbolic link to reclaim external files", async () => {
	const root = await directory(),
		external = await directory();
	await mkdir(join(root, "sessions"));
	await mkdir(join(external, "traces"));
	const old = join(external, "traces/trace-other.jsonl");
	await writeFile(old, "KEEP_EXTERNAL".repeat(200));
	await symlink(external, join(root, "sessions/project"), "dir");
	const traces = new SessionTraces({ agentDir: root, limits: { maxDiskBytes: 1024 } });
	try {
		await traces.start("new", join(root, "sessions/project"));
		traces.record("new", { type: "agent_start" });
		await traces.stop("new");
		expect(await readFile(old, "utf8")).toBe("KEEP_EXTERNAL".repeat(200));
		expect(traces.snapshot().inventory).toBe("unknown");
	} finally {
		await traces.disposeAll();
	}
});

it("finishes a failed deletion after recovery and clears the stale cleanup error", async () => {
	const root = await directory();
	let blocked = true,
		now = Date.now();
	const traces = new SessionTraces({
		agentDir: root,
		now: () => now,
		limits: { closeTimeoutMs: 20, flushIntervalMs: 10 },
		io: {
			unlink: async (file) => {
				if (blocked) throw new Error("delete denied");
				await rm(file);
			},
		},
	});
	try {
		// Test deletion recovery, not whether a queued write beats the short close deadline.
		const file = join(root, "traces/trace-deleted.jsonl");
		await mkdir(join(root, "traces"));
		await writeFile(file, `${JSON.stringify({ ts: now, type: "agent_start" })}\n`);
		await traces.remove("deleted", join(root, "session.jsonl"));
		await expect.poll(() => traces.snapshot()).toMatchObject({ pendingDeletions: 1, inventory: "blocked" });
		blocked = false;
		now += 6000;
		await expect.poll(() => traces.snapshot().pendingDeletions).toBe(0);
		await expect(stat(file)).rejects.toMatchObject({ code: "ENOENT" });
		expect(traces.snapshot()).toMatchObject({ diskBytes: 0, inventory: "ready", lastError: undefined });
	} finally {
		await traces.disposeAll();
	}
});

it("resumes maintenance after the wall clock is corrected backwards", async () => {
	const root = await directory();
	const project = join(root, "sessions/project");
	let now = Date.parse("2026-02-01T00:00:00Z");
	const traces = new SessionTraces({ agentDir: root, now: () => now, limits: { flushIntervalMs: 10 } });
	try {
		await traces.start("recent", project);
		traces.record("recent", { type: "agent_start" });
		await traces.stop("recent");
		const obsolete = join(project, "traces/trace-obsolete.jsonl");
		await writeFile(
			obsolete,
			`${JSON.stringify({ ts: Date.parse("2025-11-01T00:00:00Z"), type: "agent_start" })}\n`,
		);
		now = Date.parse("2026-01-01T00:00:00Z");
		await expect
			.poll(async () => (await readdir(join(project, "traces"))).some((name) => name.includes("obsolete")), {
				timeout: 250,
			})
			.toBe(false);
		expect(await readFile(join(project, "traces/trace-recent.jsonl"), "utf8")).toContain("agent_start");
	} finally {
		await traces.disposeAll();
	}
});

it("includes segment and loss markers in the actual one MiB write batch limit", async () => {
	const root = await directory();
	const writes: number[] = [];
	const traces = new SessionTraces({
		now: () => 1,
		io: {
			append: async (file, data) => {
				writes.push(data.length);
				await appendFile(file, data);
			},
		},
	});
	const envelope = Buffer.byteLength(
		`${JSON.stringify({ ts: 1, type: "trace_custom", kind: "piece", data: { text: "" } })}\n`,
	);
	const text = "x".repeat(2048 - envelope);
	await traces.start("batch", root);
	for (let i = 0; i < 5000; i++) traces.recordCustom("batch", "piece", { text });
	await traces.stop("batch");
	await traces.disposeAll();
	expect(traces.snapshot().droppedEvents).toBeGreaterThan(0);
	expect(writes.length).toBeGreaterThan(1);
	expect(Math.max(...writes)).toBeLessThanOrEqual(1024 ** 2);
});
