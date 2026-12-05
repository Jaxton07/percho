import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
	readWebSearchOverride,
	readWebSearchSettings,
	resolveSearchCredentials,
	writeWebSearchOverride,
} from "../src/tools/websearch";

/**
 * 独立搜索配置（<agentDir>/web-search.json）：读写、校验与解析优先级。
 * 全部在隔离目录里跑，绝不读宿主真实配置。
 */

const dirs: string[] = [];

afterEach(() => {
	for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function agentDir(): string {
	const base = resolve("../../.local/tmp/websearch-config");
	mkdirSync(base, { recursive: true });
	const dir = mkdtempSync(join(base, "agent-"));
	dirs.push(dir);
	return dir;
}

function runtimeWith(auth: { apiKey?: string; baseUrl?: string } | undefined): SearchRuntime {
	return {
		getAuth: async () => (auth?.apiKey ? { auth: { apiKey: auth.apiKey } } : undefined),
		getProvider: (id: string) => (id === "deepseek" && auth?.baseUrl ? { baseUrl: auth.baseUrl } : undefined),
	} as unknown as SearchRuntime;
}

describe("搜索配置读写", () => {
	it("默认空配置：跟随 provider，且没有独立 key", () => {
		const dir = agentDir();
		expect(readWebSearchOverride(dir)).toEqual({});
		expect(readWebSearchSettings(dir)).toEqual({ baseUrl: "", hasKey: false });
	});

	it("保存端点与 key 后能读回；key 只报 hasKey，不回读明文", async () => {
		const dir = agentDir();
		await writeWebSearchOverride({ baseUrl: " https://api.deepseek.com ", apiKey: " sk-search " }, dir);
		expect(readWebSearchSettings(dir)).toEqual({
			baseUrl: "https://api.deepseek.com",
			hasKey: true,
			keyHint: "arch",
		});
	});

	it("key 留空保持不变，clearKey 才删除；端点空串清除", async () => {
		const dir = agentDir();
		await writeWebSearchOverride({ baseUrl: "https://api.deepseek.com", apiKey: "sk-search" }, dir);
		await writeWebSearchOverride({ baseUrl: "https://api.deepseek.com" }, dir);
		expect(readWebSearchSettings(dir).hasKey).toBe(true);
		await writeWebSearchOverride({ baseUrl: "", clearKey: true }, dir);
		expect(readWebSearchSettings(dir)).toEqual({ baseUrl: "", hasKey: false });
	});

	it("端点必须是 http(s)", async () => {
		const dir = agentDir();
		await expect(writeWebSearchOverride({ baseUrl: "api.deepseek.com" }, dir)).rejects.toThrow(/http\(s\)/);
	});

	it("文件损坏时读回默认值而不是崩掉", () => {
		const dir = agentDir();
		writeFileSync(join(dir, "web-search.json"), "{ not json");
		expect(readWebSearchSettings(dir)).toEqual({ baseUrl: "", hasKey: false });
	});
});

describe("凭据解析", () => {
	const official = "https://api.deepseek.com";

	it("联网搜索是独立链路：没有独立 key 就不可用，不借用聊天 provider 的 key", () => {
		expect(resolveSearchCredentials({})).toBeUndefined();
		expect(resolveSearchCredentials({ baseUrl: "https://proxy.internal/v1" })).toBeUndefined();
	});

	it("只填 key 时端点回退官方地址", () => {
		expect(resolveSearchCredentials({ apiKey: " search " })).toEqual({ apiKey: "search", baseUrl: official });
	});

	it("key + 端点同时生效", () => {
		expect(resolveSearchCredentials({ apiKey: "search", baseUrl: "https://proxy.internal/v1" })).toEqual({
			apiKey: "search",
			baseUrl: "https://proxy.internal/v1",
		});
	});
});
