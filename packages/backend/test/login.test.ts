import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { LoginEventPayload, LoginResult } from "@percho/shared";
import { describe, expect, it, vi } from "vitest";
import { filterAuthSelectOptions, LoginService } from "../src/settings/login";

type Interaction = Parameters<ModelRuntime["login"]>[2];

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((yes, no) => {
		resolve = yes;
		reject = no;
	});
	return { promise, resolve, reject };
}

/** 只替换 SDK 登录实现；公开事件与应答仍走真实服务。 */
function makeService(
	providerId = "anthropic",
	auth: { oauth?: object; apiKey?: { login: () => Promise<unknown> } } = { oauth: {} },
	implementation: (interaction: Interaction) => Promise<unknown> = async () => ({}),
) {
	const events: LoginEventPayload[] = [];
	const results = new Map<string, ReturnType<typeof deferred<LoginResult>>>();
	const login = vi.fn(async (_id: string, _method: string, interaction: Interaction) =>
		implementation(interaction),
	);
	const runtime = {
		getProvider: (id: string) => (id === providerId ? { id, name: id, auth } : undefined),
		login,
	} as unknown as ModelRuntime;
	const service = new LoginService({
		getRuntime: async () => runtime,
		send: (payload) => {
			events.push(payload);
			if (payload.kind === "result") results.get(payload.loginId)?.resolve(payload.result);
		},
	});
	const resultFor = (id: string) => {
		const completion = deferred<LoginResult>();
		results.set(id, completion);
		return completion.promise;
	};
	return { service, events, login, runtime, resultFor };
}

function promptEvent(events: LoginEventPayload[], loginId: string) {
	const event = events.find((event) => event.kind === "prompt" && event.loginId === loginId);
	if (event?.kind !== "prompt") throw new Error("Missing prompt");
	return event;
}

describe("filterAuthSelectOptions", () => {
	it("只剔除 Vertex 不支持的 API key 选项，其他服务商原样透传", () => {
		const options = [
			{ id: "api-key", label: "API key" },
			{ id: "adc", label: "ADC" },
			{ id: "service-account", label: "Service account", description: "file" },
		];
		expect(filterAuthSelectOptions("google-vertex", options).map((option) => option.id)).toEqual([
			"adc",
			"service-account",
		]);
		expect(filterAuthSelectOptions("other", options)).toBe(options);
		expect(filterAuthSelectOptions("google-vertex", [])).toEqual([]);
	});
});

