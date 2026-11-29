import { type EnvironmentRef, environmentEntityRef, environmentKey, LOCAL_ENVIRONMENT } from "@percho/shared";
import { getExecutionApi } from "../environment-api";

// Paths are renderer identities, not paths to use for local IO.
const dailyDirs = new Map<string, string>();
// Historical remote directories are classification only, never navigation targets.
const legacyRemoteDirs = new Set<string>();
type DirectoryListener = () => void | Promise<void>;
const listeners = new Set<DirectoryListener>();
let revision = 0;

export function getDailyDirectoriesRevision(): number {
	return revision;
}
export function onDailyDirectoriesChanged(listener: DirectoryListener): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}
function changed(): void {
	revision++;
	for (const listener of listeners) void Promise.resolve(listener()).catch(() => {});
}
/** Wait for the existing navigation writer before discarding a connection's classification source. */
export async function flushDailyDirectories(): Promise<void> {
	await Promise.all([...listeners].map((listener) => listener()));
}

export async function initDailyDir(environment: EnvironmentRef = LOCAL_ENVIRONMENT): Promise<string | null> {
	if (environment.kind !== "local") return null;
	const key = environmentKey(environment);
	const cached = dailyDirs.get(key);
	if (cached) return cached;
	try {
		const dir = await getExecutionApi(environment).getDailyDir();
		if (dir) rememberDailyDirectory(dir);
	} catch (error) {
		console.error("日常空间目录获取失败", error);
	}
	return dailyDirs.get(key) ?? null;
}

export function getDailyDirCached(environment: EnvironmentRef = LOCAL_ENVIRONMENT): string | null {
	return environment.kind === "local" ? (dailyDirs.get(environmentKey(environment)) ?? null) : null;
}

export function getDailyDirsCached(): string[] {
	return [...dailyDirs.values()];
}

export function isDailyCwd(cwd: string | null | undefined): boolean {
	return typeof cwd === "string" && getDailyDirCached() === cwd;
}

export function isExcludedDailyCwd(cwd: string | null | undefined): boolean {
	return isDailyCwd(cwd) || isRetiredRemoteDailyCwd(cwd);
}

export function isRetiredRemoteDailyCwd(cwd: string | null | undefined): boolean {
	if (typeof cwd !== "string") return false;
	const candidate = environmentEntityRef(cwd);
	if (candidate.environment.kind !== "ssh") return false;
	return [...legacyRemoteDirs].some((entry) => {
		const root = environmentEntityRef(entry);
		const path = root.id.replace(/\/+$/, "");
		return (
			environmentKey(root.environment) === environmentKey(candidate.environment) &&
			(candidate.id === path || candidate.id.startsWith(`${path}/`))
		);
	});
}

export function setDailyDirForTest(
	dir: string | null,
	environment: EnvironmentRef = LOCAL_ENVIRONMENT,
): void {
	const key = environmentKey(environment);
	if (environment.kind !== "local") {
		if (dir === null) {
			for (const cwd of legacyRemoteDirs)
				if (environmentKey(environmentEntityRef(cwd).environment) === key) legacyRemoteDirs.delete(cwd);
		} else legacyRemoteDirs.add(dir);
	} else if (dir === null) dailyDirs.delete(key);
	else dailyDirs.set(key, dir);
	changed();
}

/** Restore only previously known environment directory identities; no filesystem access. */
export function rememberDailyDirectory(cwd: string): void {
	const environment = environmentEntityRef(cwd).environment;
	if (environment.kind === "local") {
		const key = environmentKey(environment);
		if (dailyDirs.get(key) === cwd) return;
		dailyDirs.set(key, cwd);
	} else {
		if (legacyRemoteDirs.has(cwd)) return;
		legacyRemoteDirs.add(cwd);
	}
	changed();
}

export function getLegacyRemoteDailyDirs(): string[] {
	return [...legacyRemoteDirs];
}
