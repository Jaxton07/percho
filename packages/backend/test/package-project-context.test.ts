import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { PACKAGES_CHANNELS } from "@percho/shared";
import { afterEach, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend } from "../src/pi-backend";

let root = "";
let backend: PiBackend | undefined;
afterEach(async () => {
	await backend?.shutdown();
	backend = undefined;
	vi.unstubAllEnvs();
	if (root) await rm(root, { recursive: true, force: true });
});

it("exposes inventory rather than the old session-bound configured-package channel", () => {
	expect(PACKAGES_CHANNELS).toHaveProperty("getPackageInventory");
	expect(PACKAGES_CHANNELS).not.toHaveProperty("listConfiguredPackages");
});

it("retains user inventory when a selected project is not trusted, without prompting", async () => {
	const base = resolve(".local/tmp/package-project-context");
	await mkdir(base, { recursive: true });
	root = await mkdtemp(join(base, "case-"));
	const agent = join(root, "agent");
	const project = join(root, "project");
	await mkdir(join(agent, "npm/node_modules/demo"), { recursive: true });
	await mkdir(join(project, ".pi"), { recursive: true });
	await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:demo"] }));
	await writeFile(
		join(agent, "npm/node_modules/demo/package.json"),
		JSON.stringify({ name: "demo", version: "1.0.0" }),
	);
	await writeFile(join(project, ".pi/settings.json"), JSON.stringify({ packages: ["npm:secret"] }));
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	backend = new PiBackend({ defaultCwd: root });
	const result = await createExecutionHandlers(backend).getPackageInventory({ projectPath: project });
	expect(result.packages).toEqual(
		expect.arrayContaining([expect.objectContaining({ source: "npm:demo", scope: "user" })]),
	);
	expect(result.packages).not.toEqual(
		expect.arrayContaining([expect.objectContaining({ source: "npm:secret" })]),
	);
	expect(result.project?.error).toBeTruthy();
});
