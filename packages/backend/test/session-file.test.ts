import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { expect, it } from "vitest";
import { readMediaFile } from "../src/session/media-file";

it("reads versioned local media outside the workspace and refuses replacements", async () => {
	const dir = resolve("../../.local/tmp/chat-media/files");
	await mkdir(dir, { recursive: true });
	const root = await mkdtemp(join(dir, "case-"));
	try {
		const cwd = join(root, "project");
		await mkdir(cwd);
		const target = "clip%201.mp4",
			file = join(cwd, "clip 1.mp4");
		await writeFile(file, "0000ftypisom12345678");
		const { version, size } = await readMediaFile(cwd, { target });
		expect(size).toBe(20);
		expect((await readMediaFile(cwd, { target, version, offset: 4 })).data).toBe(
			Buffer.from("ftypisom12345678").toString("base64"),
		);
		await writeFile(file, "0000ftypisomchanged");
		await expect(readMediaFile(cwd, { target, version, offset: 0 })).rejects.toThrow();
		const outside = join(root, "other.mp4");
		await writeFile(outside, "0000ftypisom12345678");
		expect((await readMediaFile(cwd, { target: outside })).size).toBe(20);
		expect((await readMediaFile(cwd, { target: "../other.mp4" })).size).toBe(20);
		expect((await readMediaFile(cwd, { target: "%2e%2e/other.mp4" })).size).toBe(20);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
