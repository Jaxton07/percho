import { mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { PackageAdmin } from "../src/packages/admin";

let root: string;
let agent: string;
let project: string;
let admin: PackageAdmin;
beforeEach(async () => {
	const base = resolve(".local/tmp/extensions-card-ui/fixtures");
	await mkdir(base, { recursive: true });
	root = await mkdtemp(join(base, "inventory-"));
	agent = join(root, "agent");
	project = join(root, "project");
	await mkdir(agent, { recursive: true });
	await mkdir(project, { recursive: true });
	vi.stubEnv("PI_CODING_AGENT_DIR", agent);
	admin = new PackageAdmin({
		reloadIdleSessions: async () => {
			throw new Error("unexpected reload");
		},
	});
});
afterEach(async () => {
	vi.unstubAllEnvs();
	await rm(root, { recursive: true, force: true });
});

async function settings(dir: string, content: unknown) {
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "settings.json"), JSON.stringify(content));
}
async function npmPackage(dir: string, name: string, version: string, extra: object = {}) {
	const path = join(dir, "npm", "node_modules", name);
	await mkdir(path, { recursive: true });
	await writeFile(join(path, "package.json"), JSON.stringify({ name, version, ...extra }));
	return path;
}

it("reads a user installation without a session or writes", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	const path = await npmPackage(agent, "demo", "1.2.3", {
		description: "Demo",
		pi: { skills: ["./skills"] },
	});
	const before = await readFile(join(agent, "settings.json"), "utf8");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({
			source: "npm:demo",
			scope: "user",
			installedPath: path,
			installedVersion: "1.2.3",
			name: "demo",
			description: "Demo",
			types: ["skill"],
			kind: "package",
			status: "installed",
			declarations: ["npm:demo"],
		}),
	]);
	expect(await readFile(join(agent, "settings.json"), "utf8")).toBe(before);
});

it("keeps an installation identity stable when a missing package appears", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	const before = await admin.getPackageInventory();
	await npmPackage(agent, "demo", "1.0.0");
	const after = await admin.getPackageInventory();
	expect(before.packages[0]?.id).toBe(after.packages[0]?.id);
});

it("retains malformed URL declarations without losing the rest of the scope", async () => {
	await settings(agent, { packages: ["https://", "npm:valid"] });
	await npmPackage(agent, "valid", "1.0.0");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "https://" }),
			expect.objectContaining({ source: "npm:valid", status: "installed" }),
		]),
	);
});

it("isolates an invalid installation path from other declarations", async () => {
	await settings(agent, { packages: ["npm:../../outside", "npm:valid"] });
	await npmPackage(agent, "valid", "1.0.0");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "npm:../../outside", status: "unreadable" }),
			expect.objectContaining({ source: "npm:valid", status: "installed" }),
		]),
	);
});

it("retains a malformed npm declaration while still reading other packages", async () => {
	await settings(agent, { packages: ["npm:", "npm:valid"] });
	await npmPackage(agent, "valid", "1.0.0");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "npm:", status: "unreadable" }),
			expect.objectContaining({ source: "npm:valid", status: "installed" }),
		]),
	);
});

it("reports malformed package declarations without hiding valid scope data", async () => {
	await settings(agent, { packages: ["npm:valid", { source: 42 }] });
	await npmPackage(agent, "valid", "1.0.0");
	await settings(join(project, ".pi"), { packages: ["npm:project"] });
	await npmPackage(join(project, ".pi"), "project", "2.0.0");
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.userError).toBeTruthy();
	expect(result.packages).toEqual(
		expect.arrayContaining([expect.objectContaining({ source: "npm:project", scope: "project" })]),
	);
});

it("marks an invalid npm version unreadable without rejecting an unversioned local package", async () => {
	await settings(agent, { packages: ["npm:broken", "./local"] });
	await npmPackage(agent, "broken", "not-a-version");
	await mkdir(join(agent, "local"));
	await writeFile(join(agent, "local", "index.ts"), "");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ source: "npm:broken", status: "unreadable", error: expect.any(String) }),
		expect.objectContaining({ source: "./local", status: "installed" }),
	]);
});

