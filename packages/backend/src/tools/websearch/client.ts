import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { readWebSearchOverride, type WebSearchOverride } from "./config";

/**
 * DeepSeek Search API 客户端：每次调用按 query 各发一个请求，合并去重后交给工具层格式化。
 * 端点、鉴权与计费均由 provider baseUrl + 用户自己的 DeepSeek API key 决定。
 */

/** 相对 provider baseUrl 的搜索端点 */
const SEARCH_PATH = "/v1/tools/search";
const DEFAULT_BASE_URL = "https://api.deepseek.com";
/** 整批（不是每请求）的等待上限 */
export const TIMEOUT_MS = 20_000;
/** 服务端 count 上限 50；用 10 足够，且单价与条数无关 */
const PER_QUERY_COUNT = 10;

/** 单次调用最多查询数 */
export const MAX_QUERIES = 10;
/** 合并后交给模型的来源条数上限 */
export const MAX_RESULTS = 10;

export interface SearchSource {
	url: string;
	title?: string;
	snippet?: string;
	summary?: string;
	date?: string;
}

export interface SearchCredentials {
	apiKey: string;
	baseUrl: string;
}

/** 搜索用的 provider 能力（ModelRuntime 的子集，测试可传替身） */
export type SearchRuntime = Pick<ModelRuntime, "getAuth" | "getProvider">;

/**
 * 搜索端点：provider baseUrl 常写成 OpenAI 兼容形式并自带 `/v1`，
 * 先去尾部斜杠与重复的版本段再拼官方路径，避免 `/v1/v1/tools/search`。
 */
export function searchEndpoint(baseUrl: string): string {
	return `${baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "")}${SEARCH_PATH}`;
}

/**
 * 解析搜索凭据：独立覆盖优先（自建网关聊天 + 官方搜索的常见组合），否则跟随 deepseek provider。
 * 只认 API key —— Search API 不接受订阅登录。
 */
