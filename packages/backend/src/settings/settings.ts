import { join } from "node:path";
import { builtinProviders, getBuiltinModels, getBuiltinProviders } from "@earendil-works/pi-ai/providers/all";
import { getAgentDir, type ModelRuntime } from "@earendil-works/pi-coding-agent";
import type {
	CustomProviderInput,
	CustomProviderModelInput,
	CustomProviderUpdateInput,
	ListProvidersOptions,
	ModelThinkingLevelMap,
	ProviderInfo,
	ProviderTestResult,
	UpstreamModelInfo,
	UpstreamModelsInput,
	UpstreamModelsResult,
	WebSearchSettings,
	WebSearchSettingsInput,
} from "@percho/shared";
import { duplicateModelIds } from "@percho/shared";
import { type ParseError, parse as parseJsonc } from "jsonc-parser";
import { JsonStore } from "../json-store";
import { readWebSearchSettings, writeWebSearchOverride } from "../tools/websearch";
import { modelDiagnosticMessage } from "./model-diagnostics";
import {
	BASE_URL_PROBE_TIMEOUT_MS,
	buildMetaIndex,
	type CatalogModel,
	enrichUpstreamModels,
	fetchUpstreamModels,
	needsApiVersionProbe,
	resolveUpstreamBaseUrl,
} from "./upstream-models";

/** 内置 provider id 集合：models.json 里配置的 ID 命中它 = 「覆写内置」（有官方模型列表可共享），否则是全新自定义 provider */
const BUILTIN_PROVIDER_IDS = new Set(builtinProviders().map((p) => p.id));

// 只用随 SDK 发布的目录；运行时目录还包含用户手填和服务商覆写的能力，不能跨服务复用。
const BUILTIN_MODEL_CATALOG: CatalogModel[] = getBuiltinProviders().flatMap((provider) =>
	getBuiltinModels(provider).map((model) => ({
		id: model.id,
		name: model.name,
		reasoning: model.reasoning,
		// 思考档位只能从目录带出：自定义 provider 的 /models 没有这些信息
		...(model.thinkingLevelMap ? { thinkingLevelMap: model.thinkingLevelMap } : {}),
		contextWindow: model.contextWindow,
		maxTokens: model.maxTokens,
		imageInput: model.input.includes("image"),
		// 同一 ID 可能挂在多个 provider 下，档位映射按厂商不同；建索引时用来选正主
		provider,
		api: model.api,
	})),
);

/** 目录索引缓存：不同 api 家族要选不同的厂商官方条目（openai / anthropic / google） */
const BUILTIN_META_CACHE = new Map<string, Map<string, UpstreamModelInfo>>();

function builtinMetaFor(api: string): Map<string, UpstreamModelInfo> {
	let index = BUILTIN_META_CACHE.get(api);
	if (!index) {
		index = buildMetaIndex(BUILTIN_MODEL_CATALOG, { provider: vendorProviderFor(api), api });
		BUILTIN_META_CACHE.set(api, index);
	}
	return index;
}

/** OpenAI / Anthropic / Google 兼容协议对应的厂商官方 provider id */
function vendorProviderFor(api: string): string | undefined {
	if (api.startsWith("openai")) return "openai";
	if (api.startsWith("anthropic")) return "anthropic";
	if (api.startsWith("google")) return "google";
	return undefined;
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * 校验并归一 IPC 传来的档位映射：只留 SDK 认得的档位与合法的 string/null 值。
 * 空映射（或全被丢弃）返 undefined——不写进 models.json，跟 SDK 默认一致。
 */
function normalizeThinkingLevelMap(
	map: CustomProviderModelInput["thinkingLevelMap"],
): ModelThinkingLevelMap | undefined {
	if (!map) return undefined;
	const out: ModelThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		const value = map[level];
		if (value === null) out[level] = null;
		else if (typeof value === "string" && value.trim()) out[level] = value.trim();
	}
	return Object.keys(out).length > 0 ? out : undefined;
}

/**
 * 1.0.4 内置 provider 改名的**读侧归一**：runtime id → 旧的 models.json 键。
 * `azure-openai-responses` 在 1.0.4 改名为 `azure`（能力不变，官方 changelog）；
 * 用户 models.json 里那位旧键的覆写条目若不一，就会从「覆写内置」变成孤儿自定义 provider
 * （UI 提示错、基址不再被认作内置覆写）。**只在读侧归一**（判定 + 表单回填），
 * 不主动改盘：用户下次编辑基址/表单时自然落到新 id，旧键随写路径清掉（见 removeCustomProvider
 * / setProviderBaseUrl）。
 */