it("reports malformed npm manifests without dropping other installations", async () => {
	await settings(agent, { packages: ["npm:broken", "npm:valid"] });
	const broken = await npmPackage(agent, "broken", "1.0.0");
	await writeFile(join(broken, "package.json"), "null");
	await npmPackage(agent, "valid", "1.0.0");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ source: "npm:broken", status: "unreadable" }),
		expect.objectContaining({ source: "npm:valid", status: "installed" }),
	]);
});

it("retains missing and damaged installations with explicit statuses", async () => {
	await settings(agent, { packages: ["npm:missing", "npm:damaged"] });
	const path = await npmPackage(agent, "damaged", "1.0.0");
	await writeFile(join(path, "package.json"), "{");
	const result = await admin.getPackageInventory();
	expect(result.packages.map(({ source, status }) => ({ source, status }))).toEqual([
		{ source: "npm:missing", status: "missing" },
		{ source: "npm:damaged", status: "unreadable" },
	]);
});

it("lists discovered and explicitly configured local extensions without executing them", async () => {
	await mkdir(join(agent, "extensions"), { recursive: true });
	const discovered = join(agent, "extensions", "found.ts");
	const explicit = join(root, "outside.ts");
	await writeFile(discovered, "throw new Error('must not run')");
	await writeFile(explicit, "throw new Error('must not run')");
	await settings(agent, { extensions: [explicit] });
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: discovered, kind: "local", scope: "user", status: "installed" }),
			expect.objectContaining({ source: explicit, kind: "local", scope: "user", status: "installed" }),
		]),
	);
});

it("associates a project autoload delta with an existing user package but keeps unrelated project packages", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	await npmPackage(agent, "demo", "1.0.0");
	await settings(join(project, ".pi"), {
		packages: [
			{ source: "npm:demo@latest", autoload: false, extensions: ["+one.ts"] },
			{ source: "npm:other", autoload: false },
		],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([
		expect.objectContaining({
			source: "npm:demo",
			scope: "user",
			projectOverrides: [
				JSON.stringify({ source: "npm:demo@latest", autoload: false, extensions: ["+one.ts"] }),
			],
		}),
		expect.objectContaining({ source: "npm:other", scope: "project", status: "missing" }),
	]);
});

it("continues discovering extensions after a broken symbolic link", async () => {
	const dir = join(agent, "extensions");
	await mkdir(dir, { recursive: true });
	await symlink(join(root, "does-not-exist"), join(dir, "broken"));
	await writeFile(join(dir, "visible.ts"), "");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([expect.objectContaining({ name: "visible.ts", status: "installed" })]);
});

it("discovers an index extension when its package manifest is invalid", async () => {
	const dir = join(agent, "extensions", "broken-manifest");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "package.json"), "null");
	await writeFile(join(dir, "index.ts"), "");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ source: join(dir, "index.ts"), status: "installed" }),
	]);
});

it("groups multiple discovered entries belonging to one extension directory", async () => {
	const dir = join(agent, "extensions", "multi");
	await mkdir(dir, { recursive: true });
	await writeFile(
		join(dir, "package.json"),
		JSON.stringify({ name: "multi", pi: { extensions: ["one.ts", "two.ts"] } }),
	);
	await writeFile(join(dir, "one.ts"), "");
	await writeFile(join(dir, "two.ts"), "");
	const result = await admin.getPackageInventory();
	expect(result.packages).toHaveLength(1);
	expect(result.packages[0]).toMatchObject({ kind: "local", status: "installed" });
});

it("honors escaped ignore rules and anchored patterns with negation", async () => {
	const dir = join(agent, "extensions");
	await mkdir(join(dir, "odd "), { recursive: true });
	await writeFile(join(dir, "odd ", "index.ts"), "");
	await writeFile(join(dir, "!literal.ts"), "");
	await writeFile(join(dir, "skip.ts"), "");
	await writeFile(join(dir, "keep.ts"), "");
	await writeFile(join(dir, ".gitignore"), "odd\\ \n\\!literal.ts\n/*.ts\n!/keep.ts\n");
	const result = await admin.getPackageInventory();
	expect(result.packages.map((entry) => entry.name)).toEqual(["keep.ts"]);
});

