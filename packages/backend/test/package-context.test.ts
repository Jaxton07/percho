import { mkdir, mkdtemp, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { ProjectTrustStore } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PackageAdmin } from "../src/packages/admin";
import { PiBackend } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";

let root: string;
let agent: string;
let backend: PiBackend | undefined;
beforeEach(async () => {
	const base = resolve(".local/tmp/package-context-tests");
	await mkdir(base, { recursive: true });
	root = await mkdtemp(join(base, "case-"));
	agent = join(root, "agent");
	await mkdir(agent);
	await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [] }));
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
});
afterEach(async () => {
	await backend?.shutdown();
	backend = undefined;
	vi.restoreAllMocks();
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function installFixture(base: string, version: string) {
	const path = join(base, "npm/node_modules/demo");
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "package.json"), JSON.stringify({ name: "demo", version }));
	await writeFile(join(base, "settings.json"), JSON.stringify({ packages: ["npm:demo"] }));
}

it("returns a structured failure for a missing project path", async () => {
	backend = new PiBackend({ defaultCwd: root });
	expect(
		await createExecutionHandlers(backend).updatePackage({
			source: "npm:demo",
			scope: "project",
			targetVersion: "2.0.0",
		}),
	).toMatchObject({ status: "failed", stage: "context" });
});

it("updates the user installation without accessing an unrelated untrusted project", async () => {
	await installFixture(agent, "1.0.0");
	const project = join(root, "denied");
	await installFixture(join(project, ".pi"), "9.0.0");
	backend = new PiBackend({ defaultCwd: root });
	const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
	vi.spyOn(DefaultPackageManager.prototype, "install").mockImplementation(async () => {
		await writeFile(
			join(agent, "npm/node_modules/demo/package.json"),
			JSON.stringify({ name: "demo", version: "2.0.0" }),
		);
	});
	expect(
		await createExecutionHandlers(backend).updatePackage({
			source: "npm:demo",
			scope: "user",
			targetVersion: "2.0.0",
			projectPath: project,
		}),
	).toMatchObject({ status: "updated", from: "1.0.0", to: "2.0.0" });
	expect(
		JSON.parse(await readFile(join(project, ".pi/npm/node_modules/demo/package.json"), "utf8")).version,
	).toBe("9.0.0");
});

it("reads and removes only the explicitly trusted project without a session", async () => {
	const a = join(root, "a");
	const b = join(root, "b");
	await installFixture(join(a, ".pi"), "1.0.0");
	await installFixture(join(b, ".pi"), "2.0.0");
	new ProjectTrustStore(agent).setMany([
		{ path: a, decision: true },
		{ path: b, decision: true },
	]);
	backend = new PiBackend({ defaultCwd: root });
	const handlers = createExecutionHandlers(backend);
	expect((await handlers.getPackageInventory({ projectPath: b })).packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "npm:demo", scope: "project", installedVersion: "2.0.0" }),
		]),
	);
	await handlers.removePackage({ source: "npm:demo", scope: "project", projectPath: b });
	expect(JSON.parse(await readFile(join(a, ".pi/settings.json"), "utf8")).packages).toEqual(["npm:demo"]);
	expect(JSON.parse(await readFile(join(b, ".pi/settings.json"), "utf8")).packages).toEqual([]);
});

it("rejects untrusted project modifications without changing its configuration", async () => {
	const project = join(root, "denied");
	await installFixture(join(project, ".pi"), "9.0.0");
	new ProjectTrustStore(agent).setMany([{ path: project, decision: false }]);
	backend = new PiBackend({ defaultCwd: root });
	await expect(
		createExecutionHandlers(backend).removePackage({
			source: "npm:demo",
			scope: "project",
			projectPath: project,
		}),
	).rejects.toThrow();
	expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual([
		"npm:demo",
	]);
});