const LEGACY_PROVIDER_IDS: Record<string, string> = { azure: "azure-openai-responses" };

/** 旧内置 id 不再允许作为**输入**（会造出孤儿重复 provider）：直接提示新 id */
function assertNotLegacyProviderId(id: string): void {
	const renamed = Object.entries(LEGACY_PROVIDER_IDS).find(([, legacy]) => legacy === id);
	if (renamed) throw new Error(`${id} 已改名为 ${renamed[0]}（pi 1.0），请用新 ID`);
}

/** percho 表单管理的字段（用户输入决定，可被清空删除）；其余顶层字段（pi 手写的 apiKey/headers/compat 等）更新时保留，防编辑丢配置 */
const MANAGED_PROVIDER_FIELDS = ["name", "baseUrl", "api", "models"] as const;
/** 仅继承模型元数据。表单保存后仍以服务商的地址和协议发请求，避免新密钥被发送到模型手写的旧端点。 */
const PRESERVED_MODEL_METADATA = [
	"name",
	"compat",
	"cost",
	"inputLimits",
	"promptCache",
	"samplingParams",
	"samplingParamsByThinkingLevel",
] as const;

type JsonObject = Record<string, unknown>;
type CustomProviderEntry = JsonObject & { models?: { id: string }[] };

/** 联网刷新模型目录的整体超时（SDK fetchWithRetry 默认无超时，网络不可达时会一直挂） */
const NETWORK_REFRESH_TIMEOUT_MS = 15_000;

/** models.json/auth.json 支持 JSONC 注释、尾逗号与 BOM；语法错误或顶层不是对象都抛出，让 JsonStore 拒绝覆盖。写入时统一输出纯 JSON */
function parseJsoncObject(raw: string): JsonObject {
	const errors: ParseError[] = [];
	const value: unknown = parseJsonc(raw.replace(/^\uFEFF/, ""), errors, { allowTrailingComma: true });
	if (errors.length > 0 || !isRecord(value)) throw new SyntaxError("Invalid JSONC object");
	return value;
}

/** auth/models 的 JsonStore：JSONC 读侧 + 损坏时 read 回退 {}（写入拒损坏由 update 保证） */
function jsonStoreFor(path: string, mode?: number): JsonStore<JsonObject> {
	return new JsonStore<JsonObject>({
		path,
		defaultValue: () => ({}),
		mode,
		parse: parseJsoncObject,
	});
}

/** 纯读（损坏/缺失回退 {}）；写路径一律走 jsonStoreFor(...).update —— 损坏拒写防全量配置丢失 */
async function readJsonFile(path: string): Promise<JsonObject> {
	return jsonStoreFor(path).read();
}

/** 内置 provider 的协议类型（同一 provider 的模型共用；取不到就不探测版本段） */
function builtinApiOf(id: string): string | undefined {
	if (!BUILTIN_PROVIDER_IDS.has(id)) return undefined;
	const models = getBuiltinModels(id as Parameters<typeof getBuiltinModels>[0]);
	return models[0]?.api;
}

/** 只需要把 provider 的模型默认策略置为全隐藏；由 ModelPrefsService 实现，测试可传入轻量替身。 */
export type ProviderModelPrefs = Pick<import("./model-prefs").ModelPrefsService, "setProviderModelsHidden">;

function authConfigured(runtime: ModelRuntime, providerId: string): boolean {
	try {
		return runtime.getProviderAuthStatus(providerId)?.configured === true;
	} catch {
		return false;
	}
}

/**
 * Provider / 模型可视化配置服务。
 * auth.json 与 models.json 由 pi 读取（本服务负责写入），
 * 写完统一经 ModelRuntime.refresh() 让运行中的会话生效。
 */
export class SettingsService {
	constructor(
		private readonly getRuntime: () => Promise<ModelRuntime>,
		private readonly modelPrefs?: ProviderModelPrefs,
	) {}

	private get authPath(): string {
		return join(getAgentDir(), "auth.json");
	}

