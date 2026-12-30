export const MAX_PROJECT_FOLDERS = 16;

export interface ProjectFolderSettings {
	primary: string;
	folders: string[];
}

/** Compare canonical directory paths without folding case on case-sensitive volumes. */
export function projectFolderKey(path: string, platform: string): string {
	const normalized = platform === "win32" ? path.replaceAll("\\", "/") : path;
	const key = normalized.replace(/\/+$/, "");
	if (platform === "win32" && /^[A-Za-z]:$/.test(key)) return `${key}/`;
	return key || "/";
}
