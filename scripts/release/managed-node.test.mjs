import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { verifyManagedNodeArchive } from "./managed-node.mjs";

test("release verification rejects a wrong executable digest even when archive digest matches", async () => {
	const parent = resolve(".local/tmp/ssh-managed-node/distribution");
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, "verify-test-"));
	try {
		await mkdir(join(root, "node-v24.12.0-linux-x64/bin"), { recursive: true });
		await writeFile(join(root, "node-v24.12.0-linux-x64/bin/node"), "test executable");
		const archive = join(root, "node.tar.gz");
		execFileSync("tar", ["-czf", archive, "-C", root, "node-v24.12.0-linux-x64/bin/node"]);
		const { readFile } = await import("node:fs/promises");
		const data = await readFile(archive);
		const item = {
			arch: "x64",
			version: "24.12.0",
			bytes: data.length,
			sha256: createHash("sha256").update(data).digest("hex"),
			executableSha256: "0".repeat(64),
		};
		await assert.rejects(verifyManagedNodeArchive(archive, item), /executable SHA256/);
		item.executableSha256 = createHash("sha256").update("test executable").digest("hex");
		await verifyManagedNodeArchive(archive, item);
		item.bytes++;
		await assert.rejects(verifyManagedNodeArchive(archive, item), /size/);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