	private get modelsJsonPath(): string {
		return join(getAgentDir(), "models.json");
	}

	private async readCustomProviders(): Promise<JsonObject> {
		const data = await readJsonFile(this.modelsJsonPath);
		return (data.providers as JsonObject | undefined) ?? {};
	}

	/** models.json 里是否存在该 provider（旧 id 归一的兜底也算存在） */
	private async hasCustomProvider(id: string): Promise<boolean> {
		const customs = await this.readCustomProviders();
		const legacyId = LEGACY_PROVIDER_IDS[id];
		return id in customs || (!!legacyId && legacyId in customs);
	}

	private async refreshLocalModels(): Promise<void> {
		const runtime = await this.getRuntime();
		// Mutations are already durable; network catalog freshness must never block their IPC response.
		await runtime.refresh({ allowNetwork: false });
	}

	/** 从 models.json 原文提取 per-model 元数据（保留「未设置」状态，编辑表单预填用） */
	private customModelMeta(customEntry: unknown): Map<string, JsonObject> {
		const map = new Map<string, JsonObject>();
		const rawModels = isRecord(customEntry) ? customEntry.models : undefined;
		if (!Array.isArray(rawModels)) return map;
		for (const raw of rawModels) {
			if (isRecord(raw) && typeof raw.id === "string") {
				map.set(raw.id, raw);
			}
		}
		return map;
	}

	private preserveModelMetadata(entry: CustomProviderEntry, existing: unknown): CustomProviderEntry {
		if (!entry.models) return entry;
		const previousModels = this.customModelMeta(existing);
		return {
			...entry,
			models: entry.models.map((model) => {
				const previous = previousModels.get(model.id);
				if (!previous) return model;
				const metadata: JsonObject = {};
				for (const field of PRESERVED_MODEL_METADATA) {
					if (Object.hasOwn(previous, field)) metadata[field] = previous[field];
				}
				return { ...metadata, ...model };
			}),
		};
	}