it("honors ignore files for automatically discovered extensions", async () => {
	const dir = join(agent, "extensions");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, ".gitignore"), "ignored*.ts\n!ignored-keep.ts\n");
	for (const file of ["ignored.ts", "ignored-keep.ts", "visible.ts"]) await writeFile(join(dir, file), "");
	const result = await admin.getPackageInventory();
	expect(result.packages.map((entry) => entry.name).sort()).toEqual(["ignored-keep.ts", "visible.ts"]);
});

it("does not duplicate an explicitly configured directory also found automatically", async () => {
	const dir = join(agent, "extensions", "dir");
	await mkdir(dir, { recursive: true });
	await writeFile(join(dir, "index.ts"), "throw Error('not executed')");
	await settings(agent, { extensions: ["extensions/dir"] });
	const result = await admin.getPackageInventory();
	expect(result.packages).toHaveLength(1);
	expect(result.packages[0]).toMatchObject({ source: "extensions/dir", kind: "local", status: "installed" });
});

it("identifies a configured local extension file as an extension package", async () => {
	const file = join(root, "entry.ts");
	await writeFile(file, "throw new Error('not executed')");
	await settings(agent, { packages: [file] });
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ source: file, kind: "package", types: ["extension"], status: "installed" }),
	]);
});

it("discovers directory-style extensions and conventional package resources", async () => {
	await mkdir(join(agent, "extensions", "dir"), { recursive: true });
	await writeFile(join(agent, "extensions", "dir", "index.ts"), "throw Error('not executed')");
	await settings(agent, { packages: ["npm:demo"] });
	const pkg = await npmPackage(agent, "demo", "1.0.0");
	await mkdir(join(pkg, "themes"));
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({ source: "npm:demo", types: ["theme"] }),
			expect.objectContaining({ source: join(agent, "extensions", "dir", "index.ts"), kind: "local" }),
		]),
	);
});

it("recognizes local and git project overrides and keeps local single-file packages healthy", async () => {
	const local = join(root, "my-extension.ts");
	await writeFile(local, "throw new Error('not executed')");
	await settings(agent, { packages: [local, "git:github.com/owner/repo"] });
	await mkdir(join(agent, "git/github.com/owner/repo"), { recursive: true });
	await settings(join(project, ".pi"), {
		packages: [
			{ source: local, autoload: false, extensions: ["+a"] },
			{ source: "git:github.com/owner/repo@main", autoload: false, skills: ["+b"] },
		],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toHaveLength(2);
	expect(result.packages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				source: local,
				scope: "user",
				status: "installed",
				projectOverrides: [expect.stringContaining("+a")],
			}),
			expect.objectContaining({
				source: "git:github.com/owner/repo",
				scope: "user",
				status: "installed",
				projectOverrides: [expect.stringContaining("+b")],
			}),
		]),
	);
});

it("does not confuse relative local paths containing dots across scopes", async () => {
	await settings(agent, { packages: ["my.domain/extension"] });
	await settings(join(project, ".pi"), { packages: [{ source: "my.domain/extension", autoload: false }] });
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages.map((entry) => entry.scope)).toEqual(["user", "project"]);
});