describe("LoginService.startLogin", () => {
	it("受理后即返回 void，auth_url/manual_code 通过事件与应答完成，结果只发送一次", async () => {
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			interaction.notify({ type: "auth_url", url: "https://example.test/login" });
			expect(await interaction.prompt({ type: "manual_code", message: "paste code" })).toBe("code");
		});
		const result = f.resultFor("L1");
		await expect(f.service.startLogin("L1", "anthropic")).resolves.toBeUndefined();
		expect(f.events.map((event) => event.kind)).toEqual(["event", "prompt"]);
		const prompt = promptEvent(f.events, "L1");
		f.service.respond("L1", "bogus", "junk");
		f.service.respond("OTHER", prompt.promptId, "junk");
		expect(f.events.some((event) => event.kind === "result")).toBe(false);
		f.service.respond("L1", prompt.promptId, "code");
		await expect(result).resolves.toEqual({ ok: true });
		expect(f.events.map((event) => event.kind)).toEqual(["event", "prompt", "result"]);
		expect(f.login.mock.calls[0].slice(0, 2)).toEqual(["anthropic", "oauth"]);
	});

	it("浏览器先完成时取消手动提示，但登录仍成功", async () => {
		const controller = new AbortController();
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			const prompt = interaction.prompt({ type: "manual_code", message: "paste", signal: controller.signal });
			const cancelled = expect(prompt).rejects.toThrow("Login cancelled");
			controller.abort();
			await cancelled;
		});
		const result = f.resultFor("L2");
		await f.service.startLogin("L2", "anthropic");
		await expect(result).resolves.toEqual({ ok: true });
		expect(f.events.filter((event) => event.kind === "prompt-cancel")).toHaveLength(1);
	});

	it("用户取消与重复取消只发送一次取消结果，并回收提示；旧应答无效", async () => {
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			await interaction.prompt({ type: "secret", message: "secret" });
		});
		const result = f.resultFor("L3");
		await f.service.startLogin("L3", "anthropic");
		f.service.cancel("OTHER");
		expect(f.events).toHaveLength(1);
		f.service.cancel("L3");
		f.service.cancel("L3");
		f.service.respond("L3", promptEvent(f.events, "L3").promptId, "late");
		await expect(result).resolves.toEqual({ ok: false, cancelled: true, error: "Login cancelled" });
		expect(f.events.map((event) => event.kind)).toEqual(["prompt", "prompt-cancel", "result"]);
	});

	it.each([new Error("device request failed"), "access denied"])(
		"已受理的 SDK 失败通过结果事件报告且保留原因：%s",
		async (error) => {
			const f = makeService("anthropic", { oauth: {} }, async () => {
				throw error;
			});
			const result = f.resultFor("failure");
			await expect(f.service.startLogin("failure", "anthropic")).resolves.toBeUndefined();
			await expect(result).resolves.toEqual({
				ok: false,
				cancelled: false,
				error: error instanceof Error ? error.message : error,
			});
			expect(f.events).toHaveLength(1);
		},
	);

	it.each([
		["", "anthropic", "loginId"],
		["L", "", "providerId"],
		["L", "unknown", "未知 provider"],
	])("立即拒绝无效参数/未知服务商 %s/%s，不发送结果", async (id, provider, message) => {
		const f = makeService();
		await expect(f.service.startLogin(id, provider)).rejects.toThrow(message);
		expect(f.login).not.toHaveBeenCalled();
		expect(f.events).toEqual([]);
	});

	it("不支持登录的服务商直接拒绝；失败后可重新发起", async () => {
		const f = makeService("local", {});
		await expect(f.service.startLogin("L", "local")).rejects.toThrow("不支持登录");
		expect(f.events).toEqual([]);
		await expect(f.service.startLogin("retry", "local")).rejects.toThrow("不支持登录");
		expect(f.login).not.toHaveBeenCalled();
	});

	it("runtime 初始化错误直接拒绝且释放流程", async () => {
		const getRuntime = vi.fn().mockRejectedValueOnce(new Error("cannot load models"));
		const send = vi.fn();
		const service = new LoginService({ getRuntime, send });
		await expect(service.startLogin("L", "anthropic")).rejects.toThrow("cannot load models");
		expect(send).not.toHaveBeenCalled();
	});

	it("重复发起先取消旧流程；旧流程的迟到结算不影响新提示", async () => {
		const oldCleanup = deferred<void>();
		let calls = 0;
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			if (++calls === 1) {
				try {
					await interaction.prompt({ type: "text", message: "old" });
				} finally {
					await oldCleanup.promise;
				}
			} else await interaction.prompt({ type: "text", message: "new" });
		});
		const old = f.resultFor("old");
		const current = f.resultFor("new");
		await f.service.startLogin("old", "anthropic");
		await f.service.startLogin("new", "anthropic");
		oldCleanup.resolve();
		await expect(old).resolves.toMatchObject({ ok: false, cancelled: true });
		f.service.respond("new", promptEvent(f.events, "new").promptId, "answer");
		await expect(current).resolves.toEqual({ ok: true });
		expect(f.events.filter((event) => event.kind === "result")).toHaveLength(2);
	});

	it("初始化乱序返回时只有最新流程能进入 SDK，旧流程发送一次取消结果", async () => {
		const pending = deferred<ModelRuntime>();
		const f = makeService();
		const send = vi.fn();
		const service = new LoginService({
			getRuntime: vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValue(f.runtime),
			send,
		});
		const first = service.startLogin("old", "anthropic");
		await service.startLogin("new", "anthropic");
		pending.resolve(f.runtime);
		await expect(first).resolves.toBeUndefined();
		await vi.waitFor(() =>
			expect(send.mock.calls.filter(([event]) => event.kind === "result")).toHaveLength(2),
		);
		expect(f.login).toHaveBeenCalledTimes(1);
		expect(send).toHaveBeenCalledWith({
			loginId: "old",
			kind: "result",
			result: { ok: false, cancelled: true, error: "Login cancelled" },
		});
	});

	it("Vertex 使用 api_key 并仅在 select 提示剔除 api-key；signal 不跨进程", async () => {
		const f = makeService("google-vertex", { apiKey: { login: async () => ({}) } }, async (interaction) => {
			await interaction.prompt({
				type: "select",
				message: "Select auth",
				options: [
					{ id: "api-key", label: "API key" },
					{ id: "adc", label: "ADC" },
				],
				signal: new AbortController().signal,
			});
		});
		const result = f.resultFor("vertex");
		await f.service.startLogin("vertex", "google-vertex");
		const prompt = promptEvent(f.events, "vertex");
		expect(prompt.prompt).toEqual({
			type: "select",
			message: "Select auth",
			options: [{ id: "adc", label: "ADC" }],
		});
		f.service.respond("vertex", prompt.promptId, "adc");
		await expect(result).resolves.toEqual({ ok: true });
		expect(f.login.mock.calls[0].slice(0, 2)).toEqual(["google-vertex", "api_key"]);
	});

	it("shutdown 等待已受理 SDK 登录真正结算，不在凭据操作完成前结束宿主", async () => {
		const cleanup = deferred<void>();
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			await cleanup.promise;
			if (interaction.signal.aborted) throw new Error("Login cancelled");
		});
		const result = f.resultFor("shutdown");
		await f.service.startLogin("shutdown", "anthropic");
		let stopped = false;
		const shutdown = f.service.shutdown().then(() => {
			stopped = true;
		});
		await Promise.resolve();
		expect(stopped).toBe(false);
		cleanup.resolve();
		await shutdown;
		await expect(result).resolves.toMatchObject({ ok: false, cancelled: true });
	});

	it("dispose 取消进行中的登录并发出一次结果，完成后再次 dispose 无副作用", async () => {
		const f = makeService("anthropic", { oauth: {} }, async (interaction) => {
			await interaction.prompt({ type: "text", message: "waiting" });
		});
		const result = f.resultFor("dispose");
		await f.service.startLogin("dispose", "anthropic");
		f.service.dispose();
		await expect(result).resolves.toMatchObject({ ok: false, cancelled: true });
		f.service.dispose();
		expect(f.events.filter((event) => event.kind === "result")).toHaveLength(1);
	});
});

