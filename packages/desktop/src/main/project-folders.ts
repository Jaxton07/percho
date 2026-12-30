import { realpath } from "node:fs/promises";
import { isAbsolute, join, parse } from "node:path";
import { JsonStore, validateProjectDirectory } from "@percho/backend";
import {
	environmentEntityId,
	LOCAL_ENVIRONMENT,
	MAX_PROJECT_FOLDERS,
	type ProjectFolderSettings,
	projectFolderKey,
} from "@percho/shared";
import { app } from "electron";
import { getDailyDir } from "./daily";

function absoluteFolder(path: string): string {
	if (
		!isAbsolute(path) ||
		path.includes("\0") ||
		(process.platform === "win32" && parse(path).root.length < 3)
	)
		throw new Error("Project folder must be an absolute local path");
	return path;
}

function key(path: string): string {
	return projectFolderKey(path, process.platform);
}

async function projectDirectory(cwd: string): Promise<string | null> {
	const requested = absoluteFolder(environmentEntityId(LOCAL_ENVIRONMENT, cwd));
	const daily = getDailyDir();
	if (key(requested) === key(daily)) return null;
	const canonical = await validateProjectDirectory(requested);
	const canonicalDaily = await realpath(daily).catch(() => daily);
	return key(canonical) === key(canonicalDaily) ? null : canonical;
}

function appendFolder(folders: string[], seen: Set<string>, folder: string): void {
	const folderKey = key(folder);
	if (seen.has(folderKey)) return;
	if (folders.length === MAX_PROJECT_FOLDERS) throw new Error("Too many project folders");
	seen.add(folderKey);
	folders.push(folder);
}

// A case-only rename or an older Windows key can leave a different spelling on disk.
// Check the filesystem before matching it to a project on a case-sensitive volume.
async function equivalentProjectKeys(projects: Record<string, string[]>, project: string): Promise<string[]> {
	const variants = Object.keys(projects).filter(
		(saved) => saved !== project && saved.toLowerCase() === project.toLowerCase(),
	);
	const matches = await Promise.all(
		variants.map(async (saved) => {
			const canonical = await realpath(saved).catch(() => null);
			return canonical !== null && key(canonical) === project ? saved : null;
		}),
	);
	return matches.filter((match) => match !== null);
}

async function foldersForProject(primary: string): Promise<string[]> {
	const project = key(primary);
	const projects = await store().readStrict();
	if (projects[project]) return projects[project];
	const [previous] = await equivalentProjectKeys(projects, project);
	return previous === undefined ? [] : (projects[previous] ?? []);
}

function store(): JsonStore<Record<string, string[]>> {
	return new JsonStore({
		path: join(app.getPath("userData"), "project-folders.json"),
		defaultValue: () => ({}),
		parse: (text) => {
			const value: unknown = JSON.parse(text);
			if (!value || typeof value !== "object" || Array.isArray(value))
				throw new Error("Invalid project folder settings");
			return Object.fromEntries(
				Object.entries(value).map(([cwd, folders]) => {
					if (!Array.isArray(folders) || folders.some((folder) => typeof folder !== "string"))
						throw new Error("Invalid project folder list");
					const project = key(absoluteFolder(cwd));
					const normalized: string[] = [];
					const seen = new Set([project]);
					for (const folder of folders) appendFolder(normalized, seen, absoluteFolder(folder));
					return [project, normalized];
				}),
			);
		},
	});
}

export async function loadProjectFolders(cwd: string): Promise<ProjectFolderSettings> {
	const primary = await projectDirectory(cwd);
	if (!primary) throw new Error("Daily chat does not have project folder settings");
	return { primary, folders: await foldersForProject(primary) };
}

export async function loadSessionProjectFolders(cwd: string): Promise<string[]> {
	const primary = await projectDirectory(cwd);
	return primary ? foldersForProject(primary) : [];
}

let lastSave = Promise.resolve();
export function saveProjectFolders(cwd: string, input: readonly string[]): Promise<void> {
	// Queue before filesystem checks so a slower validation cannot overtake a newer save.
	const write = lastSave.then(async () => {
		const primary = await projectDirectory(cwd);
		if (!primary) throw new Error("Daily chat does not have project folder settings");
		const project = key(primary);
		const persistence = store();
		const projects = await persistence.readStrict();
		const equivalentKeys = await equivalentProjectKeys(projects, project);
		const previousKey = projects[project] ? project : (equivalentKeys[0] ?? project);
		const previous = new Set(projects[previousKey] ?? []);
		const seen = new Set([project]);
		const folders: string[] = [];
		for (const path of new Set(input)) {
			const folder = absoluteFolder(path);
			const folderKey = key(folder);
			if (seen.has(folderKey)) continue;
			// Previously saved paths remain editable even if they no longer point to an available folder.
			const canonical = previous.has(folder) ? folder : await validateProjectDirectory(folder);
			appendFolder(folders, seen, canonical);
		}
		await persistence.update((projects) => {
			for (const equivalent of equivalentKeys) delete projects[equivalent];
			if (folders.length) projects[project] = folders;
			else delete projects[project];
		});
	});
	lastSave = write.catch(() => {});
	return write;
}
