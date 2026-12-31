import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { beforeEach, describe, expect, it, vi } from "vitest";

const files = new Map<string, string>();
// 断言用 POSIX 键；Windows 下 join() 产生反斜杠，内存文件系统统一归一。
const norm = (path: string) => path.replaceAll("\\", "/");

vi.mock("node:fs/promises", () => ({
	readFile: vi.fn(async (path: string) => {
		const value = files.get(norm(path));
		if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		return value;
	}),
	writeFile: vi.fn(async (path: string, data: string) => {
		files.set(norm(path), data);
	}),
	// JsonStore 同目录 tmp+rename 原子写所需的配套原语（内存 Map 模拟）
	mkdir: vi.fn(async () => {}),
	rename: vi.fn(async (from: string, to: string) => {
		const value = files.get(norm(from));
		if (value === undefined) throw Object.assign(new Error("ENOENT"), { code: "ENOENT" });
		files.set(norm(to), value);
		files.delete(norm(from));
	}),
	rm: vi.fn(async () => {}),
}));

vi.mock("@earendil-works/pi-coding-agent", () => ({
	getAgentDir: () => "/agent",
}));

import { ModelPrefsService } from "../src/settings/model-prefs";
import { SettingsService } from "../src/settings/settings";

describe("SettingsService provider mutations", () => {
	beforeEach(() => files.clear());

	it("拒绝同一服务商内去掉空格后重复的模型 ID", async () => {
		const refresh = vi.fn();
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime);
		await expect(
			settings.addCustomProvider({
				id: "proxy",
				baseUrl: "https://proxy.example/v1",
				api: "openai-completions",
				models: [
					{ id: "a", contextWindow: 128000 },
					{ id: " a ", contextWindow: 32000 },
				],
			}),
		).rejects.toThrow(/模型 ID 重复.*a/);
		expect(files.has("/agent/models.json")).toBe(false);
		expect(refresh).not.toHaveBeenCalled();
	});

	it("adds a custom provider without starting an unbounded network refresh", async () => {
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime);

		await settings.addCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-codex-responses",
			models: [{ id: "gpt-5" }],
			apiKey: "secret",
		});

		expect(refresh).toHaveBeenCalledOnce();
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy).toMatchObject({
			baseUrl: "https://proxy.example/v1",
			api: "openai-codex-responses",
		});
	});

	it("新添加的自定义 provider 默认隐藏全部模型，编辑已存在 provider 不重设用户选择", async () => {
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		const prefs = new ModelPrefsService("/agent/model-prefs.json");
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime, prefs);

		await settings.addCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "m1" }, { id: "m2" }],
			apiKey: "secret",
		});
		expect(await prefs.getPrefs()).toMatchObject({ hiddenProviders: ["proxy"] });

		// 用户开启其中一个模型后，编辑表单保存不应把默认隐藏重新覆盖掉
		await prefs.setModelHidden("proxy", "m1", false);
		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "m1" }, { id: "m2" }],
		});
		expect(await prefs.getPrefs()).toMatchObject({
			hiddenProviders: ["proxy"],
			visibleModels: { proxy: ["m1"] },
		});
	});

	it("内置 provider 首次保存 key/端点后默认隐藏全部模型，已配置时编辑不重设", async () => {
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		let configured = false;
		const runtime = {
			refresh,
			getProviderAuthStatus: () => ({ configured }),
		} as unknown as ModelRuntime;
		const prefs = new ModelPrefsService("/agent/model-prefs.json");
		const settings = new SettingsService(async () => runtime, prefs);

		// 只覆写端点但没有凭证 → 仍不算配置好，不触发隐藏
		await settings.setProviderBaseUrl("openai", "https://relay.example/v1");
		expect(await prefs.getPrefs()).toEqual({ hiddenModels: {}, subagentModels: {} });

		// 保存 key 后配置完成 → 默认隐藏全部模型
		refresh.mockImplementation(async () => {
			configured = true;
			return { aborted: false, errors: new Map() };
		});
		await settings.setProviderBaseUrl("openai", "https://relay.example/v1", "sk-1");
		expect(await prefs.getPrefs()).toMatchObject({ hiddenProviders: ["openai"] });

		// 已配置后再次编辑端点/key，保留用户的模型选择
		await prefs.setModelHidden("openai", "gpt-5", false);
		await settings.setProviderBaseUrl("openai", "https://relay2.example/v1", "sk-2");
		expect(await prefs.getPrefs()).toMatchObject({
			hiddenProviders: ["openai"],
			visibleModels: { openai: ["gpt-5"] },
		});
	});

	function makeSettings() {
		const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
		const settings = new SettingsService(async () => ({ refresh }) as unknown as ModelRuntime);
		return { settings, refresh };
	}

	async function seedProxy() {
		const { settings, refresh } = makeSettings();
		await settings.addCustomProvider({
			id: "proxy",
			name: "Proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
			apiKey: "secret",
		});
		return { settings, refresh };
	}

	it("updates fields of an existing custom provider, keeping the stored key when blank", async () => {
		const { settings, refresh } = await seedProxy();
		refresh.mockClear();

		await settings.updateCustomProvider({
			id: "proxy",
			name: "Proxy 2",
			baseUrl: "https://proxy2.example/v1",
			api: "openai-responses",
			models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }],
		});

		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy).toMatchObject({
			name: "Proxy 2",
			baseUrl: "https://proxy2.example/v1",
			api: "openai-responses",
			models: [{ id: "gpt-5" }, { id: "gpt-5-mini" }],
		});
		// key 留空 = auth.json 原样保留
		expect(JSON.parse(files.get("/agent/auth.json") ?? "{}").proxy).toEqual({
			type: "api_key",
			key: "secret",
		});
		expect(refresh).toHaveBeenCalledWith({ allowNetwork: false });
	});

	it.each(["addCustomProvider", "updateCustomProvider"] as const)(
		"%s preserves handwritten model metadata from the last matching definition",
		async (save) => {
			const { settings } = await seedProxy();
			const config = JSON.parse(files.get("/agent/models.json") ?? "{}");
			const compat = { forceAdaptiveThinking: true };
			const cost = { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 };
			config.providers.proxy.api = "anthropic-messages";
			config.providers.proxy.models = [
				null,
				{ id: "gpt-5", compat: { forceAdaptiveThinking: false } },
				{
					id: "gpt-5",
					name: "Handwritten name",
					compat,
					cost,
					reasoning: true,
					thinkingLevelMap: { high: "high" },
					contextWindow: 128_000,
					maxTokens: 16_384,
					input: ["text", "image"],
				},
				{ id: "gpt-5-mini", compat },
			];
			files.set("/agent/models.json", JSON.stringify(config));

			await settings[save]({
				id: "proxy",
				baseUrl: "https://proxy.example/v1",
				api: "anthropic-messages",
				models: [{ id: "gpt-5" }, { id: "gpt-5-mini-renamed" }],
			});

			expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy.models).toEqual([
				{ id: "gpt-5", name: "Handwritten name", compat, cost },
				{ id: "gpt-5-mini-renamed" },
			]);
		},
	);

	it("applies endpoint and credential changes without carrying over model routing and headers", async () => {
		const { settings } = await seedProxy();
		const config = JSON.parse(files.get("/agent/models.json") ?? "{}");
		Object.assign(config.providers.proxy.models[0], {
			api: "openai-completions",
			baseUrl: "https://model-proxy.example/v1",
			headers: { "x-relay-tenant": "old" },
			compat: { forceAdaptiveThinking: true },
		});
		files.set("/agent/models.json", JSON.stringify(config));

		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://new-proxy.example",
			api: "anthropic-messages",
			apiKey: "new-test-key",
			models: [{ id: "gpt-5", name: "New name" }],
		});

		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy).toMatchObject({
			api: "anthropic-messages",
			baseUrl: "https://new-proxy.example",
		});
		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy.models).toEqual([
			{ id: "gpt-5", name: "New name", compat: { forceAdaptiveThinking: true } },
		]);
		expect(JSON.parse(files.get("/agent/auth.json") ?? "{}").proxy.key).toBe("new-test-key");
	});

	it("clears the display name when emptied on update", async () => {
		const { settings } = await seedProxy();
		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
		});
		const entry = JSON.parse(files.get("/agent/models.json") ?? "{}").providers.proxy;
		expect(entry).not.toHaveProperty("name");
	});

	it("replaces the key when provided; key untouched when omitted", async () => {
		const { settings } = await seedProxy();

		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
			apiKey: "new-secret",
		});
		expect(JSON.parse(files.get("/agent/auth.json") ?? "{}").proxy.key).toBe("new-secret");

		// 不传 key = 保持不变（删除凭证走 removeCredential/removeCustomProvider）
		await settings.updateCustomProvider({
			id: "proxy",
			baseUrl: "https://proxy.example/v1",
			api: "openai-completions",
			models: [{ id: "gpt-5" }],
		});
		expect(JSON.parse(files.get("/agent/auth.json") ?? "{}").proxy.key).toBe("new-secret");
	});

	it("writes per-model metadata (reasoning/contextWindow/maxTokens/input) when provided", async () => {
		const { settings } = makeSettings();
		await settings.addCustomProvider({
			id: "relay",
			baseUrl: "https://www.aicodemirror.ai/v1",
			api: "openai-completions",
			models: [
				{ id: "gpt-5.6-terra", reasoning: true, contextWindow: 256000, maxTokens: 64000, imageInput: true },
				{ id: "gpt-5-mini" },
			],
		});
		const providers = JSON.parse(files.get("/agent/models.json") ?? "{}").providers;
		expect(providers.relay.models[0]).toEqual({
			id: "gpt-5.6-terra",
			reasoning: true,
			contextWindow: 256000,
			maxTokens: 64000,
			input: ["text", "image"],
		});
		// 未设置的字段不落盘，跟随 SDK 默认
		expect(providers.relay.models[1]).toEqual({ id: "gpt-5-mini" });
	});

	it("writes thinkingLevelMap from the catalog, dropping unknown levels and empty maps", async () => {
		const { settings } = makeSettings();
		await settings.addCustomProvider({
			id: "relay",
			baseUrl: "https://www.aicodemirror.ai/v1",
			api: "openai-completions",
			models: [
				{
					id: "gpt-5.6-terra",
					reasoning: true,
					thinkingLevelMap: { minimal: "minimal", medium: null, high: " high ", bogus: "x" } as never,
				},
				{ id: "gpt-5-mini", thinkingLevelMap: {} },
			],
		});
		const providers = JSON.parse(files.get("/agent/models.json") ?? "{}").providers;
		// 只留 SDK 认得的档位；字符串 trim；null（不支持）保留原义
		expect(providers.relay.models[0]).toEqual({
			id: "gpt-5.6-terra",
			reasoning: true,
			thinkingLevelMap: { minimal: "minimal", medium: null, high: "high" },
		});
		// 空映射不落盘，跟随 SDK 默认
		expect(providers.relay.models[1]).toEqual({ id: "gpt-5-mini" });
	});

	it("rejects non-positive contextWindow/maxTokens", async () => {
		const { settings } = makeSettings();
		await expect(
			settings.addCustomProvider({
				id: "relay",
				baseUrl: "https://x.example",
				api: "openai-completions",
				models: [{ id: "m", contextWindow: 0 }],
			}),
		).rejects.toThrow("contextWindow");
	});

	it("keeps comment markers inside JSONC strings when saving another provider", async () => {
		files.set(
			"/agent/models.json",
			`{
	// a "quoted" line comment
	"providers": {
		"first": { "baseUrl": "https://first.example/v1", "headers": { "Accept": "*/*" }, "models": [{ "id": "m" }] },
		/* block comment */
		"second": { "baseUrl": "https://second.example/v1", "headers": { "Accept": "*/*" }, "models": [{ "id": "m" }], },
	},
} // trailing comment`,
		);
		const { settings } = makeSettings();

		await settings.updateCustomProvider({
			id: "first",
			name: "First",
			baseUrl: "https://first.example/v1",
			api: "openai-completions",
			models: [{ id: "m" }],
		});

		const providers = JSON.parse(files.get("/agent/models.json") ?? "{}").providers;
		expect(Object.keys(providers)).toEqual(["first", "second"]);
		expect(providers.first.headers).toEqual({ Accept: "*/*" });
		expect(providers.second.headers).toEqual({ Accept: "*/*" });
	});

	it("refuses to save over malformed JSONC instead of writing a recovered subset", async () => {
		const raw = `{ "providers": { "first": { "baseUrl": "https://first.example/v1" } } /* unterminated`;
		files.set("/agent/models.json", raw);
		const { settings } = makeSettings();

		await expect(
			settings.addCustomProvider({
				id: "second",
				baseUrl: "https://second.example/v1",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("配置文件损坏");
		expect(files.get("/agent/models.json")).toBe(raw);
	});

	it.each(["null", "[]", "123"])("refuses to save over a non-object top level (%s)", async (raw) => {
		files.set("/agent/models.json", raw);
		const { settings } = makeSettings();

		await expect(
			settings.addCustomProvider({
				id: "second",
				baseUrl: "https://second.example/v1",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("配置文件损坏");
		expect(files.get("/agent/models.json")).toBe(raw);
	});

	it("reads and updates models.json that starts with a UTF-8 BOM", async () => {
		files.set(
			"/agent/models.json",
			`\uFEFF${JSON.stringify({ providers: { first: { baseUrl: "https://first.example/v1", models: [{ id: "m" }] } } })}`,
		);
		const { settings } = makeSettings();

		await settings.updateCustomProvider({
			id: "first",
			name: "First",
			baseUrl: "https://first.example/v1",
			api: "openai-completions",
			models: [{ id: "m" }],
		});

		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers.first.name).toBe("First");
	});

	it("rejects update for unknown or invalid input", async () => {
		const { settings } = await seedProxy();
		await expect(
			settings.updateCustomProvider({
				id: "ghost",
				baseUrl: "https://x.example",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("不存在");
		await expect(
			settings.updateCustomProvider({
				id: "proxy",
				baseUrl: "",
				api: "openai-completions",
				models: [{ id: "m" }],
			}),
		).rejects.toThrow("baseUrl");
	});
});

describe("内置 provider 改名读侧归一（azure-openai-responses → azure，pi 1.0.4）", () => {
	function fakeRuntime(providerIds: string[]) {
		return {
			refresh: vi.fn().mockResolvedValue({ aborted: false, errors: new Map() }),
			getProviders: () => providerIds.map((id) => ({ id, name: id, auth: {} })),
			getProviderAuthStatus: () => ({ configured: true, source: "api_key", label: "API key" }),
			getModels: () => [{ id: "gpt-5", name: "GPT-5" }],
		} as unknown as ModelRuntime;
	}

	function modelJson(providers: Record<string, unknown>) {
		files.set("/agent/models.json", JSON.stringify({ providers }));
	}

	beforeEach(() => files.clear());

	it("models.json 里旧 id 的覆写条目仍判为「覆写内置」并回填表单", async () => {
		// 官方 1.0.4 把该内置 provider 改名 azure；用户盘上还是旧键，不归一就会退化成孤儿自定义 provider
		modelJson({ "azure-openai-responses": { baseUrl: "https://my.example/v1" } });
		const settings = new SettingsService(async () => fakeRuntime(["azure"]));

		const azure = (await settings.listProviders()).find((p) => p.id === "azure");

		expect(azure).toMatchObject({
			custom: true,
			overridesBuiltin: true,
			baseUrl: "https://my.example/v1",
		});
	});

	it("新 id 已存在时优先用新 id 的条目（旧键只作兜底）", async () => {
		modelJson({
			azure: { baseUrl: "https://new.example/v1" },
			"azure-openai-responses": { baseUrl: "https://old.example/v1" },
		});
		const settings = new SettingsService(async () => fakeRuntime(["azure"]));

		const azure = (await settings.listProviders()).find((p) => p.id === "azure");
		expect(azure?.baseUrl).toBe("https://new.example/v1");
	});

	it("旧 id 作为新增输入被拒（提示新 id，避免造出孤儿重复 provider）", async () => {
		const settings = new SettingsService(async () => fakeRuntime([]));

		await expect(
			settings.addCustomProvider({
				id: "azure-openai-responses",
				baseUrl: "https://x.example/v1",
				api: "openai-responses",
				models: [{ id: "gpt-5" }],
			}),
		).rejects.toThrow(/已改名为 azure/);
	});

	it("编辑基址（新 id）把旧键条目并过来，不留孤儿", async () => {
		modelJson({ "azure-openai-responses": { baseUrl: "https://old.example/v1", headers: { a: "b" } } });
		const settings = new SettingsService(async () => fakeRuntime(["azure"]));

		await settings.setProviderBaseUrl("azure", "https://new.example/v1");

		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers).toEqual({
			azure: { headers: { a: "b" }, baseUrl: "https://new.example/v1" },
		});
	});

	it("删除 provider 连旧键一起清掉", async () => {
		modelJson({ "azure-openai-responses": { baseUrl: "https://old.example/v1" } });
		files.set("/agent/auth.json", JSON.stringify({}));
		const settings = new SettingsService(async () => fakeRuntime(["azure"]));

		await settings.removeCustomProvider("azure");

		expect(JSON.parse(files.get("/agent/models.json") ?? "{}").providers).toEqual({});
	});
});
