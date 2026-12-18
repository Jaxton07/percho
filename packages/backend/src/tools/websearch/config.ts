import { join } from "node:path";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import { JsonStore } from "../../json-store";

/**
 * 内置 web_search 的独立端点/凭据覆盖（<agentDir>/web-search.json）。
 * 用于聊天走自建网关、搜索需要另一把 key/端点的情况；缺省字段表示跟随 deepseek provider。
 * key 只写不读回（设置页只报 hasKey）。
 */
export interface WebSearchOverride {
	baseUrl?: string;
	apiKey?: string;
}

function configStore(agentDir: string) {
	return new JsonStore<WebSearchOverride>({
		path: join(agentDir, "web-search.json"),
		defaultValue: () => ({}),
		parse: (raw) => {
			const value = JSON.parse(raw);
			if (!value || typeof value !== "object" || Array.isArray(value)) {
				throw new Error("搜索配置必须是对象");
			}
			const { baseUrl, apiKey } = value as Record<string, unknown>;
			if (baseUrl !== undefined && typeof baseUrl !== "string") throw new Error("baseUrl 必须是字符串");
			if (apiKey !== undefined && typeof apiKey !== "string") throw new Error("apiKey 必须是字符串");
			return {
				...(baseUrl ? { baseUrl } : {}),
				...(apiKey ? { apiKey } : {}),
			};
		},
	});
}

export function readWebSearchOverride(agentDir = getAgentDir()): WebSearchOverride {
	return configStore(agentDir).readSync();
}

/** 设置页读到的配置（key 不回读，只报是否已保存与末 4 位） */
export function readWebSearchSettings(agentDir = getAgentDir()): {
	baseUrl: string;
	hasKey: boolean;
	keyHint?: string;
} {
	const override = readWebSearchOverride(agentDir);
	const key = override.apiKey ?? "";
	return {
		baseUrl: override.baseUrl ?? "",
		hasKey: key.length > 0,
		...(key.length >= 4 ? { keyHint: key.slice(-4) } : {}),
	};
}

/** 保存覆盖配置：baseUrl 空串 = 清除；apiKey 未给出 = 保持不变，给出空串 = 删除已保存的 key */
export async function writeWebSearchOverride(
	input: { baseUrl: string; apiKey?: string },
	agentDir = getAgentDir(),
): Promise<void> {
	const baseUrl = input.baseUrl.trim();
	if (baseUrl && !/^https?:\/\//i.test(baseUrl)) throw new Error("搜索端点必须以 http(s):// 开头");
	await configStore(agentDir).update((draft) => {
		if (baseUrl) draft.baseUrl = baseUrl;
		else delete draft.baseUrl;
		if (input.apiKey !== undefined) {
			const apiKey = input.apiKey.trim();
			if (apiKey) draft.apiKey = apiKey;
			else delete draft.apiKey;
		}
	});
}
