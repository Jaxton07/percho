import {
	isModelVisible,
	isThinkingLevel,
	type ModelPrefs,
	normalizeModelVisibility,
	withModelHidden,
	withModelsHidden,
	withProviderModelsHidden,
} from "@percho/shared";
import { parseConfigObject } from "../config-object";
import { JsonStore } from "../json-store";

const fields = Object.keys({
	hiddenModels: true,
	hiddenProviders: true,
	visibleModels: true,
	modelDisplayOrder: true,
	pinnedModels: true,
	providerDisplayOrder: true,
	subagentModels: true,
	subagentThinking: true,
	subagentPreferBuiltin: true,
} satisfies Record<keyof ModelPrefs, true>);

function copyPrefs(prefs: ModelPrefs): ModelPrefs {
	const copy: ModelPrefs = {
		...normalizeModelVisibility(prefs),
		subagentModels: { ...prefs.subagentModels },
	};
	if (prefs.modelDisplayOrder) copy.modelDisplayOrder = normalizeDisplayOrder(prefs.modelDisplayOrder);
	// 可缺省字段：无非空内容时不写进 json（向后兼容旧文件；读侧仍视作缺省）
	if (prefs.pinnedModels?.length) copy.pinnedModels = [...prefs.pinnedModels];
	if (prefs.providerDisplayOrder?.length) copy.providerDisplayOrder = [...prefs.providerDisplayOrder];
	if (prefs.subagentThinking && Object.keys(prefs.subagentThinking).length > 0) {
		copy.subagentThinking = { ...prefs.subagentThinking };
	}
	if (prefs.subagentPreferBuiltin !== undefined) copy.subagentPreferBuiltin = prefs.subagentPreferBuiltin;
	return copy;
}

function normalizeOrderedIds(value: unknown): string[] {
	if (!Array.isArray(value)) return [];
	return [
		...new Set(value.filter((id): id is string => typeof id === "string").map((id) => id.trim())),
	].filter(Boolean);
}

function normalizeDisplayOrder(value: unknown): Record<string, string[]> | undefined {
	if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
	const entries = Object.entries(value).flatMap(([provider, ids]) => {
		const key = provider.trim();
		const order = normalizeOrderedIds(ids);
		return key && order.length ? [[key, order] as const] : [];
	});
	return entries.length ? Object.fromEntries(entries) : undefined;
}

function normalizeStringMap(value: unknown): Record<string, string> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	return Object.fromEntries(
		Object.entries(value).flatMap(([key, item]) => {
			const cleanKey = key.trim();
			const cleanValue = typeof item === "string" ? item.trim() : "";
			return cleanKey && cleanValue ? [[cleanKey, cleanValue]] : [];
		}),
	);
}

/** 思考深度覆盖：先按 string map 规整（trim/丢空），再白名单过滤非 7 档脏值。 */
function normalizeThinkingMap(value: unknown): Record<string, string> {
	return Object.fromEntries(
		Object.entries(normalizeStringMap(value)).filter(([, level]) => isThinkingLevel(level)),
	);
}

function normalizePrefs(data: Record<string, unknown>): ModelPrefs {
	const thinking = normalizeThinkingMap(data.subagentThinking);
	const prefs: ModelPrefs = {
		...normalizeModelVisibility(data),
		subagentModels: normalizeStringMap(data.subagentModels),
	};
	const order = normalizeDisplayOrder(data.modelDisplayOrder);
	if (order) prefs.modelDisplayOrder = order;
	const pinned = normalizeOrderedIds(data.pinnedModels);
	if (pinned.length) prefs.pinnedModels = pinned;
	const providerOrder = normalizeOrderedIds(data.providerDisplayOrder);
	if (providerOrder.length) prefs.providerDisplayOrder = providerOrder;
	if (Object.keys(thinking).length > 0) prefs.subagentThinking = thinking;
	// 非 boolean 脏值按缺省处理（读取方一律 `!== false` → true）。
	if (typeof data.subagentPreferBuiltin === "boolean")
		prefs.subagentPreferBuiltin = data.subagentPreferBuiltin;
	return prefs;
}

/** 用户级模型偏好：全源默认策略/单模型例外 + 子代理偏好；服务内全部读改写串行。 */
export class ModelPrefsService {
	private cache: ModelPrefs | null = null;
	private pending: Promise<void> = Promise.resolve();

	private enqueue<T>(operation: () => Promise<T>): Promise<T> {
		const result = this.pending.then(operation);
		this.pending = result.then(
			() => {},
			() => {},
		);
		return result;
	}

	private mutate(change: (prefs: ModelPrefs) => ModelPrefs): Promise<ModelPrefs> {
		return this.enqueue(async () => {
			const stored = await this.store.update((raw) => {
				const prefs = copyPrefs(change(normalizePrefs(raw)));
				for (const field of fields) delete raw[field];
				return { ...raw, ...prefs };
			});
			// 写成功才发布；失败时 cache 保留上一次状态，队列仍可继续。
			this.cache = normalizePrefs(stored);
			return copyPrefs(this.cache);
		});
	}

