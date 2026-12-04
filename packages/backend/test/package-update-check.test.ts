import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import { PackageAdmin } from "../src/packages/admin";

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

let dir: string;
let admin: PackageAdmin;
const fetchMock = vi.fn<typeof fetch>();
beforeEach(async () => {
	const root = resolve(".local/tmp/package-update-tests");
	await mkdir(root, { recursive: true });
	dir = await mkdtemp(join(root, "run-"));
	vi.stubEnv("PI_CODING_AGENT_DIR", join(dir, "agent"));
	vi.stubEnv("npm_config_prefix", join(dir, "legacy"));
	admin = new PackageAdmin({ reloadIdleSessions: vi.fn() });
	vi.stubGlobal("fetch", fetchMock);
	fetchMock.mockReset().mockImplementation(async () => Response.json({ version: "3.0.0" }));
});
afterEach(async () => {
	vi.unstubAllGlobals();
	vi.unstubAllEnvs();
	vi.restoreAllMocks();
	await rm(dir, { recursive: true, force: true });
});

async function installed(folder: string, version: unknown) {
	const path = join(dir, folder);
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "package.json"), JSON.stringify({ version }));
	return path;
}

describe("PackageAdmin version reads and checks", () => {
	it("rejects invalid registry names before making requests", async () => {
		await expect(admin.checkPackageUpdates(["../private"])).rejects.toThrow("Invalid package name");
		expect(fetchMock).not.toHaveBeenCalled();
	});
	it("uses SDK paths for user, project and legacy installs; deduplicates only registry requests", async () => {
		await installed("agent/npm/node_modules/demo", "1.0.0");
		await installed("project/.pi/npm/node_modules/demo", "2.0.0");
		await installed("legacy/lib/node_modules/@scope/demo", "3.0.0");
		await writeFile(
			join(dir, "agent/settings.json"),
			JSON.stringify({ packages: ["npm:demo", "npm:@scope/demo"] }),
		);
		await writeFile(join(dir, "project/.pi/settings.json"), JSON.stringify({ packages: ["npm:demo"] }));
		const configured = (await admin.getPackageInventory({ cwd: join(dir, "project"), projectTrusted: true }))
			.packages;
		expect(configured.map((p) => [p.scope, p.source, p.installedVersion])).toEqual([
			["user", "npm:demo", "1.0.0"],
			["user", "npm:@scope/demo", "3.0.0"],
			["project", "npm:demo", "2.0.0"],
		]);
		expect(fetchMock).not.toHaveBeenCalled();
		const updates = await admin.checkPackageUpdates(["demo", "demo", "@scope/demo"]);
		expect(updates).toEqual([
			{ name: "demo", latest: "3.0.0" },
			{ name: "@scope/demo", latest: "3.0.0" },
		]);
		expect(fetchMock.mock.calls.map(([url]) => url)).toEqual([
			"https://registry.npmjs.org/demo/latest",
			"https://registry.npmjs.org/@scope%2Fdemo/latest",
		]);
	});

	it("skips non-npm sources and tolerates missing or malformed local metadata", async () => {
		const malformed = await installed("agent/npm/node_modules/malformed", "1.0.0");
		await writeFile(join(malformed, "package.json"), "{");
		await installed("agent/npm/node_modules/invalid", 42);
		await writeFile(
			join(dir, "agent/settings.json"),
			JSON.stringify({ packages: ["npm:missing", "npm:malformed", "npm:invalid", "git:example/demo"] }),
		);
		const packages = (await admin.getPackageInventory()).packages;
		expect(packages.map((p) => p.installedVersion)).toEqual(Array(4).fill(undefined));
		expect(packages.map((p) => p.status)).toEqual(["missing", "unreadable", "unreadable", "missing"]);
		expect(fetchMock).not.toHaveBeenCalled();
	});

	it("network failures preserve installed versions and do not hide successful checks", async () => {
		const names = ["good", "offline", "missing", "bad-json"];
		for (const name of names) await installed(`agent/npm/node_modules/${name}`, "1.0.0");
		await writeFile(
			join(dir, "agent/settings.json"),
			JSON.stringify({ packages: names.map((name) => `npm:${name}`) }),
		);
		fetchMock.mockImplementation(async (url) => {
			if (String(url).includes("offline")) throw new Error("offline");
			if (String(url).includes("missing")) return new Response(null, { status: 404 });
			if (String(url).includes("bad-json")) return new Response("{");
			return Response.json({ version: "2.0.0" });
		});
		const updates = await admin.checkPackageUpdates(["good", "offline", "missing", "bad-json"]);
		expect((await admin.getPackageInventory()).packages.map((p) => p.installedVersion)).toEqual(
			Array(4).fill("1.0.0"),
		);
		expect(updates.map((p) => p.latest)).toEqual(["2.0.0", "", "", ""]);
	});

	it("limits concurrent requests while checking every unique package", async () => {
		const names = Array.from({ length: 9 }, (_, i) => `demo-${i}`);
		const started = deferred<void>();
		const release = deferred<void>();
		let active = 0;
		let maxActive = 0;
		fetchMock.mockImplementation(async () => {
			active++;
			maxActive = Math.max(active, maxActive);
			if (active === 4) started.resolve();
			await release.promise;
			active--;
			return Response.json({ version: "2.0.0" });
		});
		const pending = admin.checkPackageUpdates(names);
		await started.promise;
		expect(fetchMock).toHaveBeenCalledTimes(4);
		release.resolve();
		expect(await pending).toHaveLength(9);
		expect(maxActive).toBe(4);
		expect(fetchMock).toHaveBeenCalledTimes(9);
	});

	it("shares one timeout budget and stops starting requests after it expires", async () => {
		const names = Array.from({ length: 9 }, (_, i) => `demo-${i}`);
		const controller = new AbortController();
		vi.spyOn(AbortSignal, "timeout").mockReturnValue(controller.signal);
		const started = deferred<void>();
		fetchMock.mockImplementation(
			(_url, options) =>
				new Promise((_resolve, reject) => {
					options?.signal?.addEventListener("abort", () => reject(new Error("timeout")), { once: true });
					if (fetchMock.mock.calls.length === 4) started.resolve();
				}),
		);
		const pending = admin.checkPackageUpdates(names);
		await started.promise;
		controller.abort();
		const updates = await pending;
		expect(updates).toHaveLength(9);
		expect(updates.every((p) => p.latest === "")).toBe(true);
		expect(fetchMock).toHaveBeenCalledTimes(4);
	});
});
