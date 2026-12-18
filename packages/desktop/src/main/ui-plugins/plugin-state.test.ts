import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { JsonStore } from "@percho/backend";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PLUGIN_STATE_MAX_BYTES, PluginStateStore } from "./plugin-state";

const testRoot = resolve(import.meta.dirname, "../../../../../.local/tmp/pr-164-plugin-state");
let directory: string;
let store: PluginStateStore;
const file = (name: string) => join(directory, `${name}.json`);
const disk = (name: string) => JSON.parse(readFileSync(file(name), "utf8"));
const set = (key: string, value: unknown) => ({ key, json: JSON.stringify(value) });

function deferred() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

beforeEach(() => {
	mkdirSync(testRoot, { recursive: true });
	directory = mkdtempSync(join(testRoot, "store-"));
	store = new PluginStateStore(directory);
	vi.useFakeTimers();
});
afterEach(async () => {
	await store.shutdown().catch(() => undefined);
	vi.restoreAllMocks();
	vi.useRealTimers();
	rmSync(directory, { recursive: true, force: true });
});

describe("PluginStateStore", () => {
	it("loads once and gives reloads the latest accepted state before it is saved", async () => {
		const read = vi.spyOn(JsonStore.prototype, "readStrict");
		writeFileSync(file("demo"), '{"offset":{"x":1},"bad key":2,"constructor":3}');
		const first = await store.read("demo");
		expect(first).toEqual({ offset: { x: 1 }, constructor: 3 });
		(first.offset as { x: number }).x = 5;
		writeFileSync(file("demo"), '{"external":1}');
		await store.apply("demo", [set("muted", true)]);
		await store.apply("other", [set("offset", 10)]);
		const expected = { offset: { x: 1 }, constructor: 3, muted: true };
		expect(await store.read("demo")).toEqual(expected);
		expect(await store.read("other")).toEqual({ offset: 10 });
		expect(read).toHaveBeenCalledTimes(2);
		expect(disk("demo")).toEqual({ external: 1 });
		expect(existsSync(file("other"))).toBe(false);
		await store.shutdown();
		const restarted = new PluginStateStore(directory);
		expect(await restarted.read("demo")).toEqual(expected);
		await restarted.shutdown();
	});

	it("merges concurrent patches on a corrupt file and distinguishes delete, null and an empty patch", async () => {
		const read = vi.spyOn(JsonStore.prototype, "readStrict");
		writeFileSync(file("broken"), "{not json");
		const [initial] = await Promise.all([
			store.read("broken"),
			store.apply("broken", [set("remove-me", 1), set("null", null)]),
			store.apply("broken", [set("keep", ""), { key: "remove-me" }]),
			store.apply("broken", []),
		]);
		expect(initial).toEqual({});
		expect(await store.read("broken")).toEqual({ keep: "", null: null });
		expect(read).toHaveBeenCalledOnce();
		await store.apply("empty", []);
		expect(await store.read("missing")).toEqual({});
		await store.apply("broken", [{ key: "keep" }, { key: "null" }]);
		expect(await store.read("broken")).toEqual({});
		await store.shutdown();
		expect(disk("broken")).toEqual({});
		expect(existsSync(file("empty"))).toBe(false);
		expect(existsSync(file("missing"))).toBe(false);
	});

	it("only repairs corrupt data after a patch, even if that patch has no effect on the fallback", async () => {
		writeFileSync(file("read-only"), "{");
		writeFileSync(file("repair"), "{");
		expect(await store.read("read-only")).toEqual({});
		await store.apply("repair", [{ key: "missing" }]);
		await store.shutdown();
		expect(readFileSync(file("read-only"), "utf8")).toBe("{");
		expect(disk("repair")).toEqual({});
	});

	it("rejects invalid IPC inputs before applying any part of a patch", async () => {
		const read = vi.spyOn(JsonStore.prototype, "readStrict");
		for (const name of ["../escape", "A", "", "a/b", "..\\x"]) {
			await expect(store.apply(name, [set("k", 1)])).rejects.toThrow("Invalid plugin name");
		}
		expect(await store.read("../escape")).toEqual({});
		for (const key of ["", "__proto__", "../k", "a b", "x".repeat(65)]) {
			await expect(store.apply("demo", [set("ok", 1), set(key, 1)])).rejects.toThrow("Invalid state key");
		}
		for (const bad of [
			undefined,
			null,
			[],
			{ key: "k", json: undefined },
			{ key: "k", json: false },
			{ key: "k", json: "{" },
		]) {
			await expect(store.apply("demo", [set("ok", 1), bad])).rejects.toThrow("Invalid state");
		}
		await expect(store.apply("demo", {})).rejects.toThrow("Invalid state patch");
		expect(read).not.toHaveBeenCalled();
		expect(await store.read("demo")).toEqual({});
	});

	it("applies the distinct final key quota atomically", async () => {
		await store.apply(
			"demo",
			Array.from({ length: 64 }, (_, i) => set(`k${i}`, i)),
		);
		const initial = await store.read("demo");
		await expect(store.apply("demo", [set("k0", 100), set("extra", 1)])).rejects.toThrow(
			"Too many state keys",
		);
		expect(await store.read("demo")).toEqual(initial);
		await store.apply("demo", [set("extra", 1), set("extra", 2), { key: "k0" }]);
		const next = await store.read("demo");
		expect(Object.keys(next)).toHaveLength(64);
		expect(next).toMatchObject({ extra: 2, k1: 1 });
		expect(next).not.toHaveProperty("k0");
	});

	it("checks the exact bytes written, not JSON characters or intermediate patch sizes", async () => {
		const max = "é".repeat((PLUGIN_STATE_MAX_BYTES - Buffer.byteLength('{"x":""}')) / 2);
		await store.apply("demo", [set("x", `${max}é`), set("x", max)]);
		await expect(store.apply("demo", [set("x", `${max}é`), { key: "unused" }])).rejects.toThrow("exceeds");
		expect(await store.read("demo")).toEqual({ x: max });
		await store.shutdown();
		expect(readFileSync(file("demo")).length).toBe(PLUGIN_STATE_MAX_BYTES);
		expect(disk("demo")).toEqual({ x: max });
	});

	it("debounces to one unref'd write 300 ms after the last update", async () => {
		const timer = vi.spyOn(globalThis, "setTimeout");
		const write = vi.spyOn(JsonStore.prototype, "write");
		await store.apply("demo", [set("a", 1)]);
		expect(timer.mock.results.at(-1)?.value.hasRef()).toBe(false);
		await vi.advanceTimersByTimeAsync(299);
		expect(write).not.toHaveBeenCalled();
		await store.apply("demo", [set("b", 2)]);
		expect(vi.getTimerCount()).toBe(1);
		await vi.advanceTimersByTimeAsync(299);
		expect(write).not.toHaveBeenCalled();
		await vi.advanceTimersByTimeAsync(1);
		await store.shutdown();
		expect(write).toHaveBeenCalledOnce();
		expect(disk("demo")).toEqual({ a: 1, b: 2 });
	});

	it("coalesces 120 frames of state updates without delaying another plugin's write", async () => {
		const write = vi.spyOn(JsonStore.prototype, "write");
		const frames = 120;
		const frameIntervalMs = 15;
		await store.apply("other", [set("enabled", true)]);
		for (let frame = 0; frame < frames; frame++) {
			if (frame > 0) await vi.advanceTimersByTimeAsync(frameIntervalMs);
			if (frame === 300 / frameIntervalMs) {
				expect(write).toHaveBeenCalledOnce();
				await write.mock.results[0]?.value;
				expect(disk("other")).toEqual({ enabled: true });
			}
			await store.apply("demo", [set("x", frame), set("y", -frame), set("visible", frame % 2 === 1)]);
		}

		expect(write).toHaveBeenCalledOnce();
		expect(existsSync(file("demo"))).toBe(false);
		await vi.advanceTimersByTimeAsync(299);
		expect(write).toHaveBeenCalledOnce();
		await vi.advanceTimersByTimeAsync(1);
		expect(write).toHaveBeenCalledTimes(2);
		await store.shutdown();
		expect(write).toHaveBeenCalledTimes(2);
		expect(disk("demo")).toEqual({ x: 119, y: -119, visible: true });
	});

	it("coalesces edits while a write is blocked, even if their timers have expired", async () => {
		const first = deferred();
		const write = vi.spyOn(JsonStore.prototype, "write").mockReturnValueOnce(first.promise);
		try {
			await store.apply("demo", [set("a", 1)]);
			await vi.advanceTimersByTimeAsync(300);
			await store.apply("demo", [set("b", 2)]);
			await vi.advanceTimersByTimeAsync(300);
			await store.apply("demo", [set("b", 3)]);
			await vi.advanceTimersByTimeAsync(300);
			expect(write).toHaveBeenCalledOnce();
		} finally {
			first.resolve();
		}
		await vi.advanceTimersByTimeAsync(0);
		expect(write).toHaveBeenCalledTimes(2);
		await store.shutdown();
		expect(disk("demo")).toEqual({ a: 1, b: 3 });
	});

	it("shuts down only after an admitted patch and an in-flight write, then flushes latest data", async () => {
		const first = deferred();
		const write = vi.spyOn(JsonStore.prototype, "write").mockReturnValueOnce(first.promise);
		try {
			await store.apply("demo", [set("a", 1)]);
			await vi.advanceTimersByTimeAsync(300);
			const admitted = store.apply("demo", [set("b", 2)]);
			const closing = store.shutdown();
			await expect(store.apply("demo", [set("late", 1)])).rejects.toThrow("shutting down");
			await admitted;
			const done = vi.fn();
			void closing.then(done, done);
			await vi.advanceTimersByTimeAsync(300);
			expect(done).not.toHaveBeenCalled();
			expect(write).toHaveBeenCalledOnce();
		} finally {
			first.resolve();
		}
		await store.shutdown();
		expect(write).toHaveBeenCalledTimes(2);
		expect(disk("demo")).toEqual({ a: 1, b: 2 });
		expect(vi.getTimerCount()).toBe(0);
	});

	it("rejects non-corruption read failures without saving, but allows the next load to retry", async () => {
		const read = vi.spyOn(JsonStore.prototype, "readStrict");
		const write = vi.spyOn(JsonStore.prototype, "write");
		mkdirSync(file("demo"));
		await Promise.all([
			expect(store.apply("demo", [set("rejected", 1)])).rejects.toMatchObject({ code: "EISDIR" }),
			expect(store.read("demo")).rejects.toMatchObject({ code: "EISDIR" }),
		]);
		expect(read).toHaveBeenCalledOnce();
		rmSync(file("demo"), { recursive: true });
		writeFileSync(file("demo"), '{"keep":1}');
		await vi.advanceTimersByTimeAsync(300);
		expect(write).not.toHaveBeenCalled();
		expect(disk("demo")).toEqual({ keep: 1 });
		await store.apply("demo", [set("new", 2)]);
		await store.shutdown();
		expect(read).toHaveBeenCalledTimes(2);
		expect(disk("demo")).toEqual({ keep: 1, new: 2 });
	});

	it("keeps accepted state after a failed write, without auto-retrying or clobbering disk", async () => {
		const write = vi.spyOn(JsonStore.prototype, "write").mockRejectedValue(new Error("disk unavailable"));
		writeFileSync(file("demo"), '{"keep":1}');
		await store.apply("demo", [set("new", 2)]);
		await vi.advanceTimersByTimeAsync(900);
		expect(write).toHaveBeenCalledOnce();
		expect(await store.read("demo")).toEqual({ keep: 1, new: 2 });
		expect(disk("demo")).toEqual({ keep: 1 });
		await expect(store.shutdown()).rejects.toThrow("disk unavailable");
		expect(write).toHaveBeenCalledTimes(2);
		expect(disk("demo")).toEqual({ keep: 1 });
	});
});
