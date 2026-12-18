import type { EnvironmentRef, LoginAuthPrompt, ProviderInfo } from "@percho/shared";
import { environmentKey, LOCAL_ENVIRONMENT } from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { translate, useI18nStore } from "../i18n";
import { statusForEnvironment } from "../lib/remote-connection-status";
import { useRemoteConnectionStore } from "./remote-connection";
import { getSettingsStore } from "./settings";

/** 一次登录始终归属于发起时的环境，不跟随设置页选择变化。 */
export interface LoginFlowState {
	loginId: string;
	environment: EnvironmentRef;
	providerId: string;
	providerName: string;
	loginKind?: "oauth" | "apiKey";
	statusLine?: string;
	infoLinks?: readonly { url: string; label?: string }[];
	authUrl?: { url: string; instructions?: string };
	/** 本机不能接收远端浏览器跳回，保留手动粘贴。 */
	callbackUnavailable?: boolean;
	deviceCode?: { userCode: string; verificationUri: string; expiresInSeconds?: number };
	pendingPrompt?: { promptId: string; prompt: LoginAuthPrompt };
	error?: string;
}

interface ProviderLoginStore {
	login: LoginFlowState | null;
	startProviderLogin: (provider: ProviderInfo, environment?: EnvironmentRef) => Promise<void>;
	respondLoginPrompt: (value: string) => void;
	cancelProviderLogin: () => void;
	dismissLogin: () => void;
}

let disposeActive: (() => void) | undefined;

