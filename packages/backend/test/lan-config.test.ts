import { mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LanConfigService } from "../src/lan/config";
import { recordInstance } from "./helpers/record-instance";

let dir: string;
let path: string;
beforeEach(() => {
	dir = recordInstance();
	path = join(dir, "lan-observer.json");
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const defaults = { enabled: false, port: 7331, token: null, remoteControl: false };

describe("LAN config persistence", () => {
	it.each(["{broken", "null", "[]", '{"unrelated":true}'])(
		"protects unreadable input %s and retries",
		async (source) => {
			await writeFile(path, source);
			const config = new LanConfigService(path);
			const changed = vi.fn();
			config.onChanged(changed);
			expect(await config.load()).toEqual(defaults);
			await expect(config.save({ remoteControl: true })).rejects.toThrow();
			expect(await readFile(path, "utf8")).toBe(source);
			expect(config.cached()).toEqual(defaults);
			expect(changed).not.toHaveBeenCalled();
			await writeFile(path, '{"enabled":true,"port":8123,"token":"fixture"}');
			const expected = { enabled: true, port: 8123, token: "fixture", remoteControl: true };
			expect(await config.save({ remoteControl: true })).toEqual(expected);
			expect(changed).toHaveBeenCalledExactlyOnceWith({ previous: defaults, current: expected });
			expect(await new LanConfigService(path).load()).toEqual(expected);
		},
	);

	it("merges independent and concurrent updates against the latest disk value", async () => {
		const config = new LanConfigService(path);
		expect(await config.save({ port: 7000 })).toEqual({ ...defaults, port: 7000 });
		await writeFile(path, '{"enabled":true,"port":8000,"token":"external","newField":42}');
		const remote = config.save({ remoteControl: true });
		const port = new LanConfigService(path).save({ port: 9000 });
		const [afterRemote, afterPort] = await Promise.all([remote, port]);
		expect(afterRemote).toEqual({ enabled: true, port: 8000, token: "external", remoteControl: true });
		expect(afterPort).toEqual({ enabled: true, port: 9000, token: "external", remoteControl: true });
		expect(JSON.parse(await readFile(path, "utf8"))).toEqual({ ...afterPort, newField: 42 });
		expect(await new LanConfigService(path).load()).toEqual(afterPort);
	});

	it("a filesystem read failure cannot publish state or prevent the next save", async () => {
		await mkdir(path);
		const config = new LanConfigService(path);
		const changed = vi.fn();
		config.onChanged(changed);
		await expect(config.save({ enabled: true })).rejects.toThrow();
		expect(config.cached()).toBeNull();
		expect(changed).not.toHaveBeenCalled();
		await rm(path, { recursive: true });
		expect(await config.save({ port: 8001 })).toEqual({ ...defaults, port: 8001 });
	});
});
