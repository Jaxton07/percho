import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DefaultPackageManager, getAgentDir, SettingsManager } from "@earendil-works/pi-coding-agent";
import type {
	CatalogPackageType,
	LegacyCatalogSearchResult,
	PackageUpdateInfo,
	PackageUpdateResult,
} from "@percho/shared";
import {
	isExactPackageVersion,
	isNewerVersion,
	NPM_NOT_FOUND_SENTINEL,
	npmSourceToPackageName,
	updatableNpmPackageName,
} from "@percho/shared";
import { createLogger } from "../log";
import { builtinCapabilities } from "../project/builtin-extensions";
import { fetchPackageCatalog } from "./catalog";
import { readPackageInventory } from "./inventory";

const log = createLogger("backend");

/** 整轮 registry 查询共用时间预算，避免包数量放大离线等待。 */
const UPDATE_CHECK_TIMEOUT_MS = 8_000;
const UPDATE_CHECK_CONCURRENCY = 4;
const PACKAGE_NAME_PATTERN = /^(@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/i;

export { NPM_NOT_FOUND_SENTINEL };

export interface PackageContext {
	cwd: string;
	projectTrusted: boolean;
	validate?: () => void | Promise<void>;
}

/** 判断错误是否为 spawn npm ENOENT（GUI 启动 PATH 不含 npm 安装目录时的典型报错，issue #18） */
export function isNpmSpawnEnoent(err: unknown): boolean {
	if (
		/(^|\b)spawn(\s+[^\s]+)*\s+npm(\.\w+)?\s+ENOENT\b/.test(err instanceof Error ? err.message : String(err))
	) {
		return true;
	}
	const code = (err as { code?: unknown } | null)?.code;
	const syscall = (err as { syscall?: unknown } | null)?.syscall;
	return code === "ENOENT" && typeof syscall === "string" && /\bnpm\b/.test(syscall);
}

/** npm ENOENT 时换为带哨兵的可读错误，其余原样抛出 */
function rethrowPackageError(err: unknown): never {
	if (isNpmSpawnEnoent(err)) {
		throw new Error(
			`${NPM_NOT_FOUND_SENTINEL}: npm executable not found on PATH (install Node.js, then restart the app)`,
		);
	}
	throw err;
}

/**
 * 安装环境中的包管理：安装、卸载、更新和本地清单。
 * 装/卸后委托空闲会话热重载；忙碌者跳过，不排队补重载（对齐 CLI /reload）。
 */
export class PackageAdmin {
	private mutationQueue: Promise<void> = Promise.resolve();

	constructor(
		private readonly deps: {
			reloadIdleSessions: (cwd?: string) => Promise<unknown>;
			defaultCwd?: string;
		},
	) {}

	/** 每次读取新的设置快照；项目上下文显式传入，不从启动目录猜测。 */
	private createPackageManager(context?: PackageContext) {
		const cwd = context?.cwd ?? this.deps.defaultCwd ?? process.cwd();
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), {
			projectTrusted: context?.projectTrusted ?? false,
		});
		const [failure] = settingsManager.drainErrors();
		if (failure) throw failure.error;
		const packageManager = new DefaultPackageManager({
			cwd,
			agentDir: getAgentDir(),
			settingsManager,
			builtinExtensions: builtinCapabilities()
				.filter((item) => item.available)
				.map((item) => item.id),
		});
		return { packageManager, settingsManager };
	}

	/** 读快照、执行、落盘和重载属于同一个写操作；失败不阻塞后续操作。 */
	private mutate(
		context: PackageContext | undefined,
		action: (manager: DefaultPackageManager, settings: SettingsManager) => Promise<void>,
	) {
		const work = this.mutationQueue.then(async () => {
			try {
				await context?.validate?.();
				const { packageManager, settingsManager } = this.createPackageManager(context);
				await action(packageManager, settingsManager);
				await settingsManager.flush();
				const [failure] = settingsManager.drainErrors();
				if (failure) throw failure.error;
			} catch (err) {
				rethrowPackageError(err);
			}
			await this.deps.reloadIdleSessions(context?.cwd);
		});
		this.mutationQueue = work.catch(() => {});
		return work;
	}

	/** 仅供旧版桌面端通过环境 RPC 搜索 pi.dev 社区包目录。 */
	async searchPackages(
		query: string,
		type?: CatalogPackageType | "",
		page?: number,
	): Promise<LegacyCatalogSearchResult> {
		return fetchPackageCatalog({ query, type: type || undefined, page });
	}

	async getPackageInventory(context?: PackageContext) {
		if (context && !context.projectTrusted) {
			const inventory = await readPackageInventory();
			return { ...inventory, project: { path: context.cwd, error: "Project is not trusted" } };
		}
		return readPackageInventory(context?.cwd);
	}

	/** 安装社区包（npm:<name>，用户级）；成功后委托空闲会话重载。 */
	async installPackage(name: string): Promise<void> {
		if (!PACKAGE_NAME_PATTERN.test(name)) {
			throw new Error(`Invalid package name: ${name}`);
		}
		await this.mutate(undefined, async (manager) => {
			const existing = await this.assertUnambiguous(`npm:${name}`, "user");
			if (existing) throw new Error(`Package already configured: npm:${name}`);
			await manager.installAndPersist(`npm:${name}`);
		});
		log.info("package installed", name);
	}

	/** 卸载已配置的包（按 source + scope 移除并持久化）；成功后委托空闲会话重载。 */
	async removePackage(source: string, scope: "user" | "project", context?: PackageContext): Promise<void> {
		if (scope === "project" && !context?.projectTrusted)
			throw new Error("Project package removal requires trust");
		await this.mutate(scope === "project" ? context : undefined, async (manager, settings) => {
			await this.assertUnambiguous(source, scope, scope === "project" ? context : undefined, true);
			await (scope === "project" ? context?.validate?.() : undefined);
			if (scope === "user") {
				const removed = await manager.removeAndPersist(source, { local: false });
				if (!removed) throw new Error(`Package not installed: ${source}`);
				return;
			}
			if (!context) throw new Error("Project package removal requires trust");
			const original = (settings.getProjectSettings().packages ?? []).filter(
				(entry) => (typeof entry === "string" ? entry : entry.source) === source,
			);
			if (original.length !== 1) throw new Error(`Package declaration changed: ${source}`);
			await manager.remove(source, { local: true });
			await context.validate?.();
			await this.assertUnambiguous(source, scope, context, true);
			await context.validate?.();
			const fresh = SettingsManager.create(context.cwd, getAgentDir(), { projectTrusted: true });
			const [failure] = fresh.drainErrors();
			if (failure) throw failure.error;
			const declarations = fresh.getProjectSettings().packages ?? [];
			const matches = declarations.filter(
				(entry) => (typeof entry === "string" ? entry : entry.source) === source,
			);
			if (matches.length !== 1 || JSON.stringify(matches[0]) !== JSON.stringify(original[0]))
				throw new Error(`Package declaration changed: ${source}`);
			fresh.setProjectPackages(
				declarations.filter((entry) => (typeof entry === "string" ? entry : entry.source) !== source),
			);
			await fresh.flush();
			const [writeFailure] = fresh.drainErrors();
			if (writeFailure) throw writeFailure.error;
		});
		log.info("package removed", source, { scope });
	}

	async updatePackage(
		source: string,
		scope: "user" | "project",
		targetVersion: string,
		context?: PackageContext,
	): Promise<PackageUpdateResult> {
		const work = this.mutationQueue.then(async (): Promise<PackageUpdateResult> => {
			let stage: "context" | "before-install" | "install" | "verify" = "before-install";
			let from: string | undefined;
			let to: string | undefined;
			try {
				stage = "context";
				if (scope === "project" && !context?.projectTrusted)
					throw new Error("Project package update requires trust");
				await (scope === "project" ? context?.validate?.() : undefined);
				stage = "before-install";
				const name = updatableNpmPackageName(source);
				if (!name || !isExactPackageVersion(targetVersion))
					throw new Error("Invalid package source or target version");
				await this.assertUnambiguous(source, scope, scope === "project" ? context : undefined, true);
				const { packageManager } = this.createPackageManager(scope === "project" ? context : undefined);
				const entry = packageManager
					.listConfiguredPackages()
					.find((p) => p.source === source && p.scope === scope);
				if (!entry) throw new Error(`Package not configured: ${source}`);
				from = await this.readInstalledVersion(entry.installedPath);
				if (!from || !isExactPackageVersion(from))
					throw new Error(`Installed package version unavailable: ${source}`);
				if (!isNewerVersion(targetVersion, from)) return { status: "skipped", from, to: from };
				stage = "context";
				await (scope === "project" ? context?.validate?.() : undefined);
				stage = "install";
				await packageManager.install(`npm:${name}@${targetVersion}`, { local: scope === "project" });
				stage = "verify";
				const fresh = this.createPackageManager(scope === "project" ? context : undefined).packageManager;
				const installed = fresh
					.listConfiguredPackages()
					.find((p) => p.source === source && p.scope === scope);
				to = await this.readInstalledVersion(installed?.installedPath);
				if (!to || !isExactPackageVersion(to))
					throw new Error(`Installed package version unavailable after update: ${source}`);
				if (to !== from && to !== targetVersion)
					throw new Error(`Installed version ${to} does not match target ${targetVersion}`);
				let reload: { reloaded: number; busy: number; failed: number };
				try {
					const report = (await this.deps.reloadIdleSessions(
						scope === "project" ? context?.cwd : undefined,
					)) as { reloaded: number; skipped: { reason: string }[] };
					reload = {
						reloaded: report.reloaded,
						busy: report.skipped.filter((s) => s.reason !== "failed").length,
						failed: report.skipped.filter((s) => s.reason === "failed").length,
					};
				} catch (err) {
					log.warn("package reload failed", err);
					reload = { reloaded: 0, busy: 0, failed: 1 };
				}
				return { status: to === from ? "unchanged" : "updated", from, to, reload };
			} catch (err) {
				let error = err instanceof Error ? err.message : String(err);
				if (isNpmSpawnEnoent(err))
					error = `${NPM_NOT_FOUND_SENTINEL}: npm executable not found on PATH (install Node.js, then restart the app)`;
				return { status: "failed", stage, error, ...(from ? { from } : {}), ...(to ? { to } : {}) };
			}
		});
		this.mutationQueue = work.then(
			() => {},
			() => {},
		);
		return work;
	}

	private async assertUnambiguous(
		source: string,
		scope: "user" | "project",
		context?: PackageContext,
		required = false,
	) {
		const inventory = await this.getPackageInventory(context);
		if (inventory.userError) throw new Error(inventory.userError);
		if (scope === "project" && inventory.project?.error) throw new Error(inventory.project.error);
		const name = npmSourceToPackageName(source);
		const entry = inventory.packages.find(
			(item) =>
				item.scope === scope &&
				item.kind === "package" &&
				(item.declarations.includes(source) || (name && npmSourceToPackageName(item.source) === name)),
		);
		if (entry?.status === "conflict" || (entry?.declarations.length ?? 0) > 1)
			throw new Error(`Ambiguous package declarations: ${source}`);
		if (required && !entry?.declarations.includes(source))
			throw new Error(`Package not configured: ${source}`);
		return entry;
	}

	/** 复用 SDK 的路径解析，覆盖项目安装和旧全局安装目录。 */
	private async readInstalledVersion(installedPath: string | undefined): Promise<string | undefined> {
		if (!installedPath) return undefined;
		try {
			const raw = await readFile(join(installedPath, "package.json"), "utf8");
			const version = (JSON.parse(raw) as { version?: unknown }).version;
			return typeof version === "string" ? version : undefined;
		} catch {
			return undefined;
		}
	}

	/** registry 上的 latest 版本；失败/超时返回 undefined（不抛，避免一个包拖垮整表） */
	private async fetchLatestVersion(name: string, signal: AbortSignal): Promise<string | undefined> {
		try {
			const res = await fetch(`https://registry.npmjs.org/${name.replace("/", "%2F")}/latest`, {
				signal,
			});
			if (!res.ok) return undefined;
			const version = ((await res.json()) as { version?: unknown }).version;
			return typeof version === "string" ? version : undefined;
		} catch {
			return undefined;
		}
	}

	/** 检查已配置扩展的可用更新（只读：不安装、不重载） */
	async checkPackageUpdates(packageNames: string[]): Promise<PackageUpdateInfo[]> {
		const names = [...new Set(packageNames)];
		if (names.some((name) => !PACKAGE_NAME_PATTERN.test(name))) {
			throw new Error("Invalid package name");
		}
		const latestByName = new Map<string, string | undefined>();
		const signal = AbortSignal.timeout(UPDATE_CHECK_TIMEOUT_MS);
		let next = 0;
		await Promise.all(
			Array.from({ length: Math.min(UPDATE_CHECK_CONCURRENCY, names.length) }, async () => {
				while (next < names.length && !signal.aborted) {
					const name = names[next++];
					if (name) latestByName.set(name, await this.fetchLatestVersion(name, signal));
				}
			}),
		);
		return names.map((name) => ({ name, latest: latestByName.get(name) ?? "" }));
	}
}
