export const MAX_PROJECT_FOLDERS = 16;

export interface ProjectFolderSettings {
	primary: string;
	folders: string[];
}

/** Compare native picker paths and saved paths without altering their display spelling. */
export function projectFolderKey(path: string, platform: string): string {
	const normalized = platform === "win32" ? path.replaceAll("\\", "/").toLowerCase() : path;
	const key = normalized.replace(/\/+$/, "");
	if (platform === "win32" && /^[a-z]:$/.test(key)) return `${key}/`;
	return key || "/";
}