it.each(["revoked", "replaced"] as const)(
	"rejects a queued project update when its directory is %s",
	async (change) => {
		const project = join(root, "project");
		await installFixture(join(project, ".pi"), "1.0.0");
		const trust = new ProjectTrustStore(agent);
		trust.setMany([{ path: project, decision: true }]);
		backend = new PiBackend({ defaultCwd: root });
		let release!: () => void;
		let entered!: () => void;
		let accepted!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const queued = new Promise<void>((resolve) => {
			accepted = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
		const install = vi.spyOn(DefaultPackageManager.prototype, "install").mockImplementation(async () => {
			entered();
			await gate;
		});
		const original = backend.packages.updatePackage.bind(backend.packages);
		vi.spyOn(backend.packages, "updatePackage").mockImplementation((...args) => {
			const result = original(...args);
			accepted();
			return result;
		});
		const blocker = backend.packages.installPackage("blocker");
		await started;
		const pending = createExecutionHandlers(backend).updatePackage({
			source: "npm:demo",
			scope: "project",
			targetVersion: "2.0.0",
			projectPath: project,
		});
		await queued;
		if (change === "revoked") trust.setMany([{ path: project, decision: false }]);
		else {
			await rm(project, { recursive: true });
			await installFixture(join(project, ".pi"), "1.0.0");
		}
		release();
		await blocker;
		expect(await pending).toMatchObject({ status: "failed", stage: "context" });
		expect(install).toHaveBeenCalledTimes(1);
	},
);

it.each(["revoked", "replaced"] as const)(
	"does not persist or reload when project trust or identity is %s during removal",
	async (change) => {
		const project = join(root, "project");
		await installFixture(join(project, ".pi"), "1.0.0");
		const originalSettings = await readFile(join(project, ".pi/settings.json"), "utf8");
		const trust = new ProjectTrustStore(agent);
		trust.setMany([{ path: project, decision: true }]);
		backend = new PiBackend({ defaultCwd: root });
		const reload = vi.fn();
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		const listed = vi
			.spyOn(registry, "list")
			.mockReturnValue([{ cwd: project, session: { sessionId: "idle", reload } } as never]);
		let release!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
		vi.spyOn(DefaultPackageManager.prototype, "remove").mockImplementation(async () => {
			await rm(join(project, ".pi/npm/node_modules/demo"), { recursive: true });
			entered();
			await gate;
		});
		const pending = createExecutionHandlers(backend).removePackage({
			source: "npm:demo",
			scope: "project",
			projectPath: project,
		});
		await started;
		let originalProject = project;
		if (change === "revoked") trust.setMany([{ path: project, decision: false }]);
		else {
			originalProject = join(root, "original-project");
			await rename(project, originalProject);
			await installFixture(join(project, ".pi"), "9.0.0");
		}
		release();
		await expect(pending).rejects.toThrow();
		expect(await readFile(join(originalProject, ".pi/settings.json"), "utf8")).toBe(originalSettings);
		if (change === "replaced")
			expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual([
				"npm:demo",
			]);
		expect(reload).not.toHaveBeenCalled();
		expect(
			(await backend.packages.getPackageInventory({ cwd: originalProject, projectTrusted: true })).packages,
		).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ source: "npm:demo", scope: "project", status: "missing" }),
			]),
		);
		listed.mockRestore();
	},
);

it.each(["other declaration", "conflicting declaration", "changed target"] as const)(
	"rechecks the fresh project configuration after removal when it gained %s",
	async (change) => {
		const project = join(root, "project");
		await installFixture(join(project, ".pi"), "1.0.0");
		new ProjectTrustStore(agent).setMany([{ path: project, decision: true }]);
		backend = new PiBackend({ defaultCwd: root });
		let release!: () => void;
		let entered!: () => void;
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
		vi.spyOn(DefaultPackageManager.prototype, "remove").mockImplementation(async () => {
			entered();
			await gate;
		});
		const pending = createExecutionHandlers(backend).removePackage({
			source: "npm:demo",
			scope: "project",
			projectPath: project,
		});
		await started;
		const other = { source: "npm:other", extensions: ["+keep"] };
		const packages =
			change === "other declaration"
				? [other, "npm:demo"]
				: change === "conflicting declaration"
					? ["npm:demo@latest", "npm:demo"]
					: [{ source: "npm:demo", extensions: ["+changed"] }];
		await writeFile(join(project, ".pi/settings.json"), JSON.stringify({ packages }));
		release();
		if (change === "conflicting declaration") await expect(pending).rejects.toThrow(/ambiguous/i);
		else if (change === "changed target") await expect(pending).rejects.toThrow(/declaration changed/i);
		else await expect(pending).resolves.toBeUndefined();
		expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual(
			change === "other declaration" ? [other] : packages,
		);
	},
);

