import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { SessionControlStore } from "../src/session/control-store";

let dir: string;
const pause = { reason: "stopped", timestamp: 123 } as const;
beforeEach(() => {
	const root = resolve("../../.local/tmp/session-control-tests");
	mkdirSync(root, { recursive: true });
	dir = mkdtempSync(join(root, "store-"));
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

describe("session controls", () => {
	it("persists permission and pause without overwriting each other", async () => {
		const store = new SessionControlStore(dir);
		await store.setPermission("id", "/session", "fullAccess");
		await store.setPause("id", "/session", pause);
		await store.setPermission("id", "/session", "default");
		expect(await new SessionControlStore(dir).read("id", "/session")).toEqual({
			file: "/session",
			permissionMode: "default",
			pause,
		});
	});

	it("serializes concurrent updates across instances and rejects rebinding or wrong deletion", async () => {
		const a = new SessionControlStore(dir);
		const b = new SessionControlStore(dir);
		await Promise.all([a.setPermission("id", "/one", "fullAccess"), b.setPause("id", "/one", pause)]);
		expect(await a.read("id", "/one")).toEqual({ file: "/one", permissionMode: "fullAccess", pause });
		await expect(b.setPause("id", "/other", null)).rejects.toThrow("identity mismatch");
		await expect(b.remove("id", "/other")).rejects.toThrow("identity mismatch");
		expect(await a.read("id", "/one")).toEqual({ file: "/one", permissionMode: "fullAccess", pause });
		await b.remove("id", "/one");
		expect(await a.read("id")).toEqual({ permissionMode: "default", pause: null });
	});

	it("removes an unbound unavailable pause with an authorized file", async () => {
		const store = new SessionControlStore(dir);
		const unavailable = { reason: "unavailable", timestamp: 123 } as const;
		await store.setPause("id", undefined, unavailable);
		expect(await store.read("id")).toEqual({ permissionMode: "default", pause: unavailable });
		await store.remove("id", "/one");
		expect(await new SessionControlStore(dir).read("id")).toEqual({ permissionMode: "default", pause: null });
		expect(JSON.parse(readFileSync(join(dir, "session-controls.json"), "utf8")).sessions).toEqual({});
	});

	it("allows only unavailable pauses without an identity and binds later", async () => {
		const store = new SessionControlStore(dir);
		const unavailable = { reason: "unavailable", timestamp: 123 } as const;
		await expect(store.setPause("id", undefined, pause)).rejects.toThrow();
		await store.setPause("id", undefined, unavailable);
		expect(await store.permission("id", "/one")).toBe("default");
		await store.setPermission("id", "/one", "fullAccess");
		expect(await store.read("id", "/one")).toEqual({
			file: "/one",
			permissionMode: "fullAccess",
			pause: unavailable,
		});
		await store.setPause("id", undefined, null);
		expect(await store.read("id", "/one")).toEqual({
			file: "/one",
			permissionMode: "fullAccess",
			pause: null,
		});
	});

	it("does not resurrect a deleted record after queued updates", async () => {
		const store = new SessionControlStore(dir);
		await store.setPermission("id", "/one", "fullAccess");
		await Promise.all([store.setPause("id", "/one", pause), store.remove("id", "/one")]);
		expect(await store.read("id")).toEqual({ permissionMode: "default", pause: null });
	});

	it("rejects invalid runtime updates without changing the existing record", async () => {
		const store = new SessionControlStore(dir);
		await store.setPermission("id", "/one", "fullAccess");
		await expect(store.setPermission("id", "/one", "wrong" as never)).rejects.toThrow();
		await expect(store.setPause("id", "/one", { reason: "failed", timestamp: NaN })).rejects.toThrow();
		expect(await store.read("id")).toEqual({ file: "/one", permissionMode: "fullAccess", pause: null });
	});

	it.each([
		{ file: "/one", permissionMode: "invalid" },
		{ file: "/one", permissionMode: "default", pause: { reason: "wrong", timestamp: 1 } },
		{ file: "/one", permissionMode: "default", pause: { reason: "failed", timestamp: -1 } },
		{ file: "/one", permissionMode: "default", pause: { reason: "failed", timestamp: 1, message: 3 } },
		{ permissionMode: "fullAccess", pause: { reason: "unavailable", timestamp: 1 } },
	])("rejects corrupt records without overwriting them %#", async (record) => {
		const path = join(dir, "session-controls.json");
		const original = JSON.stringify({ version: 1, sessions: { id: record } });
		writeFileSync(path, original);
		const store = new SessionControlStore(dir);
		await expect(store.read("id")).rejects.toThrow();
		await expect(store.setPermission("id", "/one", "default")).rejects.toThrow();
		await expect(store.setPause("id", "/one", null)).rejects.toThrow();
		await expect(store.remove("id", "/one")).rejects.toThrow();
		expect(readFileSync(path, "utf8")).toBe(original);
	});
});
