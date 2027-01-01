import { getAgentDir, type ModelRuntime, SettingsManager } from "@earendil-works/pi-coding-agent";
import type { LoginAuthEvent, LoginAuthPrompt, LoginEventPayload, LoginResult } from "@percho/shared";

/**
 * SDK AuthInteraction.prompt 的入参结构（pi-ai 未通过公开导出暴露 AuthPrompt 类型，
 * 这里用 LoginAuthPrompt + 本地 signal 做结构子集；runtime.login 形参是结构校验，可正常传入）。
 */
type InteractionPrompt = LoginAuthPrompt & { signal?: AbortSignal };

interface PendingPrompt {
	resolve: (value: string) => void;
	reject: (error: Error) => void;
}

interface ActiveLogin {
	loginId: string;
	providerId: string;
	abort: AbortController;
	/** promptId → 挂起的应答（renderer respondProviderLogin 解除） */
	prompts: Map<string, PendingPrompt>;
	promptSeq: number;
}

export interface LoginServiceDeps {
	getRuntime: () => Promise<ModelRuntime>;
	/** 登录事件转发（main 侧接到 settings:loginEvent 通道推给 renderer） */
	send: (payload: LoginEventPayload) => void;
	/** 新配置好 provider 后默认关闭全部模型（同 SettingsService 的注入） */
	modelPrefs?: { setProviderModelsHidden(providerId: string, hidden: boolean): Promise<unknown> };
}

/**
 * Provider 交互登录服务：把 pi SDK 的 AuthInteraction 桥接成 IPC 事件。
 * 支持两种登录形态：OAuth（订阅制 provider）+ api_key 交互登录（内置 provider 的 auth.apiKey.login，
 * 如 Google Vertex 的 API key/ADC/服务账号三选一）。
 * 同一时刻只允许一个登录流程（UI 为模态对话框）；
 * 浏览器回调先完成时 SDK 会 abort 挂起 prompt 的 signal（外部取消），
 * 整体取消/流程结束时回收全部挂起 prompt，防 Promise 泄漏。
 */

/**
 * Vertex AI 端点（aiplatform.googleapis.com）不接受 API key 认证（仅 OAuth2/ADC/服务账号；
 * 实测请求返回 401 "API keys are not supported by this API"）。SDK 的 vertexAuth.login 仍提供 api-key
 * 选项，选了必然失败——桥接层对 google-vertex 剔除该选项（2026-09-05 实测记录，见 PITFALLS）。
 */
const VERTEX_UNSUPPORTED_AUTH_OPTIONS: Record<string, string[]> = {
	"google-vertex": ["api-key"],
};

/** 纯函数：剔除 provider 已知不可用的认证方式选项（select prompt 分发时调用） */
export function filterAuthSelectOptions<TOption extends { id: string; label: string; description?: string }>(
	providerId: string,
	options: readonly TOption[],
): readonly TOption[] {
	const blocked = VERTEX_UNSUPPORTED_AUTH_OPTIONS[providerId];
	if (!blocked) return options;
	return options.filter((option) => !blocked.includes(option.id));
}

export class LoginService {
	private active: ActiveLogin | undefined;
	private readonly running = new Set<Promise<void>>();
	private settingsManager: SettingsManager | undefined;

	constructor(private readonly deps: LoginServiceDeps) {}

	/** 仅等待受理预检；授权与凭据保存的终态经 result 事件交付。 */
	async startLogin(loginId: string, providerId: string): Promise<void> {
		if (!loginId) throw new Error("loginId 不能为空");
		if (!providerId) throw new Error("providerId 不能为空");
		// 单例登录流：已有进行中的流程时先取消它（renderer 崩溃/刷新后旧 prompt 无人应答会永久占位；
		// 对话框本身就是模态单例，重新发起必然意味着放弃旧流程），再原子占位。
		if (this.active) {
			this.cancel(this.active.loginId);
		}
		// check-then-set 必须原子：先占位再 await（getRuntime 是异步的，先 await 会让并发调用双双穿过守卫）
		const login: ActiveLogin = {
			loginId,
			providerId,
			abort: new AbortController(),
			prompts: new Map(),
			promptSeq: 0,
		};
		this.active = login;

		try {
			const runtime = await this.deps.getRuntime();
			if (login.abort.signal.aborted) throw new Error("Login cancelled");
			const provider = runtime.getProvider(providerId);
			if (!provider) throw new Error(`未知 provider：${providerId}`);
			// oauth 优先；无 oauth 但有交互式 api_key 登录（如 Google Vertex）走 api_key 交互流程
			const method = provider.auth.oauth
				? ("oauth" as const)
				: provider.auth.apiKey?.login
					? ("api_key" as const)
					: undefined;
			if (!method) throw new Error(`${provider.name || providerId} 不支持登录`);
			const operation = this.runLogin(login, runtime, method);
			this.running.add(operation);
			void operation.then(() => this.running.delete(operation));
		} catch (error) {
			if (login.abort.signal.aborted) {
				this.finish(login, { ok: false, cancelled: true, error: "Login cancelled" });
				return;
			}
			this.settle(login);
			// 未进入 SDK 的预检失败直接拒绝 invoke，不再发送第二份结果。
			throw error;
		}
	}

