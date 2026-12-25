import { existsSync, type FSWatcher, watch } from "node:fs";
import { mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@percho/backend";
import {
	isUiPluginFeedId,
	type UiPluginFeedSnapshot,
	type UiPluginInfo,
	type UiPluginManifest,
	type UiPluginsConfig,
} from "@percho/shared";
import { app } from "electron";
import { buildPlugin } from "./build";
import {
	defaultUiPluginsConfig,
	ensureUiPluginFeedInstallation,
	loadUiPluginsConfig,
	migrateUiPluginsConfig,
	type UiPluginsConfigCommand,
	updateUiPluginsConfig,
} from "./config";
import { directoryIdentity, physicalDirectory, registerLocalDirectory } from "./local-directory";

const log = createLogger("ui-plugins");

import { newestMtime } from "./fs-tree";
import { filterContributions, NAME_RE, readManifest, validateManifest } from "./manifest";
import { PluginFeedWatchers } from "./plugin-feeds";
import { PluginStateStore } from "./plugin-state";
import { builtinPluginsDir, pluginsDir, seedDocs } from "./seeder";

/** manifest 读取 + 校验 + contributions 过滤（manifest.ts）；资源目录等路径原语见 seeder.ts */
export { filterContributions } from "./manifest";
export { uiPluginsResourcesDir } from "./seeder";

type FeedReader = {
	name: string;
	feed: string;
	publish: (snapshot: UiPluginFeedSnapshot) => void;
	cancel: () => void;
};

export class UiPluginManager {
	readonly pluginState = new PluginStateStore(join(app.getPath("userData"), "ui-plugin-state"));
	private readonly pluginFeeds = new PluginFeedWatchers(app.getPath("userData"));
	private readonly feedReaders = new Set<FeedReader>();
	/** name → 扫描信息（scanAll 合成；buildError 是内存态，保留在 Map 里跨扫描存活） */
	private infos = new Map<string, UiPluginInfo>();
	/** name → 插件目录绝对路径（白名单：readCode/openDir 只接受扫描到的合法名） */
	private dirNames = new Map<string, string>();
	/** 同一进程内固定随包来源，不允许用户目录的同名插件接管免确认身份。 */
	private builtinNames = new Set<string>();
	private readonly builtinCode = new Map<string, string>();
	private builtinsScanned = false;
	/** 持久化配置缓存（updateConfig 后刷新；scanAll 时叠加） */
	private config: UiPluginsConfig = defaultUiPluginsConfig();
	/** 热重载 watcher（startWatcher 启动；will-quit 时关闭） */
	private watcher?: FSWatcher;
	private watcherRetry?: NodeJS.Timeout;
	private retryDelay = 500;
	/** 插件名 → 防抖重建定时器（连续保存只重建一次） */
	private rebuildTimers = new Map<string, NodeJS.Timeout>();
	/** 配置提交与扫描发布共用一条串行链，旧扫描不能在新提交之后回灌缓存。 */
	private configWork: Promise<void> = Promise.resolve();

	constructor(readonly safeMode = false) {}

	private enqueueConfigWork<T>(work: () => Promise<T>): Promise<T> {
		const result = this.configWork.then(work);
		// 失败向调用者传播，但不毒化后续扫描/命令。
		this.configWork = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	/** Builds and code reads cannot race a managed directory move/replacement. */
	private directoryWork: Promise<void> = Promise.resolve();

	private enqueueDirectoryWork<T>(work: () => Promise<T>): Promise<T> {
		const result = this.directoryWork.then(work);
		this.directoryWork = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	registerLocal(source: string, checkWorkbench: () => void): Promise<string> {
		return this.enqueueDirectoryWork(() =>
			this.enqueueConfigWork(async () => {
				checkWorkbench();
				const root = await physicalDirectory(this.rootDir());
				const name = await registerLocalDirectory(
					source,
					root,
					(name) => this.builtinNames.has(name),
					(name) => {
						checkWorkbench();
						return updateUiPluginsConfig({ kind: "forget-plugin", name });
					},
				);
				await this.scanAllInner();
				return name;
			}),
		);
	}

	async removeLocal(
		name: string,
		confirm: (path: string) => Promise<boolean>,
		trash: (path: string) => Promise<void>,
		onRemoved: () => void,
	): Promise<boolean> {
		if (!NAME_RE.test(name)) throw new Error("插件名称非法");
		if (this.builtinNames.has(name)) throw new Error("不能删除内置插件");
		if (!this.dirNames.has(name)) throw new Error(`插件不存在：${name}`);
		const root = await physicalDirectory(this.rootDir());
		const target = join(root, name);
		const expected = await directoryIdentity(target);
		if (!(await confirm(target))) return false;
		return this.enqueueDirectoryWork(() =>
			this.enqueueConfigWork(async () => {
				if (this.builtinNames.has(name)) throw new Error("不能删除内置插件");
				const current = await directoryIdentity(target);
				if (
					(await physicalDirectory(this.rootDir())) !== root ||
					current.dev !== expected.dev ||
					current.ino !== expected.ino
				) {
					throw new Error("插件目录在确认期间已变动，请重试");
				}
				await trash(target);
				this.infos.delete(name);
				this.pruneFeedReaders();
				clearTimeout(this.rebuildTimers.get(name));
				this.rebuildTimers.delete(name);
				try {
					await updateUiPluginsConfig({ kind: "forget-plugin", name });
				} finally {
					// The move is irreversible here, even if saving the new configuration failed.
					this.dirNames.delete(name);
					try {
						await this.scanAllInner();
					} finally {
						onRemoved();
					}
				}
				return true;
			}),
		);
	}

	/** 确保插件根目录存在、分发规范文档、加载配置 + 首次扫描 */
	async init(): Promise<void> {
		await mkdir(pluginsDir(), { recursive: true });
		// 0.4.0 内置插件版本化缓存目录的遗留（seed 方案后不再需要，静默清掉）
		await rm(join(app.getPath("userData"), "ui-plugins-builtin"), { recursive: true, force: true }).catch(
			() => {},
		);
		await seedDocs();
		await migrateUiPluginsConfig();
		await this.scanAll();
	}

	/** 合成单个插件的 UiPluginInfo（内置身份只取决于宿主随包来源） */
	private async scanOne(name: string, srcDir: string): Promise<UiPluginInfo> {
		const manifest = await readManifest(srcDir);
		const invalidReason = validateManifest(name, manifest ?? {});
		const prev = this.infos.get(name);
		const builtin = this.builtinNames.has(name);
		const saved = this.config.plugins[name];
		const enabled = saved?.enabled ?? (builtin && manifest?.defaultEnabled === true);
		return {
			name,
			displayName: typeof manifest?.displayName === "string" ? manifest.displayName : undefined,
			description: typeof manifest?.description === "string" ? manifest.description : undefined,
			version: typeof manifest?.version === "string" ? manifest.version : undefined,
			perchoUi: manifest?.perchoUi,
			slots: manifest?.slots ?? {},
			contributions: filterContributions(manifest?.contributions),
			headless: manifest?.headless === true ? true : undefined,
			settings: invalidReason ? undefined : manifest?.settings,
			feeds: invalidReason || this.safeMode ? undefined : manifest?.feeds,
			enabled: enabled && (builtin || !!saved?.trusted),
			trusted: builtin || !!saved?.trusted,
			invalidReason: invalidReason ?? undefined,
			buildError: prev?.buildError,
			built: builtin ? this.builtinCode.has(name) : existsSync(join(srcDir, "dist/index.js")),
			builtin: builtin || undefined, // 用户插件不落字段（保持载荷干净）
		};
	}

	/** 扫描随包插件和 userData/ui-plugins/：校验 manifest 并合成 UiPluginInfo（叠加 config/产物状态） */
	scanAll(): Promise<UiPluginInfo[]> {
		return this.enqueueConfigWork(() => this.scanAllInner());
	}

	private async scanAllInner(): Promise<UiPluginInfo[]> {
		this.config = await loadUiPluginsConfig();
		if (!this.builtinsScanned) {
			const bundled = await readdir(builtinPluginsDir(), { withFileTypes: true }).catch((error) => {
				if (error.code === "ENOENT") return [];
				throw error;
			});
			this.builtinNames = new Set(
				bundled.filter((entry) => entry.isDirectory() && NAME_RE.test(entry.name)).map((entry) => entry.name),
			);
			this.builtinsScanned = true;
		}
		const dir = pluginsDir();
		const out: UiPluginInfo[] = [];
		const seen = new Set(this.builtinNames);
		const entries = await readdir(dir, { withFileTypes: true }).catch((err) => {
			log.error("scanAll readdir failed", err);
			return [];
		});
		for (const entry of entries) {
			if (entry.isDirectory() && NAME_RE.test(entry.name)) seen.add(entry.name);
		}
		for (const name of seen) {
			const srcDir = join(this.builtinNames.has(name) ? builtinPluginsDir() : dir, name);
			try {
				this.dirNames.set(name, srcDir);
				const info = await this.scanOne(name, srcDir);
				this.infos.set(name, info);
				out.push(info);
			} catch (err) {
				// 单插件扫描异常不阻断应用启动与其余插件（B2）：合成 invalid info 继续下一个
				const msg = err instanceof Error ? err.message : String(err);
				log.error("scanOne failed", name, err);
				const info: UiPluginInfo = {
					name,
					slots: {},
					contributions: [],
					enabled: false,
					trusted: false,
					built: false,
					builtin: this.builtinNames.has(name) || undefined,
					invalidReason: `扫描异常: ${msg}`,
				};
				this.infos.set(name, info);
				out.push(info);
			}
		}
		// 清理幽灵条目：目录已删除/改名的插件从两个 Map 移除（否则面板显示已删除插件直到重启）
		for (const stale of [...this.infos.keys()]) {
			if (!seen.has(stale)) this.infos.delete(stale);
		}
		for (const stale of [...this.dirNames.keys()]) {
			if (!seen.has(stale)) this.dirNames.delete(stale);
		}
		this.pruneFeedReaders();
		return out;
	}

	/** 列表（设置面板/加载器用）：读扫描缓存 */
	list(): UiPluginInfo[] {
		return Array.from(this.infos.values());
	}

	/** 按名取单个插件信息（无效名/未知插件返回 null） */
	info(name: string): UiPluginInfo | null {
		return this.infos.get(name) ?? null;
	}

	/** 代码、状态与桌宠只对已启用且信任的插件开放；共享工作台不提供调用者隔离。 */
	canUseState(name: string): boolean {
		const info = this.info(name);
		return !this.safeMode && Boolean(info?.enabled && info.trusted && !info.invalidReason);
	}

	private feedDenial(name: string, feed: string): "inactive" | "undeclared" | undefined {
		if (!this.canUseState(name)) return "inactive";
		if (!isUiPluginFeedId(feed) || !this.info(name)?.feeds?.includes(feed)) return "undeclared";
	}

	feedDirectory(name: string): Promise<string | null> {
		return this.enqueueConfigWork(async () => {
			if (!this.canUseState(name) || !this.info(name)?.feeds?.length) return null;
			const id = await ensureUiPluginFeedInstallation(name);
			return this.pluginFeeds.openDirectory(id);
		});
	}

	watchFeed(name: string, feed: string, publish: FeedReader["publish"]): () => void {
		const denied = this.feedDenial(name, feed);
		if (denied) {
			publish({ status: "unavailable", reason: denied });
			return () => {};
		}
		let stopFileWatch: (() => void) | undefined;
		let retry: NodeJS.Timeout | undefined;
		let retryDelay = 300;
		const reader: FeedReader = {
			name,
			feed,
			publish,
			cancel: () => {
				this.feedReaders.delete(reader);
				clearTimeout(retry);
				stopFileWatch?.();
			},
		};
		this.feedReaders.add(reader);
		const connect = async () => {
			if (!this.feedReaders.has(reader)) return;
			try {
				const directory = await this.feedDirectory(name);
				if (!this.feedReaders.has(reader)) return;
				if (!directory) {
					reader.cancel();
					publish({ status: "unavailable", reason: "inactive" });
					return;
				}
				stopFileWatch = this.pluginFeeds.subscribe(directory, feed, (snapshot) => {
					if (this.feedReaders.has(reader)) publish(snapshot);
				});
			} catch {
				if (!this.feedReaders.has(reader)) return;
				if (retryDelay === 300) publish({ status: "unavailable", reason: "watchUnavailable" });
				retry = setTimeout(() => void connect(), retryDelay).unref();
				retryDelay = Math.min(retryDelay * 2, 5000);
			}
		};
		void connect();
		return reader.cancel;
	}

	private pruneFeedReaders(): void {
		for (const reader of this.feedReaders) {
			const reason = this.feedDenial(reader.name, reader.feed);
			if (!reason) continue;
			reader.cancel();
			reader.publish({ status: "unavailable", reason });
		}
	}

	/**
	 * 确保插件已构建：dist 缺失或源码比 dist 新 → 构建；force=true 无条件重建。
	 * 失败记 buildError（旧产物保留继续生效）；无效插件/未知名返回 false。
	 */
	ensureBuilt(name: string, force = false): Promise<boolean> {
		return this.enqueueDirectoryWork(() => this.ensureBuiltInner(name, force));
	}

	private async ensureBuiltInner(name: string, force: boolean): Promise<boolean> {
		if (this.safeMode) return false;
		const info = this.infos.get(name);
		if (!info || info.invalidReason) return false;
		const pluginDir = this.dirNames.get(name);
		const manifest = await readManifest(pluginDir ?? "");
		if (!pluginDir || !manifest || typeof manifest.main !== "string") return false;
		if (info.builtin) {
			if (!force && this.builtinCode.has(name)) return true;
			const result = await buildPlugin(pluginDir, manifest.main, { inMemory: true });
			if (result.ok && result.code !== undefined) this.builtinCode.set(name, result.code);
			const latest = this.infos.get(name);
			if (latest)
				this.infos.set(name, {
					...latest,
					built: this.builtinCode.has(name),
					buildError: result.ok ? undefined : result.error,
				});
			return result.ok;
		}
		const dist = join(pluginDir, "dist/index.js");
		try {
			let needsBuild = force || !existsSync(dist);
			if (!needsBuild) {
				const srcMtime = await newestMtime(pluginDir);
				const distStat = await stat(dist).catch(() => null);
				needsBuild = srcMtime === null || !distStat || srcMtime > distStat.mtimeMs;
			}
			if (needsBuild) {
				const res = await buildPlugin(pluginDir, manifest.main);
				// await 期间扫描/配置可能已更新或移除条目；构建只发布自己负责的字段。
				const latest = this.infos.get(name);
				if (latest && this.dirNames.get(name) === pluginDir) {
					this.infos.set(name, {
						...latest,
						buildError: res.ok ? undefined : res.error,
						built: res.ok || existsSync(dist),
					});
				}
				return res.ok;
			}
			return true;
		} catch (err) {
			log.error("ensureBuilt failed", name, err);
			return false;
		}
	}

	/**
	 * 读插件构建产物（白名单：只接受扫描到的合法名；先 ensureBuilt 再读 dist/index.js）。
	 * 返回 { manifest, code } 或 { error }。
	 */
	readCode(name: string): Promise<{ manifest: UiPluginManifest; code: string } | { error: string }> {
		return this.enqueueDirectoryWork(() => this.readCodeInner(name));
	}

	private async readCodeInner(
		name: string,
	): Promise<{ manifest: UiPluginManifest; code: string } | { error: string }> {
		if (!this.canUseState(name)) return { error: "Plugin is not enabled" };
		const pluginDir = this.dirNames.get(name);
		if (!pluginDir) return { error: `未知插件 ${name}` };
		const ok = await this.ensureBuiltInner(name, false);
		const dist = join(pluginDir, "dist/index.js");
		// 允许旧产物兜底，但内置插件只认本进程从随包源码构建的产物。
		const builtin = this.builtinNames.has(name);
		if (!ok && !(builtin ? this.builtinCode.has(name) : existsSync(dist))) {
			return { error: this.infos.get(name)?.buildError ?? `构建失败：${name}` };
		}
		try {
			const [manifest, code] = await Promise.all([
				readManifest(pluginDir),
				builtin ? this.builtinCode.get(name) : readFile(dist, "utf-8"),
			]);
			if (code === undefined) return { error: `构建失败：${name}` };
			if (!manifest || validateManifest(name, manifest)) return { error: "manifest 校验失败" };
			// 未知 region 条目已被过滤（与 scanAll 合成 info 同源），registry 只注册已知区域
			const cleanManifest: UiPluginManifest = {
				...(manifest as UiPluginManifest),
				contributions: filterContributions(manifest.contributions),
			};
			return { manifest: cleanManifest, code };
		} catch (err) {
			log.error("readCode failed", name, err);
			return { error: String(err) };
		}
	}

	/** 插件目录绝对路径（白名单：只接受扫描到的合法名；无效名返回 null） */
	pluginDirOf(name: string): string | null {
		return this.dirNames.get(name) ?? null;
	}

	/** 插件根目录绝对路径 */
	rootDir(): string {
		return pluginsDir();
	}

	/**
	 * 启动热重载 watcher：监听插件目录（recursive），变更落在某插件的 src/ 或 plugin.json
	 * → 300ms 防抖后重新扫描+构建（无论成败）→ 回调通知（推 { kind: "changed", name }）。
	 * dist/ 下的构建产物事件忽略（否则构建自身会触发重建死循环）；watch 失败只告警不致命。
	 * 内置插件只从随包资源构建，忽略旧导出副本。
	 */
	startWatcher(onChange: (name: string) => void): void {
		if (this.watcher || this.watcherRetry || this.safeMode) return;
		const retry = (error?: unknown) => {
			if (error) log.error("插件目录监听失败，将自动重试，仍可手动重建", error);
			this.watcherRetry = setTimeout(() => {
				this.watcherRetry = undefined;
				this.startWatcher(onChange);
			}, this.retryDelay);
			this.retryDelay = Math.min(this.retryDelay * 2, 30000);
		};
		try {
			const current = watch(pluginsDir(), { recursive: true }, (_event, filename) => {
				if (this.watcher !== current || typeof filename !== "string") return;
				this.retryDelay = 500;
				const [name, folder] = filename.split(/[\\/]/);
				if (!name || !NAME_RE.test(name) || this.builtinNames.has(name)) return;
				if (folder === "dist" || (!folder && !this.infos.has(name))) return;
				this.scheduleRebuild(name, onChange);
			});
			this.watcher = current;
			const lost = (error?: unknown) => {
				if (this.watcher !== current) return;
				this.watcher = undefined;
				if (error) current.close();
				retry(error);
			};
			current.on("error", lost);
			current.once("close", lost);
		} catch (error) {
			retry(error);
		}
	}

	/** 300ms 防抖：连续保存只重建一次；删除时也通知工作台卸载贡献，避免残留桌宠窗口 */
	private scheduleRebuild(name: string, onChange: (name: string) => void): void {
		clearTimeout(this.rebuildTimers.get(name));
		// 定时器同时标记本次构建的所有权；新保存、禁用、删除或退出会撤销它。
		const current = () => this.rebuildTimers.get(name) === timer;
		const timer = setTimeout(async () => {
			try {
				await this.scanAll();
				if (!current()) return;
				await this.enqueueDirectoryWork(async () => {
					if (current() && this.canUseState(name)) await this.ensureBuiltInner(name, false);
				});
				if (current()) onChange(name);
			} catch (error) {
				log.error("插件自动重建失败", error);
			} finally {
				if (current()) this.rebuildTimers.delete(name);
			}
		}, 300);
		this.rebuildTimers.set(name, timer);
	}

	/** 关闭 watcher 并清防抖定时器（app will-quit 时调用） */
	disposeWatcher(): void {
		for (const timer of this.rebuildTimers.values()) clearTimeout(timer);
		this.rebuildTimers.clear();
		clearTimeout(this.watcherRetry);
		this.watcherRetry = undefined;
		const current = this.watcher;
		this.watcher = undefined;
		current?.close();
		for (const reader of this.feedReaders) reader.cancel();
		this.pluginFeeds.dispose();
	}

	/** 提交配置意图并刷新扫描缓存；两步与其他扫描整体串行。 */
	updateConfig(command: UiPluginsConfigCommand): Promise<void> {
		return this.enqueueConfigWork(async () => {
			await updateUiPluginsConfig(
				command.kind === "set-plugin-enabled" && this.builtinNames.has(command.name)
					? { ...command, kind: "set-builtin-enabled" }
					: command,
			);
			if (command.kind === "set-plugin-enabled" && !command.enabled) {
				clearTimeout(this.rebuildTimers.get(command.name));
				this.rebuildTimers.delete(command.name);
			}
			await this.scanAllInner();
		});
	}
}