export const useProviderLoginStore = create<ProviderLoginStore>((set, get) => ({
	login: null,
	startProviderLogin: async (provider, environment = LOCAL_ENVIRONMENT) => {
		if (get().login) return;
		const loginId = `login-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
		const api = getExecutionApi(environment);
		const desktop = getPi();
		let disposed = false;
		let browserOpened = false;
		let callbackReceived = false;
		let callbackUrl: string | undefined;
		const subscriptions: Array<() => void> = [];
		const current = () => !disposed && get().login?.loginId === loginId;
		const cancelCallback = () => {
			if (environment.kind === "ssh") void desktop.cancelLoginCallback({ loginId }).catch(() => {});
		};
		const dispose = () => {
			if (disposed) return;
			disposed = true;
			for (const off of subscriptions) off();
			callbackUrl = undefined;
			cancelCallback();
			if (disposeActive === dispose) {
				disposeActive = undefined;
			}
		};
		const fail = (error: string, cancelRemote = false) => {
			if (!current()) return;
			set((state) => ({ login: state.login && { ...state.login, pendingPrompt: undefined, error } }));
			dispose();
			if (cancelRemote) void api.cancelProviderLogin({ loginId }).catch(() => {});
		};
		// 自动回填只消费这次流程的第一个合法跳回，绝不回答 select/text/secret。
		const submitCallback = () => {
			const state = get().login;
			if (!current() || callbackUrl === undefined || state?.pendingPrompt?.prompt.type !== "manual_code")
				return;
			const { promptId } = state.pendingPrompt;
			const value = callbackUrl;
			callbackUrl = undefined;
			void api.respondProviderLogin({ loginId, promptId, value }).then(
				() => {
					const latest = get().login;
					if (current() && latest?.pendingPrompt?.promptId === promptId) {
						set({ login: { ...latest, pendingPrompt: undefined } });
					}
				},
				(error) => {
					// 已撤销的提示丢弃即可；仍在等待时按调用失败收尾，不留下远端挂起流程。
					if (current() && get().login?.pendingPrompt?.promptId === promptId) {
						fail(error instanceof Error ? error.message : String(error), true);
					}
				},
			);
		};
		disposeActive = dispose;
		set({
			login: {
				loginId,
				environment,
				providerId: provider.id,
				providerName: provider.name,
				loginKind: provider.oauth ? "oauth" : provider.apiKeyLogin ? "apiKey" : undefined,
			},
		});
		const openBrowser = async (url: string) => {
			if (browserOpened) return;
			browserOpened = true;
			if (environment.kind === "ssh") {
				let ready = false;
				try {
					({ ready } = await desktop.startLoginCallback({ loginId, providerId: provider.id, url }));
				} catch {
					// 接收器不可用不妨碍用户在远端手动粘贴。
				}
				const latest = get().login;
				if (!current() || !latest) {
					cancelCallback();
					return;
				}
				if (!ready) {
					set({ login: { ...latest, callbackUnavailable: true } });
					// 不把授权结果自动送往未知的本机端口监听者；用户仍可主动打开或复制链接。
					return;
				}
			}
			if (current()) {
				try {
					await desktop.openExternal({ url });
				} catch (error) {
					fail(error instanceof Error ? error.message : String(error), true);
				}
			}
		};
		try {
			// 先订阅所有通知，再发起登录/接收跳回，避免快速完成时漏事件。
			if (environment.kind === "ssh") {
				subscriptions.push(
					desktop.onLoginCallback((payload) => {
						if (!current() || !browserOpened || callbackReceived || payload.loginId !== loginId) return;
						callbackReceived = true;
						// 主进程已校验跳回来源；SDK 的手动输入不识别 OAuth 错误，不能当授权码提交。
						if (new URL(payload.url).searchParams.has("error")) {
							fail(
								translate(useI18nStore.getState().language, "settings.login.authorizationNotGranted"),
								true,
							);
							return;
						}
						callbackUrl = payload.url;
						submitCallback();
					}),
				);
				const baseline = statusForEnvironment(useRemoteConnectionStore.getState().status, environment);
				const checkConnection = () => {
					const status = statusForEnvironment(useRemoteConnectionStore.getState().status, environment);
					if (
						status.state !== "connected" ||
						!status.environment ||
						environmentKey(status.environment) !== environmentKey(environment) ||
						status.generation !== baseline.generation ||
						status.instanceId !== baseline.instanceId
					) {
						fail(translate(useI18nStore.getState().language, "remote.authDisconnected"));
					}
				};
				subscriptions.push(useRemoteConnectionStore.subscribe(checkConnection));
				checkConnection();
				if (!current()) return;
			}
			subscriptions.push(
				api.onProviderLoginEvent((payload) => {
					const state = get().login;
					if (!current() || !state || payload.loginId !== loginId) return;
					if (payload.kind === "result") {
						const { result } = payload;
						if (result.ok || result.cancelled) {
							dispose();
							set({ login: null });
						} else fail(result.error ?? "unknown error");
						if (result.ok) void getSettingsStore(environment).getState().refreshAfterMutation("provider");
						return;
					}
					if (payload.kind === "prompt") {
						let prompt = payload.prompt;
						// Radius 浏览器流程只等待远端监听，没有 manual_code；SSH 只能走设备码。
						if (
							environment.kind === "ssh" &&
							provider.id === "radius" &&
							!provider.custom &&
							prompt.type === "select" &&
							prompt.options.some((option) => option.id === "browser") &&
							prompt.options.some((option) => option.id === "device-code")
						) {
							prompt = { ...prompt, options: prompt.options.filter((option) => option.id === "device-code") };
						}
						set({
							login: { ...state, pendingPrompt: { promptId: payload.promptId, prompt } },
						});
						submitCallback();
						return;
					}
					if (payload.kind === "prompt-cancel") {
						if (state.pendingPrompt?.promptId === payload.promptId) {
							if (state.pendingPrompt.prompt.type === "manual_code") callbackUrl = undefined;
							set({ login: { ...state, pendingPrompt: undefined } });
						}
						return;
					}
					const event = payload.event;
					if (event.type === "auth_url") {
						set({ login: { ...state, authUrl: { url: event.url, instructions: event.instructions } } });
						void openBrowser(event.url);
					} else if (event.type === "device_code") {
						set({
							login: {
								...state,
								deviceCode: {
									userCode: event.userCode,
									verificationUri: event.verificationUri,
									expiresInSeconds: event.expiresInSeconds,
								},
							},
						});
					} else if (event.type === "progress") {
						set({ login: { ...state, statusLine: event.message } });
					} else if (event.type === "info") {
						set({ login: { ...state, statusLine: event.message, infoLinks: event.links } });
					}
				}),
			);
			await api.startProviderLogin({ loginId, providerId: provider.id });
		} catch (error) {
			fail(error instanceof Error ? error.message : String(error), true);
		}
	},

	respondLoginPrompt: async (value) => {
		const state = get().login;
		if (!state?.pendingPrompt || state.error) return;
		const { promptId } = state.pendingPrompt;
		try {
			await getExecutionApi(state.environment).respondProviderLogin({
				loginId: state.loginId,
				promptId,
				value,
			});
			set((s) =>
				s.login?.loginId === state.loginId && s.login.pendingPrompt?.promptId === promptId
					? { login: { ...s.login, pendingPrompt: undefined } }
					: {},
			);
		} catch (error) {
			const latest = get().login;
			if (latest?.loginId !== state.loginId || latest.pendingPrompt?.promptId !== promptId) return;
			disposeActive?.();
			set({
				login: {
					...latest,
					pendingPrompt: undefined,
					error: error instanceof Error ? error.message : String(error),
				},
			});
			void getExecutionApi(state.environment)
				.cancelProviderLogin({ loginId: state.loginId })
				.catch(() => {});
		}
	},
	cancelProviderLogin: () => {
		const state = get().login;
		if (!state) return;
		disposeActive?.();
		set({ login: null });
		void getExecutionApi(state.environment)
			.cancelProviderLogin({ loginId: state.loginId })
			.catch(() => {});
	},
	dismissLogin: () => {
		disposeActive?.();
		set({ login: null });
	},
}));
