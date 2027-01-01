import { chmod, mkdir, mkdtemp, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { APP_CHANNELS, executionContract, OPTIONAL_EXECUTION_METHODS } from "@percho/shared";
import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { PiBackend } from "../src/pi-backend";
import { runtimeLoopback } from "./helpers/runtime-loopback";

const parent = resolve("../../.local/tmp/ssh-project-model/backend-worker");
let root: string;
let home: string;
let agent: string;
let loop: ReturnType<typeof runtimeLoopback>;
beforeAll(async () => {
	await mkdir(parent, { recursive: true });
	root = await mkdtemp(join(parent, "fixture-"));
	home = join(root, "home");
	agent = join(root, "agent");
	vi.stubEnv("HOME", home);
	await mkdir(home, { recursive: true });
	await mkdir(agent, { recursive: true });
	const backend = new Proxy({}, { get: () => () => () => {} }) as PiBackend;
	loop = runtimeLoopback(backend, agent);
	await loop.client.attach("directory-test");
});
afterAll(async () => {
	loop?.close();
	vi.unstubAllEnvs();
	if (root) await rm(root, { recursive: true, force: true });
});

it("exposes a validated optional environment read through the runtime and lists literal children", async () => {
	expect(APP_CHANNELS.listProjectDirectories.scope).toBe("environment");
	expect(APP_CHANNELS.listProjectDirectories.operation).toBe("read");
	expect(executionContract().methods).toContain("listProjectDirectories");
	expect(OPTIONAL_EXECUTION_METHODS).toContain("listProjectDirectories");
	await mkdir(join(home, " 中文 %2F $(literal) "), { recursive: true });
	await mkdir(join(home, "z-target"), { recursive: true });
	await mkdir(join(home, ".hidden"), { recursive: true });
	await writeFile(join(home, "file"), "not read");
	await symlink("z-target", join(home, "a-link"));
	await symlink("missing", join(home, "broken"));
	await symlink("file", join(home, "file-link"));
	const path = await realpath(home);
	const result = await loop.client.invoke("listProjectDirectories", {});
	expect(result).toEqual({
		path,
		directories: [" 中文 %2F $(literal) ", "a-link", "z-target"].map((name) => ({
			name,
			path: join(path, name),
		})),
		truncated: false,
	});
	expect(await loop.client.invoke("listProjectDirectories", { path: join(home, "a-link") })).toEqual({
		path: await realpath(join(home, "z-target")),
		directories: [],
		truncated: false,
	});
	for (const invalid of ["relative", "/bad\0path", join(home, "file"), join(home, "missing")])
		await expect(loop.client.invoke("listProjectDirectories", { path: invalid })).rejects.toThrow();
	await expect(loop.client.invoke("listProjectDirectories", { path: 123 })).rejects.toThrow();
});

it.skipIf(process.getuid?.() === 0 || process.platform === "win32")(
	"propagates directory permission errors",
	async () => {
		const path = join(home, "private");
		await mkdir(path);
		await chmod(path, 0);
		try {
			await expect(loop.client.invoke("listProjectDirectories", { path })).rejects.toThrow();
		} finally {
			await chmod(path, 0o700);
			await rm(path, { recursive: true });
		}
	},
);

it("bounds results and marks incomplete scans", async () => {
	const path = join(root, "large");
	await mkdir(path, { recursive: true });
	await Promise.all(
		Array.from({ length: 1200 }, (_, i) => mkdir(join(path, `d${String(i).padStart(4, "0")}`))),
	);
	const result = (await loop.client.invoke("listProjectDirectories", { path })) as {
		directories: unknown[];
		truncated: boolean;
	};
	expect(result.truncated).toBe(true);
	expect(result.directories.length).toBeLessThan(1200);
	expect(await loop.client.invoke("listProjectDirectories", { path })).toEqual(result);
});

it("marks a scan truncated even when only hidden entries were scanned", async () => {
	const path = join(root, "scan");
	await mkdir(path, { recursive: true });
	await Promise.all(Array.from({ length: 2100 }, (_, i) => mkdir(join(path, `.hidden${i}`))));
	const result = await loop.client.invoke("listProjectDirectories", { path });
	expect(result).toEqual({ path: await realpath(path), directories: [], truncated: true });
});