	async listProviders(options?: ListProvidersOptions): Promise<ProviderInfo[]> {
		const runtime = await this.getRuntime();
		if (options?.forceNetwork) {
			// 用户显式刷新 / 进入设置「模型」分类自动刷新才联网；SDK 的目录请求无内置超时，
			// 这里兜底，超时抛错（UI 层回退到已加载的本地数据）
			const result = await runtime.refresh({
				allowNetwork: true,
				force: true,
				signal: AbortSignal.timeout(NETWORK_REFRESH_TIMEOUT_MS),
			});
			if (result.aborted) throw new Error("刷新模型目录超时，请检查网络后重试");
			if (result.errors.size > 0) throw new Error("刷新模型目录失败，请检查网络或服务商状态后重试");
		} else {
			// 默认纯本地：内置目录 + models-store.json 缓存（refresh 的 allowNetwork 缺省为 true，必须显式关）
			await runtime.refresh({ allowNetwork: false });
		}
		const customs = await this.readCustomProviders();
		const customIds = new Set(Object.keys(customs));
		return runtime
			.getProviders()
			.map((provider) => {
				const status = runtime.getProviderAuthStatus(provider.id);
				// models.json 条目：优先当前 id，缺失时回看旧 id（1.0.4 改名的内置，见 LEGACY_PROVIDER_IDS）
				const legacyId = LEGACY_PROVIDER_IDS[provider.id];
				const entryKey = customIds.has(provider.id)
					? provider.id
					: legacyId && customIds.has(legacyId)
						? legacyId
						: undefined;
				const customEntry = entryKey ? (customs[entryKey] as JsonObject | undefined) : undefined;
				const modelMeta = this.customModelMeta(customEntry);
				return {
					id: provider.id,
					name: provider.name || provider.id,
					custom: entryKey !== undefined,
					// 内置 ID 的端点或模型定义覆写（仅填 key 不算覆写）。
					overridesBuiltin:
						(entryKey !== undefined &&
							(typeof customEntry?.baseUrl === "string" || modelMeta.size > 0) &&
							BUILTIN_PROVIDER_IDS.has(provider.id)) ||
						undefined,
					configured: status.configured,
					authSource: status.source,
					authLabel: status.label,
					// 订阅登录（OAuth）能力标记：UI 据此显示「订阅登录」入口（如 ChatGPT Plus/Pro、Claude Pro/Max）
					oauth: provider.auth.oauth
						? {
								loginLabel: provider.auth.oauth.loginLabel,
								isSubscription: provider.auth.oauth.isSubscription,
							}
						: undefined,
					// 交互式 api_key 登录（如 Google Vertex：API key/ADC/服务账号三选一）能力标记：UI 据此显示「登录」入口
					// （与自定义 provider 无关：自定义 provider 的 compose auth 会无条件造出 login，入口由表单承担）
					...(provider.auth.apiKey?.login ? { apiKeyLogin: true } : {}),
					// 自定义 provider 回填 baseUrl/api，编辑表单预填用（key 永不回读）
					...(customEntry
						? {
								baseUrl: typeof customEntry.baseUrl === "string" ? customEntry.baseUrl : undefined,
								api: typeof customEntry.api === "string" ? customEntry.api : undefined,
								// 已在 models.json 落盘的自定义模型定义：编辑表单预填用（区别于 runtime 全量 models）
								customModels: [...modelMeta.values()].map((raw) => ({
									id: String(raw.id),
									...(typeof raw.name === "string" ? { name: raw.name } : {}),
									...(raw.reasoning === true ? { reasoning: true } : {}),
									...(isRecord(raw.thinkingLevelMap)
										? {
												thinkingLevelMap: normalizeThinkingLevelMap(
													raw.thinkingLevelMap as ModelThinkingLevelMap,
												),
											}
										: {}),
									...(typeof raw.contextWindow === "number" ? { contextWindow: raw.contextWindow } : {}),
									...(typeof raw.maxTokens === "number" ? { maxTokens: raw.maxTokens } : {}),
									...(Array.isArray(raw.input) && raw.input.includes("image") ? { imageInput: true } : {}),
								})),
							}
						: {}),
					models: runtime.getModels(provider.id).map((model) => {
						const raw = modelMeta.get(model.id);
						return {
							id: model.id,
							name: model.name,
							...(raw
								? {
										reasoning: raw.reasoning === true || undefined,
										contextWindow: typeof raw.contextWindow === "number" ? raw.contextWindow : undefined,
										maxTokens: typeof raw.maxTokens === "number" ? raw.maxTokens : undefined,
										imageInput: (Array.isArray(raw.input) && raw.input.includes("image")) || undefined,
									}
								: {}),
						};
					}),
				};
			})
			.sort((a, b) => Number(b.configured) - Number(a.configured) || a.id.localeCompare(b.id));
	}

	/** Cached diagnostics: do not refresh a remote catalog to read a warning. */
	async getModelDiagnostics(): Promise<string | null> {
		return modelDiagnosticMessage((await this.getRuntime()).getError());
	}

	/** 保存 API key 到 auth.json（chmod 0600），立即生效 */
	async saveApiKey(providerId: string, key: string): Promise<void> {
		const trimmed = key.trim();
		if (!trimmed) throw new Error("API key 不能为空");
		const wasConfigured = authConfigured(await this.getRuntime(), providerId);
		await jsonStoreFor(this.authPath, 0o600).update((auth) => {
			auth[providerId] = { type: "api_key", key: trimmed };
		});
		await this.refreshLocalModels();
		if (!wasConfigured && authConfigured(await this.getRuntime(), providerId)) {
			await this.modelPrefs?.setProviderModelsHidden(providerId, true);
		}
	}

	/** 移除凭证：走 SDK logout（同步清理运行时内存态与 auth.json；直接删文件会让内存视图残留） */
	async removeCredential(providerId: string): Promise<void> {
		const runtime = await this.getRuntime();
		await runtime.logout(providerId);
		await this.refreshLocalModels();
	}

