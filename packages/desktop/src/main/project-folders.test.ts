import { mkdir, mkdtemp, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { environmentEntityKey, MAX_PROJECT_FOLDERS, projectFolderKey } from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { loadProjectFolders, loadSessionProjectFolders, saveProjectFolders } from "./project-folders";

const fixture = vi.hoisted(() => ({ userData: "", daily: "" }));
vi.mock("electron", () => ({ app: { getPath: () => fixture.userData } }));
vi.mock("./daily", () => ({ getDailyDir: () => fixture.daily }));

let root: string;
const spacedFolder = process.platform === "win32" ? "shared  docs" : "shared docs ";
const secondSpacedFolder = process.platform === "win32" ? "local  docs" : "docs ";
beforeEach(async () => {
	const parent = fileURLToPath(new URL("../../../../.local/tmp/project-extra-folders/", import.meta.url));
	await mkdir(parent, { recursive: true });
	root = await realpath(await mkdtemp(join(parent, "storage-")));
	fixture.userData = join(root, "user-data");
	fixture.daily = join(root, "daily");
	await Promise.all(
		["project", "other", "one", "two", "daily", "docs", secondSpacedFolder, "assets", spacedFolder].map(
			(name) => mkdir(join(root, name)),
		),
	);
});

afterEach(async () => {
	await rm(root, { recursive: true, force: true });
});

it("reads a saved folder only for the project that added it", async () => {
	const cwd = join(root, "project");
	const folder = join(dirname(cwd), spacedFolder);
	expect(await loadProjectFolders(cwd)).toEqual({ primary: cwd, folders: [] });
	await saveProjectFolders(cwd, [folder]);
	expect(await loadSessionProjectFolders(cwd)).toEqual([folder]);
	expect(await loadSessionProjectFolders(join(root, "other"))).toEqual([]);
});

it("keeps each project's changes and commits overlapping saves in order", async () => {
	const project = join(root, "one");
	const other = join(root, "two");
	const docs = join(root, "docs");
	const assets = join(root, "assets");
	await Promise.all([
		saveProjectFolders(project, [assets, docs]),
		saveProjectFolders(other, [docs]),
		saveProjectFolders(project, [assets]),
	]);
	expect(await loadSessionProjectFolders(project)).toEqual([assets]);
	expect(await loadSessionProjectFolders(other)).toEqual([docs]);
	await saveProjectFolders(project, []);
	expect(await loadSessionProjectFolders(project)).toEqual([]);
	expect(await loadSessionProjectFolders(other)).toEqual([docs]);
});

it("keeps valid literal paths in order and rejects invalid paths or an over-limit list", async () => {
	const project = join(root, "one");
	const docs = join(root, secondSpacedFolder);
	const assets = join(root, "assets");
	const remote = environmentEntityKey({ kind: "ssh", connectionId: "host", environmentId: "peer" }, project);
	await saveProjectFolders(project, [project, docs, assets, docs]);
	expect(await loadSessionProjectFolders(project)).toEqual([docs, assets]);
	await expect(saveProjectFolders(project, ["relative-name"])).rejects.toThrow("absolute local path");
	await expect(saveProjectFolders(remote, [docs])).rejects.toThrow("different execution environment");
	const folders = Array.from({ length: MAX_PROJECT_FOLDERS + 1 }, (_, i) => join(root, `extra-${i}`));
	await Promise.all(folders.map((path) => mkdir(path)));
	await expect(saveProjectFolders(project, folders)).rejects.toThrow("Too many project folders");
	expect(await loadSessionProjectFolders(project)).toEqual([docs, assets]);
	const allowed = folders.slice(0, MAX_PROJECT_FOLDERS);
	const alias = join(root, "primary-link");
	await symlink(project, alias, process.platform === "win32" ? "junction" : "dir");
	await saveProjectFolders(project, [...allowed, alias]);
	expect(await loadSessionProjectFolders(project)).toEqual(allowed);
});

it("uses the same project and extra folders through directory aliases and excludes daily chat", async () => {
	const project = join(root, "one");
	const assets = join(root, "assets");
	const projectAlias = join(root, "project-link");
	const assetsAlias = join(root, "assets-link");
	const dailyAlias = join(root, "daily-link");
	const linkType = process.platform === "win32" ? "junction" : "dir";
	await Promise.all([
		symlink(project, projectAlias, linkType),
		symlink(assets, assetsAlias, linkType),
		symlink(fixture.daily, dailyAlias, linkType),
	]);
	await saveProjectFolders(projectAlias, [project, projectAlias, assetsAlias, assets]);
	expect(await loadProjectFolders(project)).toEqual({ primary: project, folders: [assets] });
	expect(await loadSessionProjectFolders(projectAlias)).toEqual([assets]);
	await expect(saveProjectFolders(dailyAlias, [assets])).rejects.toThrow("Daily chat");
	expect(await loadSessionProjectFolders(dailyAlias)).toEqual([]);
	await rm(assets, { recursive: true });
	expect(await loadSessionProjectFolders(project)).toEqual([assets]);
});

it("normalizes Windows separators without merging distinct canonical names", () => {
	expect(projectFolderKey("C:\\Work\\Project\\", "win32")).toBe("C:/Work/Project");
	expect(projectFolderKey("C:/Work/project", "win32")).not.toBe(projectFolderKey("C:/Work/Project", "win32"));
});

it("recognizes alternate casing only when it names the same directory on disk", async () => {
	const project = join(root, "project");
	const upperProject = join(root, "PROJECT");
	const docs = join(root, "docs");
	const upperDocs = join(root, "DOCS");
	const caseInsensitive = await stat(upperProject).then(
		() => true,
		(error: NodeJS.ErrnoException) => {
			if (error.code === "ENOENT") return false;
			throw error;
		},
	);
	if (caseInsensitive) {
		await saveProjectFolders(project, [upperProject, upperDocs, docs]);
		expect(await loadSessionProjectFolders(upperProject)).toEqual([docs]);
	} else {
		await Promise.all([mkdir(upperProject), mkdir(upperDocs)]);
		await saveProjectFolders(project, [upperProject, upperDocs, docs]);
		expect(await loadSessionProjectFolders(project)).toEqual([upperProject, upperDocs, docs]);
		expect(await loadSessionProjectFolders(upperProject)).toEqual([]);
	}
});

it("reads and clears the saved folders after a case-only rename on a case-insensitive volume", async (context) => {
	const project = join(root, "project");
	const renamed = join(root, "PROJECT");
	try {
		await stat(renamed);
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		context.skip("Requires a case-insensitive fixture volume");
	}
	const docs = join(root, "docs");
	const file = join(fixture.userData, "project-folders.json");
	await saveProjectFolders(project, [docs]);
	const temporary = join(root, "project-before-rename");
	await rename(project, temporary);
	await rename(temporary, renamed);
	expect(await loadSessionProjectFolders(renamed)).toEqual([docs]);
	await saveProjectFolders(renamed, []);
	expect(await loadSessionProjectFolders(renamed)).toEqual([]);
	expect(JSON.parse(await readFile(file, "utf8"))).toEqual({});
});

it("keeps a previously saved unavailable folder without accepting it as a new folder", async () => {
	const project = join(root, "one");
	const other = join(root, "two");
	const docs = join(root, "docs");
	const assets = join(root, "assets");
	await saveProjectFolders(project, [docs]);
	await rm(docs, { recursive: true });
	await writeFile(docs, "Replaced with a regular file");
	await saveProjectFolders(project, [docs, assets]);
	expect(await loadSessionProjectFolders(project)).toEqual([docs, assets]);
	await expect(saveProjectFolders(other, [docs])).rejects.toThrow("must be a directory");
	await expect(saveProjectFolders(other, [join(root, "missing")])).rejects.toThrow();
	await saveProjectFolders(project, [assets]);
	expect(await loadSessionProjectFolders(project)).toEqual([assets]);
});

it("reports unreadable settings and preserves the record when a subsequent save fails", async () => {
	const project = join(root, "one");
	const file = join(fixture.userData, "project-folders.json");
	await saveProjectFolders(project, [join(root, "docs")]);
	const unreadable = '{"/project":false}';
	await writeFile(file, unreadable);
	await expect(loadProjectFolders(project)).rejects.toThrow();
	await expect(saveProjectFolders(project, [])).rejects.toThrow();
	expect(await readFile(file, "utf8")).toBe(unreadable);
});