it("removes a filtered project declaration while preserving the other declarations and user scope", async () => {
	await installFixture(agent, "1.0.0");
	const project = join(root, "project");
	await installFixture(join(project, ".pi"), "2.0.0");
	const first = { source: "npm:first", extensions: ["+first"] };
	const last = { source: "npm:last", skills: ["-hidden"] };
	await writeFile(
		join(project, ".pi/settings.json"),
		JSON.stringify({ packages: [first, { source: "npm:demo", extensions: ["+keep"] }, last] }),
	);
	new ProjectTrustStore(agent).setMany([{ path: project, decision: true }]);
	backend = new PiBackend({ defaultCwd: root });
	const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
	vi.spyOn(DefaultPackageManager.prototype, "remove").mockResolvedValue(undefined);
	await createExecutionHandlers(backend).removePackage({
		source: "npm:demo",
		scope: "project",
		projectPath: project,
	});
	expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual([
		first,
		last,
	]);
	expect(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")).packages).toEqual(["npm:demo"]);
});

it("rejects a new user install when a pinned declaration already exists", async () => {
	await installFixture(agent, "1.0.0");
	const declaration = { source: "npm:demo@1.0.0", extensions: ["+keep"] };
	await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: [declaration] }));
	backend = new PiBackend({ defaultCwd: root });
	const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
	const install = vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);
	await expect(createExecutionHandlers(backend).installPackage({ name: "demo" })).rejects.toThrow();
	expect(install).not.toHaveBeenCalled();
	expect(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")).packages).toEqual([declaration]);
});

it("rechecks a newly configured pinned package when an installation leaves the queue", async () => {
	await installFixture(agent, "1.0.0");
	backend = new PiBackend({ defaultCwd: root });
	let entered!: () => void;
	let release!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
	const install = vi.spyOn(DefaultPackageManager.prototype, "install").mockImplementation(async () => {
		entered();
		await gate;
	});
	const blocker = createExecutionHandlers(backend).updatePackage({
		source: "npm:demo",
		scope: "user",
		targetVersion: "2.0.0",
	});
	await started;
	const pending = createExecutionHandlers(backend).installPackage({ name: "other" });
	const pinned = { source: "npm:other@1.0.0", extensions: ["+keep"] };
	await writeFile(join(agent, "settings.json"), JSON.stringify({ packages: ["npm:demo", pinned] }));
	release();
	await blocker;
	await expect(pending).rejects.toThrow(/already configured/i);
	expect(install).toHaveBeenCalledTimes(1);
	expect(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")).packages).toEqual([
		"npm:demo",
		pinned,
	]);
});

it("allows a new user installation when only a project has the same package", async () => {
	const project = join(root, "project");
	await installFixture(join(project, ".pi"), "1.0.0");
	backend = new PiBackend({ defaultCwd: project });
	const { DefaultPackageManager } = await import("@earendil-works/pi-coding-agent");
	vi.spyOn(DefaultPackageManager.prototype, "install").mockResolvedValue(undefined);
	await expect(createExecutionHandlers(backend).installPackage({ name: "demo" })).resolves.toBeUndefined();
	expect(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")).packages).toEqual(["npm:demo"]);
	expect(JSON.parse(await readFile(join(project, ".pi/settings.json"), "utf8")).packages).toEqual([
		"npm:demo",
	]);
});

it("rejects install, removal and update when declarations share an installation", async () => {
	await installFixture(agent, "1.0.0");
	await writeFile(
		join(agent, "settings.json"),
		JSON.stringify({ packages: ["npm:demo", "npm:demo@latest"] }),
	);
	backend = new PiBackend({ defaultCwd: root });
	const handlers = createExecutionHandlers(backend);
	await expect(handlers.installPackage({ name: "demo" })).rejects.toThrow(/ambiguous/i);
	await expect(handlers.removePackage({ source: "npm:demo", scope: "user" })).rejects.toThrow(/ambiguous/i);
	expect(
		await handlers.updatePackage({ source: "npm:demo@latest", scope: "user", targetVersion: "2.0.0" }),
	).toMatchObject({ status: "failed", stage: "before-install", error: expect.stringMatching(/ambiguous/i) });
	expect(JSON.parse(await readFile(join(agent, "settings.json"), "utf8")).packages).toEqual([
		"npm:demo",
		"npm:demo@latest",
	]);
});

it("uses fresh SDK settings and rejects corruption instead of publishing an empty list", async () => {
	const admin = new PackageAdmin({ reloadIdleSessions: async () => {} });
	expect((await admin.getPackageInventory()).packages).toEqual([]);
	await installFixture(agent, "1.0.0");
	expect((await admin.getPackageInventory()).packages).toEqual([
		expect.objectContaining({ source: "npm:demo", scope: "user", installedVersion: "1.0.0" }),
	]);
	await writeFile(join(agent, "settings.json"), "{");
	expect((await admin.getPackageInventory()).userError).toBeTruthy();
});