	/**
	 * 从上游 provider 的 \`/models\` 拉模型清单，并用 SDK 内置目录给每个 ID 补能力元数据。
	 * 网络请求和 key 都留在后端（key 不回给 renderer）；目录里查不到的模型只回 ID，
	 * 表单留空即跟随 SDK 默认（128k / 16k / 仅文本）。
	 */
	async listUpstreamModels(input: UpstreamModelsInput): Promise<UpstreamModelsResult> {
		const customs = await this.readCustomProviders();
		const entry = input.providerId ? (customs[input.providerId] as JsonObject | undefined) : undefined;
		const stored = (field: "baseUrl" | "api"): string =>
			entry && typeof entry[field] === "string" ? (entry[field] as string) : "";
		const baseUrl = (input.baseUrl.trim() || stored("baseUrl")).trim();
		if (!/^https?:\/\//i.test(baseUrl)) throw new Error("baseUrl 必须以 http(s):// 开头");
		const api = input.api.trim() || stored("api") || "openai-completions";
		const runtime = await this.getRuntime();
		// 复用 SDK 凭证解析：auth.json / models.json 中的环境变量与命令不能作为字面密钥发送。
		const apiKey =
			(input.apiKey ?? "").trim() ||
			(input.providerId ? (await runtime.getAuth(input.providerId))?.auth.apiKey : undefined);
		if (!apiKey) throw new Error("请先填 API Key，或先保存一次把 key 存进 auth.json 再获取");
		const upstream = await fetchUpstreamModels({ baseUrl, api, apiKey });
		return {
			models: enrichUpstreamModels(upstream.models, builtinMetaFor(api)),
			baseUrl: upstream.baseUrl,
		};
	}

	/**
	 * 空模型列表的合法性：覆写内置 provider（ID 为内置）时可留空以共享其官方模型列表
	 * （SDK applyModelsJson 语义：无 models 时内置模型全保留、只覆写 baseUrl）；
	 * 全新 provider 空模型无意义（SDK 会加载出零模型 provider），直接拒绝。
	 * 注意必须用 BUILTIN_PROVIDER_IDS 判断而非 runtime.getProvider(id)——后者对 models.json
	 * 里已注册的自定义 provider 也返回真值，「编辑已有自定义 provider 时清空模型」会漏拦。
	 */
	private assertModelsMeaningful(id: string, models: readonly { id: string }[]): void {
		if (models.length > 0) return;
		if (!BUILTIN_PROVIDER_IDS.has(id)) {
			throw new Error(
				`${id} 不是内置 provider，留空模型列表无法使用；覆写内置 provider（如 openai）请用其 ID 并留空模型，即沿用官方模型列表`,
			);
		}
	}

	/** 校验并构建 models.json 条目（add/update 共用）；id 由调用方单独校验。`baseUrl` 传实测可用的地址 */
	private buildCustomEntry(input: CustomProviderInput, baseUrl = input.baseUrl.trim()): CustomProviderEntry {
		if (!input.baseUrl.trim()) throw new Error("baseUrl 不能为空");
		if (!/^https?:\/\//i.test(input.baseUrl.trim())) {
			throw new Error("baseUrl 必须以 http(s):// 开头");
		}
		if (!input.api.trim()) throw new Error("api 协议不能为空");
		const models = input.models.filter((m) => m.id.trim());
		const duplicates = duplicateModelIds(models.map((model) => model.id));
		if (duplicates.length) throw new Error(`模型 ID 重复：${duplicates.join(", ")}`);
		return {
			...(input.name?.trim() ? { name: input.name.trim() } : {}),
			baseUrl,
			api: input.api.trim(),
			// 模型留空不写 models 键：SDK 按「共享内置模型列表、仅覆写 baseUrl」处理（官方语义）
			...(models.length > 0
				? {
						models: models.map((m) => {
							for (const [field, value] of [
								["contextWindow", m.contextWindow],
								["maxTokens", m.maxTokens],
							] as const) {
								if (value !== undefined && (!Number.isFinite(value) || value <= 0)) {
									throw new Error(`模型 ${m.id.trim()} 的 ${field} 必须是正数`);
								}
							}
							// 缺省字段不写进 models.json，跟随 SDK 默认（reasoning:false / 128000 / 16384 / 仅文本）
							const thinkingLevelMap = normalizeThinkingLevelMap(m.thinkingLevelMap);
							return {
								id: m.id.trim(),
								...(m.name?.trim() ? { name: m.name.trim() } : {}),
								...(m.reasoning ? { reasoning: true } : {}),
								...(thinkingLevelMap ? { thinkingLevelMap } : {}),
								...(m.contextWindow ? { contextWindow: Math.round(m.contextWindow) } : {}),
								...(m.maxTokens ? { maxTokens: Math.round(m.maxTokens) } : {}),
								...(m.imageInput ? { input: ["text", "image"] } : {}),
							};
						}),
					}
				: {}),
		};
	}

	/**
	 * 保存前把「裸站点根」实测补成可用基址（见 resolveUpstreamBaseUrl）。
	 * 只影响「OpenAI 兼容协议 + 没写路径」的地址；任何探测失败（离线/密钥错/取不到已存凭证）
	 * 都原样返回——补全是锦上添花，绝不能拦住保存。
	 */
	private async effectiveBaseUrlForSave(
		baseUrl: string,
		api: string,
		apiKey: string | undefined,
		providerId?: string,
	): Promise<string> {
		const trimmed = baseUrl.trim();
		if (!needsApiVersionProbe(trimmed, api)) return trimmed;
		try {
			const runtime = await this.getRuntime();
			// 与 listUpstreamModels 同一套凭证解析：编辑时 key 留空 = 用已存的那把
			const key =
				apiKey?.trim() || (providerId ? (await runtime.getAuth(providerId))?.auth.apiKey : undefined);
			if (!key) return trimmed;
			const resolved = await resolveUpstreamBaseUrl({
				baseUrl: trimmed,
				api,
				apiKey: key,
				timeoutMs: BASE_URL_PROBE_TIMEOUT_MS,
			});
			return resolved.baseUrl;
		} catch {
			return trimmed;
		}
	}

	/** 写 models.json 自定义 provider；可选把 key 存进 auth.json */
	async addCustomProvider(input: CustomProviderInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!/^[a-z0-9][a-z0-9-_]*$/i.test(id)) throw new Error("Provider ID 只能包含字母、数字、-、_");
		assertNotLegacyProviderId(id);

		this.assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
		);

