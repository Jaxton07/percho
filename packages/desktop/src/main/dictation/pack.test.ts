import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it } from "vitest";
import { installPack, packDirectory, verified } from "./pack";

it("rejects corrupt downloads without publishing a partial pack or deleting the existing files", async () => {
	const root = await mkdtemp(join(tmpdir(), "dictation-test-"));
	try {
		const dir = packDirectory(root);
		await mkdir(dir, { recursive: true });
		const file = join(dir, "encoder.int8.onnx");
		await writeFile(file, "corrupt");
		expect(await verified(dir)).toBe(false);
		async function* partial() {
			yield new Uint8Array(10);
		}
		await expect(installPack(root, partial(), new AbortController().signal, () => {})).rejects.toThrow();
		expect(await readFile(file, "utf8")).toBe("corrupt");
		expect(await readdir(join(root, "dictation"))).toHaveLength(1);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
