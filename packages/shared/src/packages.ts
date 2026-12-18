import gt from "semver/functions/gt.js";
import valid from "semver/functions/valid.js";

/** npm 不在 PATH 上的错误哨兵（backend 抛出、renderer 映射为 i18n 文案；IPC 只保留 message，故放 message 前缀） */
export const NPM_NOT_FOUND_SENTINEL = "PERCHO_NPM_NOT_FOUND";

export type CatalogPackageType = "extension" | "skill" | "prompt" | "theme";

/** 社区目录快照中的 npm 包，仅包含展示字段。 */
export interface CatalogPackage {
	name: string;
	description: string;
	author: string;
	/** 官网未分类时为空数组。 */
	types: string[];
	/** 月下载量 */
	downloads: number;
	/** 更新时间（ms epoch） */
	updatedAt: number;
}

/** 启发式识别提供 subagent 能力的社区包（安装提醒，不作为安全边界）。 */
export function isSubagentPackage(pkg: Pick<CatalogPackage, "name" | "description">): boolean {
	return /sub-?agent/i.test(`${pkg.name} ${pkg.description}`);
}

export interface CatalogSnapshot {
	generatedAt: string;
	/** 按下载量降序，同下载量按包名排序。 */
	packages: CatalogPackage[];
}

/** 旧环境搜索卡片：无类别时为 ["package"]，并带有 npm 安装源。 */
export interface LegacyCatalogPackage extends CatalogPackage {
	installSource: string;
}

/** 仅供旧版桌面端的环境目录搜索 RPC。 */
export interface LegacyCatalogSearchResult {
	packages: LegacyCatalogPackage[];
	total: number;
	page: number;
	pageSize: number;
}

/** 已配置的包（settings.json 里的安装记录，用于「已安装」态匹配） */
export interface ConfiguredPackageInfo {
	source: string;
	scope: "user" | "project";
	/** SDK 实际安装路径中的版本；无需联网，未安装或无法读取时省略。 */
	installedVersion?: string;
}

export interface InstalledPackageInfo extends ConfiguredPackageInfo {
	id: string;
	name: string;
	description: string;
	types: CatalogPackageType[];
	kind: "package" | "local";
	installedPath?: string;
	status: "installed" | "missing" | "unreadable" | "conflict";
	error?: string;
	declarations: string[];
	projectOverrides?: string[];
}

export interface PackageInventory {
	packages: InstalledPackageInfo[];
	userError?: string;
	project?: { path: string; error?: string };
}

export interface BuiltinCapabilityInfo {
	id: string;
	name: string;
	description: string;
	available: boolean;
	reason?: string;
}

/** 同一安装源可以同时存在于用户与项目范围。 */
export function configuredPackageKey(pkg: { source: string; scope: string }): string {
	return `${pkg.scope}:${pkg.source}`;
}

/** npm 版本查询结果；与项目、安装范围及本地安装版本无关。 */
export interface PackageUpdateInfo {
	name: string;
	/** registry 上的 latest；查不到时为空串 */
	latest: string;
}

export type PackageUpdateResult =
	| {
			status: "updated" | "unchanged" | "skipped";
			from: string;
			to: string;
			reload?: { reloaded: number; busy: number; failed: number };
	  }
	| {
			status: "failed";
			stage: "context" | "before-install" | "install" | "verify";
			error: string;
			from?: string;
			to?: string;
	  };

export function isExactPackageVersion(version: string): boolean {
	return Boolean(
		valid(version) && /^[0-9]+\.[0-9]+\.[0-9]+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(version),
	);
}

/** Only unpinned and latest npm sources are eligible for updates. */
export function updatableNpmPackageName(source: string): string | null {
	const match = /^npm:((?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*)(?:@latest)?$/.exec(source);
	const name = match?.[1];
	if (!name || name.length > 214 || name === "node_modules" || name === "favicon.ico") return null;
	return name;
}

export function isNewerVersion(latest: string, installed: string): boolean {
	return Boolean(valid(latest) && valid(installed) && gt(latest, installed));
}

/** npm: 源 → 包名（剥版本后缀，兼容 @scope/name） */
export function npmSourceToPackageName(source: string): string | null {
	if (!source.startsWith("npm:")) return null;
	const spec = source.slice(4);
	const searchFrom = spec.startsWith("@") ? spec.indexOf("/") + 1 : 1;
	const at = spec.indexOf("@", searchFrom);
	return at > 0 ? spec.slice(0, at) : spec;
}