		// 新建的自定义 provider 默认关闭全部模型（由用户按需开启）；覆写已有条目不算新添加
		const isNew = !(await this.hasCustomProvider(id));
		// 先校验并构建条目：模型元数据非法要立即报错，不能先发探测请求（也避免给无效配置白跑网络）
		const entry = this.buildCustomEntry(input);
		const baseUrl = await this.effectiveBaseUrlForSave(input.baseUrl, input.api, input.apiKey, id);
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			providers[id] = this.preserveModelMetadata({ ...entry, baseUrl }, providers[id]);
			draft.providers = providers;
		});

		const apiKey = input.apiKey?.trim();
		if (apiKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: apiKey };
			});
		}

		await this.refreshLocalModels();
		if (isNew) await this.modelPrefs?.setProviderModelsHidden(id, true);
	}

	/**
	 * 更新已存在的自定义 provider（name/baseUrl/api/models 全覆盖式更新）。
	 * ID 是主键（models.json/auth.json/会话模型引用都按它关联），不可修改。
	 * Key 语义：留空 = 保持不变；填写 = 替换（删除凭证走行上的「移除凭证」/「删除」）。
	 */
	async updateCustomProvider(input: CustomProviderUpdateInput): Promise<void> {
		const id = input.id.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		assertNotLegacyProviderId(id);

		this.assertModelsMeaningful(
			id,
			input.models.filter((m) => m.id.trim()),
		);
		const entry = this.buildCustomEntry(input);
		// 存在性要在探测前判定：未知 id 不该先去打一趟网络
		if (!(await this.hasCustomProvider(id))) throw new Error(`自定义 provider 不存在：${id}`);
		const baseUrl = await this.effectiveBaseUrlForSave(input.baseUrl, input.api, input.apiKey, id);
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			if (!(id in providers)) throw new Error(`自定义 provider 不存在：${id}`);
			// 保留 pi TUI 手写的、表单不管理的字段（apiKey/headers/compat/modelOverrides 等）；
			// 表单管理字段（name/baseUrl/api/models）以表单为准。
			const previous = providers[id];
			const preserved = { ...(previous as JsonObject) };
			for (const field of MANAGED_PROVIDER_FIELDS) delete preserved[field];
			providers[id] = this.preserveModelMetadata({ ...preserved, ...entry, baseUrl }, previous);
			draft.providers = providers;
		});

		const apiKey = input.apiKey?.trim();
		if (apiKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: apiKey };
			});
		}

		await this.refreshLocalModels();
	}

	/**
	 * 内置 provider 的可选 baseUrl 覆写（pi 官方「Overriding Built-in Providers」语义：
	 * 不写 models，共享官方模型列表，仅替换端点）。只管理 providers[id].baseUrl 一个字段，
	 * 条目已有其他字段（pi 手写的 apiKey/headers 等）原样保留；baseUrl 空串 = 删除整条
	 * 回官方（含 pi 手写字段——语义即「回到官方」）。
	 * key 逻辑：apiKey 非空写 auth.json（删除凭证走行上的「移除凭证」）。
	 */
	async setProviderBaseUrl(providerId: string, baseUrl: string, apiKey?: string): Promise<void> {
		const id = providerId.trim();
		if (!id) throw new Error("Provider ID 不能为空");
		if (!BUILTIN_PROVIDER_IDS.has(id)) {
			throw new Error(`${id} 不是内置 provider，请改用「自定义 Provider」配置`);
		}
		const trimmedBase = baseUrl.trim();
		if (trimmedBase && !/^https?:\/\//i.test(trimmedBase)) {
			throw new Error("baseUrl 必须以 http(s):// 开头");
		}
		const runtime = await this.getRuntime();
		const wasConfigured = authConfigured(runtime, id);
		// 内置端点被覆写成中转站站点根时同样需要补版本段（同 addCustomProvider）
		const api = trimmedBase ? builtinApiOf(id) : undefined;
		const effectiveBase = api
			? await this.effectiveBaseUrlForSave(trimmedBase, api, apiKey, id)
			: trimmedBase;
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const providers = (draft.providers as JsonObject | undefined) ?? {};
			const legacyId = LEGACY_PROVIDER_IDS[id];
			// 旧 id 条目当作本 provider 的现值读取，写入时归到新 id（编辑即迁移，不留孤儿）
			const entry = (providers[id] ?? (legacyId ? providers[legacyId] : undefined)) as JsonObject | undefined;
			if (effectiveBase) {
				providers[id] = { ...entry, baseUrl: effectiveBase };
			} else if (entry) {
				delete providers[id];
			}
			if (legacyId) delete providers[legacyId];
			draft.providers = providers;
		});

		const trimmedKey = apiKey?.trim();
		if (trimmedKey) {
			await jsonStoreFor(this.authPath, 0o600).update((auth) => {
				auth[id] = { type: "api_key", key: trimmedKey };
			});
		}

		await this.refreshLocalModels();
		if (!wasConfigured && authConfigured(runtime, id)) {
			await this.modelPrefs?.setProviderModelsHidden(id, true);
		}
	}

	async removeCustomProvider(providerId: string): Promise<void> {
		const legacyId = LEGACY_PROVIDER_IDS[providerId];
		await jsonStoreFor(this.modelsJsonPath).update((draft) => {
			const p = (draft.providers as JsonObject | undefined) ?? {};
			delete p[providerId];
			if (legacyId) delete p[legacyId]; // 旧 id 条目一并清掉，不留孤儿
			draft.providers = p;
		});
		const auth = await readJsonFile(this.authPath);
		if (providerId in auth) {
			await jsonStoreFor(this.authPath, 0o600).update((draft) => {
				delete draft[providerId];
			});
		}
		await this.refreshLocalModels();
	}

	/** 内置 web_search 的独立端点/凭据（key 不回读；空值表示跟随 deepseek provider） */
	getWebSearch(): WebSearchSettings {
		return readWebSearchSettings();
	}

	async setWebSearch(input: WebSearchSettingsInput): Promise<void> {
		await writeWebSearchOverride(input);
	}

	/** 真实发一个最小请求验证凭证可用 */
	async testProvider(providerId: string, modelId?: string): Promise<ProviderTestResult> {
		const runtime = await this.getRuntime();
		const status = runtime.getProviderAuthStatus(providerId);
		if (!status.configured) {
			return { ok: false, error: "未配置凭证" };
		}
		const model = modelId
			? runtime.getModel(providerId, modelId)
			: (runtime.getModels(providerId)[0] ?? undefined);
		if (!model) {
			return { ok: false, error: "该 provider 下没有可用模型" };
		}
		try {
			await runtime.completeSimple(model, {
				messages: [{ role: "user", content: "ping", timestamp: Date.now() }],
			});
			return { ok: true, modelId: model.id };
		} catch (error) {
			return { ok: false, modelId: model.id, error: error instanceof Error ? error.message : String(error) };
		}
	}
}
