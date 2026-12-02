import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join, resolve } from "node:path";
import { expect, it, vi } from "vitest";
import { PackageAdmin } from "../src/packages/admin";

it("uses the real SDK install to update only the selected scope via an isolated registry", async () => {
	const base = resolve(".local/tmp/package-update-sdk");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const agent = join(root, "agent");
	const project = join(root, "project");
	const archiveRoot = join(root, "archive");
	await mkdir(join(archiveRoot, "package"), { recursive: true });
	await writeFile(
		join(archiveRoot, "package/package.json"),
		JSON.stringify({ name: "percho-update-fixture", version: "2.0.0" }),
	);
	execFileSync("tar", ["-czf", join(root, "fixture.tgz"), "-C", archiveRoot, "package"]);
	const tarball = await readFile(join(root, "fixture.tgz"));
	const server = createServer((req, res) => {
		const address = server.address();
		if (typeof address !== "object" || !address) throw new Error("No registry address");
		if (req.url?.endsWith(".tgz")) {
			res.writeHead(200, { "content-type": "application/octet-stream" });
			res.end(tarball);
			return;
		}
		res.writeHead(200, { "content-type": "application/json" });
		res.end(
			JSON.stringify({
				name: "percho-update-fixture",
				"dist-tags": { latest: "2.0.0" },
				versions: {
					"2.0.0": {
						name: "percho-update-fixture",
						version: "2.0.0",
						dist: { tarball: `http://127.0.0.1:${address.port}/fixture.tgz` },
					},
				},
			}),
		);
	});
	await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
	try {
		const address = server.address();
		if (typeof address !== "object" || !address) throw new Error("No registry address");
		vi.stubEnv("PI_CODING_AGENT_DIR", agent);
		vi.stubEnv("npm_config_registry", `http://127.0.0.1:${address.port}/`);
		vi.stubEnv("npm_config_userconfig", join(root, "npmrc"));
		vi.stubEnv("npm_config_globalconfig", join(root, "global-npmrc"));
		vi.stubEnv("npm_config_cache", join(root, "cache"));
		for (const dir of [agent, join(project, ".pi")]) {
			const packageDir = join(dir, "npm/node_modules/percho-update-fixture");
			await mkdir(packageDir, { recursive: true });
			await writeFile(
				join(packageDir, "package.json"),
				JSON.stringify({ name: "percho-update-fixture", version: "1.0.0" }),
			);
			await writeFile(
				join(dir, "settings.json"),
				JSON.stringify({
					packages: [{ source: "npm:percho-update-fixture@latest", extensions: ["extensions/a.ts"] }],
				}),
			);
		}
		const admin = new PackageAdmin({
			defaultCwd: project,
			reloadIdleSessions: async () => ({ reloaded: 0, skipped: [] }),
		});
		expect(
			await admin.updatePackage("npm:percho-update-fixture@latest", "project", "2.0.0", {
				cwd: project,
				projectTrusted: true,
			}),
		).toMatchObject({ status: "updated", from: "1.0.0", to: "2.0.0" });
		expect(
			JSON.parse(await readFile(join(agent, "npm/node_modules/percho-update-fixture/package.json"), "utf8"))
				.version,
		).toBe("1.0.0");
		expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual([
			{ source: "npm:percho-update-fixture@latest", extensions: ["extensions/a.ts"] },
		]);
	} finally {
		await new Promise<void>((done, reject) => server.close((err) => (err ? reject(err) : done())));
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
}, 30_000);