	private readonly store: JsonStore<Record<string, unknown>>;

	constructor(configPath: string) {
		this.store = new JsonStore({
			path: configPath,
			defaultValue: () => ({}),
			parse: (text) => parseConfigObject(text, fields),
		});
	}

	getPrefs(): Promise<ModelPrefs> {
		return this.enqueue(async () => {
			this.cache ??= normalizePrefs(await this.store.read());
			return copyPrefs(this.cache);
		});
	}

	async isModelHidden(provider: string, modelId: string): Promise<boolean> {
		return !isModelVisible(await this.getPrefs(), provider, modelId);
	}

	setModelHidden(provider: string, modelId: string, hidden: boolean): Promise<ModelPrefs> {
		return this.mutate((prefs) => withModelHidden(prefs, provider, modelId, hidden));
	}

	async setModelsHidden(provider: string, modelIds: string[], hidden: boolean): Promise<ModelPrefs> {
		const cleanProvider = provider.trim();
		if (!cleanProvider) throw new Error("provider is required");
		const ids = modelIds.map((id) => id.trim()).filter(Boolean);
		// 保留旧空批量零写盘语义，同时读取也排在先前修改之后。
		if (!ids.length) return this.getPrefs();
		return this.mutate((prefs) => withModelsHidden(prefs, cleanProvider, ids, hidden));
	}

	setProviderModelsHidden(provider: string, hidden: boolean): Promise<ModelPrefs> {
		return this.mutate((prefs) => withProviderModelsHidden(prefs, provider, hidden));
	}

	setModelDisplayOrder(provider: string, modelIds: string[]): Promise<ModelPrefs> {
		const key = provider.trim();
		if (!key) throw new Error("provider is required");
		const ids = normalizeOrderedIds(modelIds);
		return this.mutate((prefs) => {
			const order = { ...prefs.modelDisplayOrder, [key]: ids };
			if (!ids.length) delete order[key];
			if (Object.keys(order).length) prefs.modelDisplayOrder = order;
			else delete prefs.modelDisplayOrder;
			return prefs;
		});
	}

	setPinnedModels(modelKeys: string[]): Promise<ModelPrefs> {
		const keys = normalizeOrderedIds(modelKeys);
		return this.mutate((prefs) => {
			if (keys.length) prefs.pinnedModels = keys;
			else delete prefs.pinnedModels;
			return prefs;
		});
	}

	setProviderDisplayOrder(providerIds: string[]): Promise<ModelPrefs> {
		const ids = normalizeOrderedIds(providerIds);
		return this.mutate((prefs) => {
			if (ids.length) prefs.providerDisplayOrder = ids;
			else delete prefs.providerDisplayOrder;
			return prefs;
		});
	}

	async setSubagentModel(agent: string, modelRef: string | null): Promise<ModelPrefs> {
		const cleanAgent = agent.trim();
		if (!cleanAgent) throw new Error("agent is required");
		return this.mutate((prefs) => {
			const cleanModelRef = modelRef?.trim() ?? "";
			if (cleanModelRef) prefs.subagentModels[cleanAgent] = cleanModelRef;
			else delete prefs.subagentModels[cleanAgent];
			return prefs;
		});
	}

	async getSubagentModel(agent: string): Promise<string | undefined> {
		return (await this.getPrefs()).subagentModels[agent];
	}

	/** 设置页的思考深度覆盖；无键 = 跟随 agent 定义（undefined）。 */
	async getSubagentThinking(agent: string): Promise<string | undefined> {
		return (await this.getPrefs()).subagentThinking?.[agent];
	}

	async setSubagentThinking(agent: string, level: string | null): Promise<ModelPrefs> {
		const cleanAgent = agent.trim();
		if (!cleanAgent) throw new Error("agent is required");
		const cleanLevel = level?.trim() ?? "";
		if (cleanLevel && !isThinkingLevel(cleanLevel)) throw new Error(`invalid thinking level: ${cleanLevel}`);
		return this.mutate((prefs) => {
			const thinking = { ...(prefs.subagentThinking ?? {}) };
			if (cleanLevel) thinking[cleanAgent] = cleanLevel;
			else delete thinking[cleanAgent];
			if (Object.keys(thinking).length > 0) prefs.subagentThinking = thinking;
			else delete prefs.subagentThinking;
			return prefs;
		});
	}

	/** 内置 subagent 执行器优先；缺省/脏值一律 true（保持现状语义）。 */
	async getSubagentPreferBuiltin(): Promise<boolean> {
		return (await this.getPrefs()).subagentPreferBuiltin !== false;
	}

	async setSubagentPreferBuiltin(enabled: boolean): Promise<ModelPrefs> {
		return this.mutate((prefs) => {
			prefs.subagentPreferBuiltin = enabled;
			return prefs;
		});
	}
}