it("recognizes equivalent GitHub shorthand and URL project overrides", async () => {
	await settings(agent, { packages: ["git:owner/repo"] });
	await mkdir(join(agent, "git/github.com/owner/repo"), { recursive: true });
	await settings(join(project, ".pi"), {
		packages: [{ source: "https://github.com/owner/repo.git", autoload: false, prompts: ["+p"] }],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([
		expect.objectContaining({ source: "git:owner/repo", projectOverrides: [expect.stringContaining("+p")] }),
	]);
});

it("does not mistake an unsafe encoded Git path for a project override", async () => {
	await settings(agent, { packages: ["git:git.example.org/team/repo"] });
	await settings(join(project, ".pi"), {
		packages: [{ source: "git:git.example.org/team/%2e%2e/repo", autoload: false }],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages.map((entry) => entry.scope)).toEqual(["user", "project"]);
});

it("matches SSH and HTTPS URLs for a non-hosted Git server and slash refs", async () => {
	await settings(agent, { packages: ["git:git@git.example.org:team/repo.git@feature/one"] });
	await mkdir(join(agent, "git/git.example.org/team/repo"), { recursive: true });
	await settings(join(project, ".pi"), {
		packages: [{ source: "https://git.example.org/team/repo.git", autoload: false, skills: ["+skill"] }],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([
		expect.objectContaining({ status: "installed", projectOverrides: [expect.stringContaining("+skill")] }),
	]);
});

it("matches Git refs with slashes and hash committishes to their SDK installation", async () => {
	await settings(agent, { packages: ["git:github.com/owner/repo@feature/path"] });
	await mkdir(join(agent, "git/github.com/owner/repo"), { recursive: true });
	await settings(join(project, ".pi"), {
		packages: [
			{ source: "https://github.com/owner/repo.git#release", autoload: false, extensions: ["+one"] },
		],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([
		expect.objectContaining({
			source: "git:github.com/owner/repo@feature/path",
			status: "installed",
			projectOverrides: [expect.stringContaining("+one")],
		}),
	]);
});

it("recognizes GitLab shorthand as the same project override as its SSH URL", async () => {
	await settings(agent, { packages: ["git:gitlab:owner/repo"] });
	await mkdir(join(agent, "git/gitlab.com/owner/repo"), { recursive: true });
	await settings(join(project, ".pi"), {
		packages: [{ source: "git:git@gitlab.com:owner/repo.git", autoload: false, themes: ["+x"] }],
	});
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([
		expect.objectContaining({
			source: "git:gitlab:owner/repo",
			projectOverrides: [expect.stringContaining("+x")],
		}),
	]);
});

it("groups different local declarations that resolve to the same installation", async () => {
	const file = join(root, "one.ts");
	const alias = join(root, "alias.ts");
	await writeFile(file, "export default () => {};");
	await symlink(file, alias);
	await settings(agent, { packages: [file, alias] });
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ status: "conflict", declarations: [file, alias] }),
	]);
});

it("groups declarations sharing one actual installation and flags the conflict", async () => {
	await settings(agent, { packages: ["npm:demo", "npm:demo@latest"] });
	await npmPackage(agent, "demo", "1.0.0");
	const result = await admin.getPackageInventory();
	expect(result.packages).toEqual([
		expect.objectContaining({ status: "conflict", declarations: ["npm:demo", "npm:demo@latest"] }),
	]);
});

it("does not read project settings when passed an untrusted context", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	await npmPackage(agent, "demo", "1.0.0");
	await settings(join(project, ".pi"), { packages: ["npm:private"] });
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: false });
	expect(result.packages).toEqual([expect.objectContaining({ source: "npm:demo" })]);
	expect(result.project?.error).toBeTruthy();
});

it("reports a broken project settings file without hiding user installations", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	await npmPackage(agent, "demo", "1.0.0");
	await mkdir(join(project, ".pi"), { recursive: true });
	await writeFile(join(project, ".pi", "settings.json"), "{");
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(result.packages).toEqual([expect.objectContaining({ source: "npm:demo", scope: "user" })]);
	expect(result.project?.error).toBeTruthy();
});

it("keeps separate user and project versions even when the sources match", async () => {
	await settings(agent, { packages: ["npm:demo"] });
	await settings(join(project, ".pi"), { packages: ["npm:demo"] });
	const userPackage = await npmPackage(agent, "demo", "1.0.0");
	const projectPackage = await npmPackage(join(project, ".pi"), "demo", "2.0.0");
	const files = [
		join(agent, "settings.json"),
		join(project, ".pi", "settings.json"),
		join(userPackage, "package.json"),
		join(projectPackage, "package.json"),
	];
	const before = await Promise.all(files.map((file) => readFile(file, "utf8")));
	const result = await admin.getPackageInventory({ cwd: project, projectTrusted: true });
	expect(await Promise.all(files.map((file) => readFile(file, "utf8")))).toEqual(before);
	expect(result.project).toEqual({ path: project });
	expect(result.packages.map(({ scope, installedVersion }) => ({ scope, installedVersion }))).toEqual([
		{ scope: "user", installedVersion: "1.0.0" },
		{ scope: "project", installedVersion: "2.0.0" },
	]);
	expect(new Set(result.packages.map((entry) => entry.id)).size).toBe(2);
});
