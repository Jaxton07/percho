import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { createLogger, JsonStore } from "@percho/backend";
import type { UiPluginsConfig } from "@percho/shared";
import { app } from "electron";

const log = createLogger("ui-plugins-config");
const CONFIG_VERSION = 1;
type StoredConfig = Partial<UiPluginsConfig> & {
	version?: number;
	enabled?: boolean;
	feedInstallations?: unknown;
};
const FEED_INSTALLATION_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;

/** 配置损坏/缺失时默认不启用任何插件。 */
export function defaultUiPluginsConfig(): UiPluginsConfig {
	return { plugins: {}, assignments: {} };
}

function uiPluginsConfigPath(): string {
	return join(app.getPath("userData"), "ui-plugins.json");
}

function configStore(): JsonStore<StoredConfig | null> {
	return new JsonStore<StoredConfig | null>({
		path: uiPluginsConfigPath(),
		defaultValue: () => null,
	});
}

/** 字段校验 + 默认值填充（未知字段丢弃；enabled/trusted 必须 boolean 否则归默认） */
function normalize(parsed: StoredConfig): UiPluginsConfig {
	// 旧版缺失或无效的总开关也视为关闭，不能让休眠插件因升级而执行。
	const allowEnabled = parsed.version === CONFIG_VERSION || parsed.enabled === true;
	const plugins: UiPluginsConfig["plugins"] = {};
	if (parsed.plugins && typeof parsed.plugins === "object") {
		for (const [name, p] of Object.entries(parsed.plugins)) {
			if (!p || typeof p !== "object") continue;
			plugins[name] = {
				enabled: allowEnabled && p.enabled === true,
				trusted: typeof p.trusted === "boolean" ? p.trusted : false,
				...(p.workbenchTrusted === true ? { workbenchTrusted: true } : {}),
			};
		}
	}
	// assignments 指向不存在/未启用插件的条目保留但运行时忽略（不主动清理，避免与扫描时序打架）
	const assignments: UiPluginsConfig["assignments"] = {};
	if (parsed.assignments && typeof parsed.assignments === "object") {
		for (const [slot, name] of Object.entries(parsed.assignments)) {
			if (typeof name === "string") assignments[slot] = name;
		}
	}
	return {
		plugins,
		assignments,
	};
}

/** 启动时持久化迁移；失败时读取路径仍按同一规则归一化，不恢复旧总关下的插件。 */
export async function migrateUiPluginsConfig(): Promise<void> {
	const store = configStore();
	const parsed = await store.read();
	if (!parsed || typeof parsed !== "object" || parsed.version === CONFIG_VERSION) return;
	try {
		await store.update((draft) => ({
			...normalize(draft ?? {}),
			version: CONFIG_VERSION,
			feedInstallations: draft?.feedInstallations,
		}));
	} catch (err) {
		log.error("ui-plugins config migration failed", err);
	}
}

/** 读取持久化配置；文件缺失/损坏返回默认（配置损坏不应阻塞插件系统）。 */
export async function loadUiPluginsConfig(): Promise<UiPluginsConfig> {
	const parsed = await configStore().read();
	return normalize(parsed ?? {});
}

function feedInstallationMap(value: unknown): Record<string, unknown> | undefined {
	if (value && typeof value === "object" && !Array.isArray(value)) return value as Record<string, unknown>;
}

function savedFeedInstallation(value: unknown, name: string): string | undefined {
	if (value === undefined) return;
	const installations = feedInstallationMap(value);
	if (!installations) throw new Error("Invalid plugin feed installation map");
	if (!Object.hasOwn(installations, name)) return;
	const id = installations[name];
	if (typeof id !== "string" || !FEED_INSTALLATION_ID.test(id)) {
		throw new Error("Invalid plugin feed installation ID");
	}
	return id;
}

/** Directory identity belongs to the managed installation, not to every enable or hot reload. */
export async function ensureUiPluginFeedInstallation(name: string): Promise<string> {
	const store = configStore();
	const existing = savedFeedInstallation((await store.readStrict())?.feedInstallations, name);
	if (existing) return existing;
	let id: string = randomUUID();
	await store.update((draft) => {
		id = savedFeedInstallation(draft?.feedInstallations, name) ?? id;
		return {
			...normalize(draft ?? {}),
			version: CONFIG_VERSION,
			feedInstallations: { ...feedInstallationMap(draft?.feedInstallations), [name]: id },
		};
	});
	return id;
}

export type UiPluginsConfigCommand =
	| { kind: "trust-workbench"; names: string[] }
	| { kind: "set-builtin-enabled"; name: string; enabled: boolean }
	| { kind: "set-plugin-enabled"; name: string; enabled: boolean }
	| { kind: "assign-slot"; slot: string; pluginName: string | null }
	| { kind: "forget-plugin"; name: string };

/**
 * 持久化配置意图：旧字段读取与新值计算都在 JsonStore 的 update 队列内。
 * 失败不吞（log 后重抛）：IPC handler 已 await 落盘才返回/推 config 事件，
 * reject 后 renderer 收到失败、不再误推成功事件。
 */
export async function updateUiPluginsConfig(command: UiPluginsConfigCommand): Promise<void> {
	try {
		await configStore().update((draft) => {
			const config = normalize(draft ?? {});
			let feedInstallations = draft?.feedInstallations;
			switch (command.kind) {
				case "trust-workbench":
					for (const name of command.names)
						config.plugins[name] = {
							enabled: config.plugins[name]?.enabled ?? false,
							trusted: true,
							workbenchTrusted: true,
						};
					break;
				case "set-builtin-enabled":
					// 内置开关只保存意愿，不能给将来同名的本地源码留下授权。
					config.plugins[command.name] = { enabled: command.enabled, trusted: false };
					break;
				case "set-plugin-enabled":
					config.plugins[command.name] = {
						enabled: command.enabled,
						trusted: command.enabled || (config.plugins[command.name]?.trusted ?? false),
						...(config.plugins[command.name]?.workbenchTrusted ? { workbenchTrusted: true } : {}),
					};
					break;
				case "assign-slot":
					if (command.pluginName === null) delete config.assignments[command.slot];
					else config.assignments[command.slot] = command.pluginName;
					break;
				case "forget-plugin": {
					delete config.plugins[command.name];
					const map = feedInstallationMap(feedInstallations);
					if (map && Object.hasOwn(map, command.name)) {
						delete map[command.name];
						feedInstallations = Object.keys(map).length ? map : undefined;
					}
					for (const [slot, name] of Object.entries(config.assignments)) {
						if (name === command.name) delete config.assignments[slot];
					}
					break;
				}
			}
			return { ...config, version: CONFIG_VERSION, feedInstallations };
		});
	} catch (err) {
		log.error("ui-plugins config save failed", err);
		throw err;
	}
}