	private async runLogin(login: ActiveLogin, runtime: ModelRuntime, method: "oauth" | "api_key") {
		let result: LoginResult;
		let wasConfigured = true;
		try {
			wasConfigured = runtime.getProviderAuthStatus(login.providerId)?.configured === true;
		} catch {
			// 测试替身或缺方法时按已配置处理，不改变登录结果
		}
		try {
			// SDK 按 provider 串行执行凭据操作，等待其持久化与运行时同步后才发终态。
			await runtime.login(
				login.providerId,
				method,
				{
					signal: login.abort.signal,
					notify: (event) => this.notify(login, event),
					prompt: (prompt) => this.prompt(login, prompt),
				},
				{
					getDeviceId: () => {
						// 设备标识属于安装实例，由 SDK 持久化；项目配置不能覆盖它。
						this.settingsManager ??= SettingsManager.create(process.cwd(), getAgentDir(), {
							projectTrusted: false,
						});
						return this.settingsManager.getOrCreateDeviceId();
					},
				},
			);
			result = { ok: true };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const cancelled = login.abort.signal.aborted || message === "Login cancelled";
			result = { ok: false, cancelled, error: message };
		}
		if (result.ok && !wasConfigured) {
			try {
				await this.deps.modelPrefs?.setProviderModelsHidden(login.providerId, true);
			} catch {
				// 登录凭证已保存；默认隐藏失败不应把成功登录改判为失败
			}
		}
		this.finish(login, result);
	}

	private finish(login: ActiveLogin, result: LoginResult): void {
		this.settle(login);
		this.deps.send({ loginId: login.loginId, kind: "result", result });
	}

	/** renderer 应答提示；promptId 已被外部取消（浏览器回调先到）时静默忽略 */
	respond(loginId: string, promptId: string, value: string): void {
		const login = this.active;
		if (!login || login.loginId !== loginId) return;
		const pending = login.prompts.get(promptId);
		if (!pending) return;
		login.prompts.delete(promptId);
		pending.resolve(value);
	}

	/** 取消进行中的登录流程（未知 loginId 静默忽略） */
	cancel(loginId: string): void {
		if (this.active?.loginId === loginId) this.active.abort.abort();
	}

	private notify(login: ActiveLogin, event: LoginAuthEvent): void {
		if (login.abort.signal.aborted) return;
		this.deps.send({ loginId: login.loginId, kind: "event", event });
	}

	private prompt(login: ActiveLogin, prompt: InteractionPrompt): Promise<string> {
		if (login.abort.signal.aborted || prompt.signal?.aborted)
			return Promise.reject(new Error("Login cancelled"));
		const promptId = `${login.loginId}:${++login.promptSeq}`;
		// signal 是 AbortSignal 不可结构化克隆，剥离后跨进程发送；取消经 prompt-cancel 事件表达
		const wire: LoginAuthPrompt =
			prompt.type === "select"
				? {
						type: "select",
						message: prompt.message,
						options: filterAuthSelectOptions(login.providerId, prompt.options),
					}
				: { type: prompt.type, message: prompt.message, placeholder: prompt.placeholder };
		return new Promise<string>((resolve, reject) => {
			const cleanup = () => {
				prompt.signal?.removeEventListener("abort", onAbort);
				login.abort.signal.removeEventListener("abort", onAbort);
			};
			const onAbort = () => {
				if (!login.prompts.delete(promptId)) return;
				cleanup();
				this.deps.send({ loginId: login.loginId, kind: "prompt-cancel", promptId });
				reject(new Error("Login cancelled"));
			};
			login.prompts.set(promptId, {
				resolve: (value) => {
					cleanup();
					resolve(value);
				},
				reject: (error) => {
					cleanup();
					reject(error);
				},
			});
			// 浏览器先完成只取消对应 prompt；整体取消同时释放全部挂起输入。
			prompt.signal?.addEventListener("abort", onAbort, { once: true });
			login.abort.signal.addEventListener("abort", onAbort, { once: true });
			// 先登记与监听再通知：同步 respond/cancel 也不会丢失或遗留监听。
			this.deps.send({ loginId: login.loginId, kind: "prompt", promptId, prompt: wire });
		});
	}

	/** 请求受理已结束，但 SDK 仍可能保存凭据；远端停服必须等待这些操作结算。 */
	async shutdown(): Promise<void> {
		this.dispose();
		await Promise.all(this.running);
	}

	/** 流程结束回收：防御性拒掉仍挂起的 prompt（正常完成时列表已为空） */
	dispose(): void {
		if (this.active) this.settle(this.active);
	}

	private settle(login: ActiveLogin): void {
		if (this.active === login) this.active = undefined;
		login.abort.abort();
		for (const [promptId, pending] of login.prompts) {
			this.deps.send({ loginId: login.loginId, kind: "prompt-cancel", promptId });
			pending.reject(new Error("Login cancelled"));
		}
		login.prompts.clear();
	}
}