describe("LoginService 默认隐藏新配置模型的策略", () => {
	it("从未配置到登录成功时隐藏该源全部模型；已配置后重新登录不重设", async () => {
		const make = (configured: boolean) => {
			const setProviderModelsHidden = vi.fn(async () => {});
			const send: ((payload: LoginEventPayload) => void)[] = [];
			const runtime = {
				getProvider: (id: string) => ({ id, name: id, auth: { oauth: {} } }),
				getProviderAuthStatus: () => ({ configured }),
				login: async () => ({}),
			} as unknown as ModelRuntime;
			const service = new LoginService({
				getRuntime: async () => runtime,
				send: (payload) => send.push(payload),
				modelPrefs: { setProviderModelsHidden },
			});
			return { service, setProviderModelsHidden, send };
		};

		const fresh = make(false);
		await fresh.service.startLogin("L1", "anthropic");
		await vi.waitFor(() => expect(fresh.send.some((payload) => payload.kind === "result")).toBe(true));
		expect(fresh.setProviderModelsHidden).toHaveBeenCalledExactlyOnceWith("anthropic", true);

		const existing = make(true);
		await existing.service.startLogin("L2", "anthropic");
		await vi.waitFor(() => expect(existing.send.some((payload) => payload.kind === "result")).toBe(true));
		expect(existing.setProviderModelsHidden).not.toHaveBeenCalled();
	});
});
