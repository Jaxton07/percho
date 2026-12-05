/**
 * 内置 web_search 工具 barrel：实现拆在两模块。
 * - client.ts  DeepSeek Search API 客户端（凭据解析 / 并发请求 / 合并去重 / 错误说明）
 * - tool.ts    工具定义（参数 schema + 文本渲染 + 结构化详情）
 */

export {
	MAX_QUERIES,
	MAX_RESULTS,
	resolveSearchCredentials,
	type SearchCredentials,
	type SearchRuntime,
	type SearchSource,
	searchEndpoint,
	searchWeb,
	type WebSearchRun,
} from "./client";
export {
	readWebSearchOverride,
	readWebSearchSettings,
	type WebSearchOverride,
	writeWebSearchOverride,
} from "./config";
export { formatSearchOutput, makeWebSearchTool, normalizeQueries, type WebSearchDetails } from "./tool";
