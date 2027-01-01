import { appendFileSync, renameSync, writeFileSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { readAppendableSessionHeader, readSessionHeader } from "../src/session/session-header";

it("accepts appends while reading a live child but rejects a rewritten header or replaced file", async () => {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/ssh-subagent-header");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const path = join(root, "child.jsonl");
	const header = (id: string) =>
		`${JSON.stringify({ type: "session", id, cwd: "/project", timestamp: "2026-01-01T00:00:00Z" })}\n`;
	const append = () => appendFileSync(path, '{"type":"message"}\n');
	async function duringRead(read: typeof readSessionHeader, mutate: () => void) {
		await writeFile(path, header("original"));
		let first = true;
		return read(path, () => {
			if (!first) return;
			first = false;
			mutate();
		});
	}
	try {
		await expect(duringRead(readSessionHeader, append)).resolves.toMatchObject({ status: "unknown" });
		await expect(duringRead(readAppendableSessionHeader, append)).resolves.toMatchObject({
			status: "valid",
			meta: { sessionId: "original" },
		});
		await expect(
			duringRead(readAppendableSessionHeader, () => {
				writeFileSync(path, header("rewritten"));
				append();
			}),
		).resolves.toMatchObject({ status: "unknown" });
		await expect(
			duringRead(readAppendableSessionHeader, () => {
				renameSync(path, join(root, "old.jsonl"));
				writeFileSync(path, header("original"));
				append();
			}),
		).resolves.toMatchObject({ status: "unknown" });
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});

it("accepts a complete header without a newline and bounds reads for oversized headers", async () => {
	const root = resolve(
		import.meta.dirname,
		"../../../.local/tmp/session-archive-catalog/final-identity/header",
	);
	await rm(root, { recursive: true, force: true });
	await mkdir(root, { recursive: true });
	const path = join(root, "session.jsonl");
	try {
		const header = { type: "session", id: "id", cwd: "/project", timestamp: "2024-01-01T00:00:00Z" };
		await writeFile(path, JSON.stringify(header));
		const result = await readSessionHeader(path);
		expect(result.status).toBe("valid");
		if (result.status === "valid") expect(result.meta.messageCount).toBeUndefined();
		await writeFile(path, JSON.stringify({ ...header, padding: "x".repeat(100_000) }));
		let bytes = 0;
		expect(
			(
				await readSessionHeader(path, (n) => {
					bytes += n;
				})
			).status,
		).toBe("ambiguous");
		expect(bytes).toBe(64 * 1024);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
