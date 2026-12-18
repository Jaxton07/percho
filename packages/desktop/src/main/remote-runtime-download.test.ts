import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import {
	downloadRuntimeArtifact,
	managedNodeArtifact,
	parseRuntimeManifest,
	type RuntimeArtifact,
} from "./remote-runtime-download";

const roots: string[] = [];
async function directory() {
	const parent = resolve("../../.local/tmp/ssh-remote-runtime/download-tests");
	await mkdir(parent, { recursive: true });
	const root = await mkdtemp(join(parent, "case-"));
	roots.push(root);
	return root;
}
afterEach(async () => {
	await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});
it("selects pinned official Node 24 artifacts for both supported architectures", () => {
	expect(managedNodeArtifact("x64")).toEqual({
		arch: "x64",
		version: "24.24.0",
		asset: "node-v24.24.0-linux-x64.tar.gz",
		url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-x64.tar.gz",
		bytes: 58536341,
		sha256: "dde10a3a9dc4b3a942ecd0aef322dd9ed3ad869eebe7988cfba8101efd6ea937",
		executableSha256: "33a44002e9325102d5c6b62ded489d780fa5de598991538bc3c83187718ce48f",
	});
	expect(managedNodeArtifact("arm64")).toEqual({
		arch: "arm64",
		version: "24.24.0",
		asset: "node-v24.24.0-linux-arm64.tar.gz",
		url: "https://nodejs.org/dist/v24.24.0/node-v24.24.0-linux-arm64.tar.gz",
		bytes: 58151492,
		sha256: "b6f6681e3560e4d61ffbcd6686e25640624276f4b6b28015647bbeee0fb9a5a8",
		executableSha256: "b8f5804352b9aa4f85b08680b5f0f9d98b3fa1f8962ba6666b81bc9d4e1bc04d",
	});
});
const body = Buffer.from("verified artifact");
const artifact: RuntimeArtifact = {
	asset: "percho-runtime-linux-arm64.tar.gz",
	url: "https://github.com/Jaxton07/percho/releases/download/v1.0.0/percho-runtime-linux-arm64.tar.gz",
	bytes: body.length,
	sha256: createHash("sha256").update(body).digest("hex"),
};
it("downloads exactly the trusted bytes, atomically caches them, and revalidates corrupt cache", async () => {
	const root = await directory(),
		request = vi.fn().mockImplementation(async () => new Response(body));
	const signal = new AbortController().signal;
	const first = await downloadRuntimeArtifact(artifact, root, signal, request);
	expect(await downloadRuntimeArtifact(artifact, root, signal, request)).toBe(first);
	expect(request).toHaveBeenCalledTimes(1);
	await writeFile(first, "corrupt");
	await downloadRuntimeArtifact(artifact, root, signal, request);
	expect(request).toHaveBeenCalledTimes(2);
	expect(await readdir(root)).toEqual([`${artifact.sha256}.tar.gz`]);
});
it("reports downloading only when transferring rather than reusing a verified cache", async () => {
	const root = await directory();
	const downloading = vi.fn();
	const request = vi.fn().mockResolvedValue(new Response(body));
	await downloadRuntimeArtifact(artifact, root, new AbortController().signal, request, downloading);
	expect(downloading).toHaveBeenCalledTimes(1);
	downloading.mockClear();
	await downloadRuntimeArtifact(artifact, root, new AbortController().signal, request, downloading);
	expect(downloading).not.toHaveBeenCalled();
});
it("rejects failed, short, excessive, incorrect-digest and cancelled downloads without a partial artifact", async () => {
	for (const response of [
		new Response("failure", { status: 404 }),
		new Response(body.subarray(1)),
		new Response(Buffer.concat([body, body])),
		new Response(Buffer.alloc(body.length)),
		new Response(body, { headers: { "content-length": "1" } }),
	]) {
		const root = await directory();
		await expect(
			downloadRuntimeArtifact(
				artifact,
				root,
				new AbortController().signal,
				vi.fn().mockResolvedValue(response),
			),
		).rejects.toThrow();
		expect(await readdir(root)).toEqual([]);
	}
	const root = await directory(),
		controller = new AbortController();
	controller.abort();
	await expect(
		downloadRuntimeArtifact(artifact, root, controller.signal, vi.fn().mockResolvedValue(new Response(body))),
	).rejects.toThrow();
	expect(await readdir(root)).toEqual([]);
});
it("only accepts fixed official source identities and the supported manifest contract", () => {
	const base = {
		version: 1,
		releaseId: "v1.0.0",
		runtimeVersion: "1.0.0",
		protocol: 3,
		minimumGlibc: "2.35",
		node: ">=22.19.0",
		artifacts: {
			arm64: artifact,
			x64: {
				...artifact,
				asset: artifact.asset.replace("arm64", "x64"),
				url: artifact.url.replaceAll("arm64", "x64"),
			},
		},
	};
	expect(parseRuntimeManifest(base)).toEqual(base);
	expect(() =>
		parseRuntimeManifest({
			...base,
			artifacts: { ...base.artifacts, arm64: { ...artifact, url: "https://mirror.invalid/archive" } },
		}),
	).toThrow();
	expect(() => parseRuntimeManifest({ ...base, releaseId: "latest" })).toThrow();
	expect(() => parseRuntimeManifest({ ...base, protocol: 999 })).toThrow();
});