export async function resolveSearchCredentials(
	runtime: SearchRuntime,
	override: WebSearchOverride = readWebSearchOverride(),
): Promise<SearchCredentials | undefined> {
	const overrideKey = override.apiKey?.trim();
	const apiKey = overrideKey || (await runtime.getAuth("deepseek"))?.auth.apiKey?.trim();
	if (!apiKey) return undefined;
	const providerBaseUrl = runtime.getProvider("deepseek")?.baseUrl?.replace(/\/+$/, "");
	// 只填了独立 key 时按官方端点理解（独立搜索链路），否则仍跟随 provider 配置
	const baseUrl =
		override.baseUrl?.trim() || (overrideKey ? DEFAULT_BASE_URL : providerBaseUrl) || DEFAULT_BASE_URL;
	return { apiKey, baseUrl };
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function text(value: unknown): string | undefined {
	return typeof value === "string" && value.length > 0 ? value : undefined;
}

/** 可选文本字段：缺席/null 视为没有，非字符串返回 null（类型不对） */
function optionalText(value: unknown): string | undefined | null {
	if (value === undefined || value === null) return undefined;
	return typeof value === "string" ? value : null;
}

/** 单条结果的字段校验：缺 url 或任一字段类型不对，整条丢弃，不补造也不改写 */
function parseSource(item: unknown): SearchSource | undefined {
	if (!isRecord(item)) return undefined;
	const url = text(item.url);
	if (!url) return undefined;
	const title = optionalText(item.title);
	const snippet = optionalText(item.snippet);
	const summary = optionalText(item.summary);
	const date = optionalText(item.date);
	if (title === null || snippet === null || summary === null || date === null) return undefined;
	return {
		url,
		...(title ? { title } : {}),
		...(snippet ? { snippet } : {}),
		...(summary ? { summary } : {}),
		...(date ? { date } : {}),
	};
}

/** 响应结构不合法时整批报错；合法但空数组是正常空结果 */
function parseResults(payload: unknown): SearchSource[] {
	if (!isRecord(payload) || !Array.isArray(payload.results)) {
		throw new Error("web_search: DeepSeek returned an unreadable search response");
	}
	const sources: SearchSource[] = [];
	for (const item of payload.results) {
		const source = parseSource(item);
		if (source) sources.push(source);
	}
	return sources;
}

/** HTTP 失败 → 模型能据以决定重试还是改配置的说明 */
function httpFailure(status: number, statusText: string, endpoint: string): Error {
	const reason =
		status === 401
			? "the DeepSeek API key was rejected"
			: status === 402
				? "the DeepSeek account balance is insufficient"
				: status === 403
					? "the request was blocked by policy"
					: status === 404
						? `this base URL does not expose DeepSeek's search API; expected POST ${endpoint}`
						: status === 429
							? "the search rate limit was hit, retry later"
							: status === 408 || status === 504
								? "DeepSeek's search service timed out, retry later"
								: status >= 500
									? "DeepSeek's search service is unavailable, retry later"
									: `unexpected response (${statusText || "no status text"})`;
	return new Error(`HTTP ${status} — ${reason}`);
}

async function searchOne(
	credentials: SearchCredentials,
	query: string,
	signal: AbortSignal,
): Promise<SearchSource[]> {
	let response: Response;
	const endpoint = searchEndpoint(credentials.baseUrl);
	try {
		response = await fetch(endpoint, {
			method: "POST",
			headers: {
				Authorization: `Bearer ${credentials.apiKey}`,
				"Content-Type": "application/json",
				Accept: "application/json",
			},
			body: JSON.stringify({ query, count: PER_QUERY_COUNT }),
			signal,
		});
	} catch (error) {
		// 取消/超时按原样交给编排层判定；其余是到不了服务端的网络错误
		if (signal.aborted) throw error;
		if (error instanceof TypeError) {
			throw new Error(`network error — could not reach ${credentials.baseUrl}`);
		}
		throw error;
	}
	if (!response.ok) throw httpFailure(response.status, response.statusText, endpoint);
	let payload: unknown;
	try {
		payload = await response.json();
	} catch {
		throw new Error("web_search: DeepSeek returned a response body that is not JSON");
	}
	return parseResults(payload);
}

export interface WebSearchRun {
	queries: string[];
	sources: SearchSource[];
	truncated: boolean;
}

export interface SearchWebOptions {
	signal?: AbortSignal;
	/** 整批等待上限的覆盖值（测试用；生产走默认值） */
	timeoutMs?: number;
}

/** 多查询并发；任一失败即整批失败（取消兄弟请求），合并按轮转顺序、按 URL 原样去重 */
export async function searchWeb(
	credentials: SearchCredentials,
	queries: string[],
	{ signal, timeoutMs = TIMEOUT_MS }: SearchWebOptions = {},
): Promise<WebSearchRun> {
	const timeout = AbortSignal.timeout(timeoutMs);
	const cancelled = new AbortController();
	const live = AbortSignal.any([...(signal ? [signal] : []), timeout, cancelled.signal]);
	let firstFailure: { query: string; error: unknown } | undefined;
	const settled = await Promise.allSettled(
		queries.map(async (query) => {
			try {
				return await searchOne(credentials, query, live);
			} catch (error) {
				if (firstFailure === undefined) {
					firstFailure = { query, error };
					cancelled.abort();
				}
				throw error;
			}
		}),
	);
	if (firstFailure !== undefined) {
		if (signal?.aborted) throw new Error("web_search aborted by user");
		if (timeout.aborted) throw new Error(`web_search timed out after ${timeoutMs / 1000}s`);
		const message =
			firstFailure.error instanceof Error ? firstFailure.error.message : String(firstFailure.error);
		throw new Error(`web_search: query ${JSON.stringify(firstFailure.query)} failed: ${message}`);
	}

	const lists = settled.map((result) => (result.status === "fulfilled" ? result.value : []));
	const sources: SearchSource[] = [];
	const seen = new Set<string>();
	let truncated = false;
	const depth = Math.max(0, ...lists.map((list) => list.length));
	merge: for (let rank = 0; rank < depth; rank++) {
		for (const list of lists) {
			const source = list[rank];
			if (!source || seen.has(source.url)) continue;
			if (sources.length >= MAX_RESULTS) {
				truncated = true;
				break merge;
			}
			seen.add(source.url);
			sources.push(source);
		}
	}
	return { queries, sources, truncated };
}
