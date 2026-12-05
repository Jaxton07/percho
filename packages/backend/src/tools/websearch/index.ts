/**
 * 内置 web_search 工具 barrel：实现拆在两模块。
 * - client.ts  DeepSeek Search API 客户端（凭据解析 / 并发请求 / 合并去重 / 错误说明）
 * - tool.ts    工具定义（参数 schema + 文本渲染 + 结构化详情）
 */
export {
	deepSeekSearchCredentials,
	MAX_QUERIES,
	MAX_RESULTS,
	type SearchCredentials,
	type SearchRuntime,
	type SearchSource,
	searchEndpoint,
	searchWeb,
	type WebSearchRun,
} from "./client";
export { formatSearchOutput, makeWebSearchTool, normalizeQueries, type WebSearchDetails } from "./tool";
