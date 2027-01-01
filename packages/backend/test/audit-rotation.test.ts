import { existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LanAuditLog } from "../src/lan/audit";
import { PermissionAuditLog, permissionAuditPath } from "../src/permissions/audit";
import { recordInstance } from "./helpers/record-instance";

const max = 1024 * 1024;
const keep = 512 * 1024;
const t = "2026-09-07T00:00:00.000Z";
const line = (value: object) => `${JSON.stringify(value)}\n`;

let dir: string;
beforeEach(() => {
	dir = recordInstance();
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const lanRecord = (path: string) => {
	const log = new LanAuditLog(path);
	const entry = (text: string) => ({ t, ip: "127.0.0.1", action: "prompt", target: "fixture", result: text });
	return { entry, record: (text: string) => log.record(entry(text)) };
};
const permissionRecord = (path: string) => {
	const log = new PermissionAuditLog(path);
	const entry = (text: string) => ({
		t,
		tool: "write",
		action: "ask" as const,
		text,
		boundary: "outside-write" as const,
	});
	return { entry, record: (text: string) => log.record(entry(text)) };
};

describe.each([
	["LAN", (root: string) => join(root, "lan-audit.jsonl"), lanRecord],
	["Permission", permissionAuditPath, permissionRecord],
] as const)("%s audit rotation", (_domain, auditPath, create) => {
	it("keeps the newest complete mixed-width records within 512 KiB", () => {
		const path = auditPath(dir);
		const log = create(path);
		const records = Array.from({ length: 300 }, (_, i) =>
			log.entry(`${i}: English + ${"审计🙂".repeat(600)}\nend`),
		);
		writeFileSync(path, records.map(line).join(""));
		log.record("after rotation");
		records.push(log.entry("after rotation"));
		const content = readFileSync(path);
		expect(content.byteLength).toBeLessThanOrEqual(keep);
		expect(content.at(-1)).toBe(10);
		const actual = content
			.toString("utf8")
			.trimEnd()
			.split("\n")
			.map((row) => JSON.parse(row));
		expect(actual.length).toBeGreaterThan(1);
		expect(actual).toEqual(records.slice(-actual.length));
		expect(
			content.byteLength + Buffer.byteLength(line(records[records.length - actual.length - 1])),
		).toBeGreaterThan(keep);
	});

	it("preserves a row starting exactly at the tail boundary and does not rotate at exactly 1 MiB", () => {
		const path = auditPath(dir);
		const log = create(path);
		const padding = Buffer.byteLength(line(log.entry("")));
		const latest = line(log.entry("last"));
		const kept = line(log.entry("x".repeat(keep - padding - Buffer.byteLength(latest))));
		const older = line(log.entry("y".repeat(max - keep - padding)));
		writeFileSync(path, older + kept);
		log.record("last");
		expect(readFileSync(path, "utf8")).toBe(older + kept + latest);
		const extra = line(log.entry("y".repeat(max - keep + 1 - padding)));
		writeFileSync(path, extra + kept);
		log.record("last");
		expect(readFileSync(path, "utf8")).toBe(kept + latest);
	});

	it("drops an oversized single record instead of leaving a partial line; writes remain best effort", () => {
		const path = auditPath(dir);
		const log = create(path);
		log.record("中".repeat(Math.ceil(max / 3)));
		expect(readFileSync(path).length).toBe(0);
		log.record("next row");
		expect(readFileSync(path, "utf8")).toBe(line(log.entry("next row")));
		const absent = auditPath(join(dir, "absent"));
		expect(() => create(absent).record("not persisted")).not.toThrow();
		expect(existsSync(absent)).toBe(false);
	});
});
