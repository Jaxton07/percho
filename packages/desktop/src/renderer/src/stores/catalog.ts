import type {
	CatalogPackage,
	CatalogPackageType,
	ConfiguredPackageInfo,
	PackageUpdateResult,
} from "@percho/shared";
import {
	type EnvironmentRef,
	environmentKey,
	environmentRef,
	isExactPackageVersion,
	isNewerVersion,
	LOCAL_ENVIRONMENT,
	npmSourceToPackageName,
} from "@percho/shared";
import { create, useStore } from "zustand";
import { getExecutionApi } from "../environment-api";
import { useEnvironment } from "../environment-context";
import { getEnvironments } from "../environment-registry";
import {
	isPackageUpdatePending,
	type PackageUpdateState,
	type PackageUpdateTarget,
	packageProjectContext,
	packageUpdateKey,
} from "../lib/package-updates";
import { useRemoteConnectionStore } from "./remote-connection";
import { useSessionsStore } from "./sessions";
import { getSettingsStore } from "./settings";

interface CatalogStore {
	/** 扩展面板分段：浏览社区 / 已加载（进 store 保「切面板往返不丢 tab」） */
	extensionsTab: "browse" | "loaded";
	/** 社区包目录（pi.dev，服务端模糊搜索） */
	catalogQuery: string;
	catalogType: "" | CatalogPackageType;
	catalogPackages: CatalogPackage[];
	catalogTotal: number;
	catalogPage: number;
	catalogLoading: boolean;
	catalogLoadingMore: boolean;
	catalogError: string | null;
	/** 防陈旧响应：每次搜索自增，响应只认最新序号 */
	catalogSeq: number;
	/** 安装中的包名集合 */
	installingNames: Record<string, true>;
	/** 按包名的安装错误 */
	installErrors: Record<string, string>;
	/** 按安装范围和原项目上下文保存的更新状态。 */
	packageUpdateStates: Record<string, PackageUpdateState>;
	updatingBatch: boolean;
	/** 按安装范围和原项目上下文记录卸载。 */
	removingSources: Record<string, true>;
	/** 与卸载目标同键的错误。 */
	removeErrors: Record<string, string>;
	/** settings.json 已配置的包（null = 未加载；「已安装」态匹配/卸载用） */
	configuredPackages: ConfiguredPackageInfo[] | null;
	/** 本地清单所属会话；null 只查用户级配置。 */
	configuredSessionId: string | null;
	/** npm 最新版本按包名缓存，本地安装变更不使其失效。 */
	packageUpdates: Record<string, { latest: string; checkedAt: number }>;
	/** 检查已配置扩展的可用更新（只读） */
	checkUpdates: () => Promise<void>;
	setExtensionsTab: (tab: "browse" | "loaded") => void;
	setCatalogQuery: (query: string) => void;
	setCatalogType: (type: "" | CatalogPackageType) => void;
	/** 搜索社区包目录；append=true 时加载下一页并追加 */
	searchCatalog: (append?: boolean) => Promise<void>;
	/** 安装社区包（用户级），成功后刷新已配置列表与已加载资源 */
	installCatalogPackage: (name: string) => Promise<void>;
	/** 卸载已配置的包，成功后刷新已配置列表与已加载资源 */
	removeConfiguredPackage: (source: string, scope: "user" | "project") => Promise<void>;
	updateConfiguredPackage: (
		source: string,
		scope: "user" | "project",
		targetVersion: string,
	) => Promise<void>;
	updatePackages: (targets: PackageUpdateTarget[]) => Promise<void>;
	refreshConfiguredPackages: (sessionId?: string | null) => Promise<void>;
}

function createCatalogStore(environment: EnvironmentRef) {
	return create<CatalogStore>((set, get) => {
		let configuredSeq = 0;
		let updatesRequest: { names: string[]; promise: Promise<void> } | undefined;
		/** 目录搜索防抖（query/type 变更 300ms 后触发） */
		let catalogDebounceTimer: ReturnType<typeof setTimeout> | undefined;
		const scheduleCatalogSearch = () => {
			clearTimeout(catalogDebounceTimer);
			catalogDebounceTimer = setTimeout(() => void get().searchCatalog(false), 300);
		};

		const captureUpdateContext = () => {
			const sessionId = get().configuredSessionId;
			const remote = getEnvironments().find((entry) => environmentKey(entry) === environmentKey(environment));
			const original = useRemoteConnectionStore.getState().status;
			return {
				sessionId,
				projectContext: packageProjectContext(sessionId, useSessionsStore.getState().sessions),
				isConnected: () => {
					if (environment.kind === "local") return true;
					const current = useRemoteConnectionStore.getState().status;
					return (
						!!remote &&
						getEnvironments().includes(remote) &&
						original.state === "connected" &&
						current.state === "connected" &&
						!!current.environment &&
						environmentKey(current.environment) === environmentKey(environment) &&
						current.generation === original.generation &&
						current.instanceId === original.instanceId &&
						current.epoch === original.epoch
					);
				},
			};
		};

		const performUpdate = async (
			target: PackageUpdateTarget,
			context: ReturnType<typeof captureUpdateContext>,
			previousState?: PackageUpdateState,
		): Promise<PackageUpdateResult | undefined> => {
			const { sessionId, projectContext, isConnected } = context;
			const key = packageUpdateKey(target, projectContext);
			const previous = previousState ?? get().packageUpdateStates[key];
			set((state) => ({
				packageUpdateStates: { ...state.packageUpdateStates, [key]: { status: "updating" } },
			}));
			try {
				const api = getExecutionApi(environment);
				let reconciled: PackageUpdateResult | undefined;
				if (environment.kind === "ssh" && previous?.status === "unknown") {
					if (!isConnected())
						throw new Error("Reconnect to the original environment and check the previous operation.");
					const unresolved = useRemoteConnectionStore
						.getState()
						.status.operations?.some(
							(operation) =>
								environmentKey(operation.environment) === environmentKey(environment) &&
								!["succeeded", "failed", "rejected"].includes(operation.receipt?.state ?? ""),
						);
					if (unresolved) {
						set((state) => ({ packageUpdateStates: { ...state.packageUpdateStates, [key]: previous } }));
						useRemoteConnectionStore.getState().setOpen(true, environment);
						return undefined;
					}
					const installed = await api.listConfiguredPackages({ sessionId: sessionId ?? undefined });
					const actual = installed.find(
						(pkg) => pkg.source === target.source && pkg.scope === target.scope,
					)?.installedVersion;
					if (!isConnected() || !actual || !isExactPackageVersion(actual))
						throw new Error("The actual installation could not be confirmed before retrying.");
					if (!isNewerVersion(target.targetVersion, actual))
						reconciled = { status: "skipped", from: actual, to: actual };
				}
				const result: PackageUpdateResult =
					reconciled ??
					(isConnected()
						? await api.updatePackage({ ...target, ...(sessionId ? { sessionId } : {}) })
						: { status: "failed", stage: "context", error: "The original SSH connection is unavailable." });
				set((state) => ({
					packageUpdateStates: { ...state.packageUpdateStates, [key]: { status: "finished", result } },
				}));
				return result;
			} catch (error) {
				set((state) => ({
					packageUpdateStates: {
						...state.packageUpdateStates,
						[key]: { status: "unknown", error: error instanceof Error ? error.message : String(error) },
					},
				}));
				return undefined;
			}
		};
		const refreshUpdatedPackages = async (
			context: ReturnType<typeof captureUpdateContext>,
			includesUser: boolean,
		): Promise<void> => {
			const { projectContext, isConnected } = context;
			const sessionId = get().configuredSessionId;
			const displayedProject = packageProjectContext(sessionId, useSessionsStore.getState().sessions);
			// Shared user installations also affect the newly displayed project; project-only results do not.
			if (!isConnected() || (!includesUser && displayedProject !== projectContext)) return;
			await get().refreshConfiguredPackages(sessionId);
			if (isConnected() && get().configuredSessionId === sessionId)
				await getSettingsStore(environment).getState().refreshAfterMutation("packages", sessionId);
		};

		return {
			extensionsTab: "browse",
			catalogQuery: "",
			catalogType: "",
			catalogPackages: [],
			catalogTotal: 0,
			catalogPage: 0,
			catalogLoading: false,
			catalogLoadingMore: false,
			catalogError: null,
			catalogSeq: 0,
			installingNames: {},
			installErrors: {},
			removingSources: {},
			removeErrors: {},
			configuredPackages: null,
			configuredSessionId: null,
			packageUpdates: {},
			packageUpdateStates: {},
			updatingBatch: false,

			setExtensionsTab: (extensionsTab) => set({ extensionsTab }),

			setCatalogQuery: (catalogQuery) => {
				set({ catalogQuery });
				scheduleCatalogSearch();
			},

			setCatalogType: (catalogType) => {
				set({ catalogType });
				scheduleCatalogSearch();
			},

			searchCatalog: async (append = false) => {
				const { catalogQuery, catalogType, catalogPage, catalogSeq } = get();
				const page = append ? catalogPage + 1 : 1;
				const seq = catalogSeq + 1;
				set(
					append
						? { catalogSeq: seq, catalogLoadingMore: true, catalogError: null }
						: { catalogSeq: seq, catalogLoading: true, catalogError: null },
				);
				try {
					const result = await getExecutionApi(environment).searchCatalog({
						query: catalogQuery,
						type: catalogType,
						page,
					});
					if (get().catalogSeq !== seq) return; // 已有更新的搜索，丢弃陈旧响应
					set((state) => ({
						catalogPackages: append ? [...state.catalogPackages, ...result.packages] : result.packages,
						catalogTotal: result.total,
						catalogPage: result.page,
						catalogLoading: false,
						catalogLoadingMore: false,
					}));
				} catch (error) {
					if (get().catalogSeq !== seq) return;
					set({
						catalogLoading: false,
						catalogLoadingMore: false,
						catalogError: error instanceof Error ? error.message : String(error),
					});
				}
			},

			installCatalogPackage: async (name) => {
				set((state) => {
					const installErrors = { ...state.installErrors };
					delete installErrors[name];
					return { installingNames: { ...state.installingNames, [name]: true }, installErrors };
				});
				try {
					await getExecutionApi(environment).installPackage({ name });
					await get().refreshConfiguredPackages();
					if (get().extensionsTab === "loaded") void get().checkUpdates();
					// backend reload后刷新模型域与已加载资源，不读取general/LAN。
					void getSettingsStore(environment).getState().refreshAfterMutation("packages");
				} catch (error) {
					set((state) => ({
						installErrors: {
							...state.installErrors,
							[name]: error instanceof Error ? error.message : String(error),
						},
					}));
				} finally {
					set((state) => {
						const installingNames = { ...state.installingNames };
						delete installingNames[name];
						return { installingNames };
					});
				}
			},

			refreshConfiguredPackages: async (sessionId = get().configuredSessionId) => {
				const seq = ++configuredSeq;
				if (get().configuredSessionId !== sessionId) {
					set({ configuredSessionId: sessionId, configuredPackages: null });
				}
				try {
					const configured = await getExecutionApi(environment).listConfiguredPackages({
						sessionId: sessionId ?? undefined,
					});
					if (seq !== configuredSeq) return;
					set({ configuredPackages: configured });
				} catch {
					// 离线保留最后可信的本地版本；不把读取失败视作已卸载。
				}
			},

			removeConfiguredPackage: async (source, scope) => {
				const sessionId = get().configuredSessionId;
				const projectContext = packageProjectContext(sessionId, useSessionsStore.getState().sessions);
				const key = packageUpdateKey({ source, scope }, projectContext);
				if (isPackageUpdatePending(get().packageUpdateStates[key]) || get().removingSources[key]) return;
				set((state) => {
					const removeErrors = { ...state.removeErrors };
					delete removeErrors[key];
					return { removingSources: { ...state.removingSources, [key]: true }, removeErrors };
				});
				try {
					await getExecutionApi(environment).removePackage({
						source,
						scope,
						sessionId: sessionId ?? undefined,
					});
					await get().refreshConfiguredPackages();
					if (get().extensionsTab === "loaded") void get().checkUpdates();
					// backend reload后刷新模型域与已加载资源，不读取general/LAN。
					void getSettingsStore(environment).getState().refreshAfterMutation("packages");
				} catch (error) {
					set((state) => ({
						removeErrors: {
							...state.removeErrors,
							[key]: error instanceof Error ? error.message : String(error),
						},
					}));
				} finally {
					set((state) => {
						const removingSources = { ...state.removingSources };
						delete removingSources[key];
						return { removingSources };
					});
				}
			},
			updateConfiguredPackage: async (source, scope, targetVersion) => {
				const context = captureUpdateContext();
				const key = packageUpdateKey({ source, scope }, context.projectContext);
				if (
					get().updatingBatch ||
					isPackageUpdatePending(get().packageUpdateStates[key]) ||
					get().removingSources[key]
				)
					return;
				const result = await performUpdate({ source, scope, targetVersion }, context);
				if (result?.status !== "failed" || result.stage !== "context")
					await refreshUpdatedPackages(context, scope === "user");
			},
			updatePackages: async (targets) => {
				if (get().updatingBatch) return;
				const context = captureUpdateContext();
				const { projectContext, isConnected } = context;
				const previousStates = get().packageUpdateStates;
				const snapshot = [
					...new Map(
						targets.map((target) => [packageUpdateKey(target, projectContext), { ...target }]),
					).values(),
				].filter((target) => {
					const key = packageUpdateKey(target, projectContext);
					return !isPackageUpdatePending(get().packageUpdateStates[key]) && !get().removingSources[key];
				});
				if (!snapshot.length) return;
				set((state) => ({
					updatingBatch: true,
					packageUpdateStates: {
						...state.packageUpdateStates,
						...Object.fromEntries(
							snapshot.map((target) => [
								packageUpdateKey(target, projectContext),
								{ status: "waiting" as const },
							]),
						),
					},
				}));
				let stopped: "interrupted" | "failed" | undefined;
				let invalidContext = false;
				try {
					for (const target of snapshot) {
						if (!isConnected()) stopped = "interrupted";
						if (stopped) {
							const reason = stopped;
							const key = packageUpdateKey(target, projectContext);
							const previous = previousStates[key];
							set((state) => ({
								packageUpdateStates: {
									...state.packageUpdateStates,
									// An unsubmitted retry must not erase the unresolved original write.
									[key]: previous?.status === "unknown" ? previous : { status: "not-run", reason },
								},
							}));
							continue;
						}
						const result = await performUpdate(
							target,
							context,
							previousStates[packageUpdateKey(target, projectContext)],
						);
						invalidContext = result?.status === "failed" && result.stage === "context";
						if (!result) stopped = "interrupted";
						else if (
							result.status === "unchanged" ||
							(result.status === "failed" && result.stage !== "before-install")
						)
							stopped = "failed";
					}
					if (!invalidContext)
						await refreshUpdatedPackages(
							context,
							snapshot.some((target) => target.scope === "user"),
						);
				} finally {
					set({ updatingBatch: false });
				}
			},

			checkUpdates: async () => {
				const names = [
					...new Set(
						(get().configuredPackages ?? []).flatMap((p) => {
							const name = npmSourceToPackageName(p.source);
							return name ? [name] : [];
						}),
					),
				].filter((name) => {
					const updates = get().packageUpdates;
					const cached = Object.hasOwn(updates, name) ? updates[name] : undefined;
					return !cached || Date.now() - cached.checkedAt >= 5 * 60_000;
				});
				if (!names.length) return;
				if (updatesRequest) {
					const pending = updatesRequest;
					await pending.promise;
					// 同一批失败不立即重试；新项目或新安装的包接在当前请求之后查询。
					if (names.some((name) => !pending.names.includes(name))) await get().checkUpdates();
					return;
				}
				const request = Promise.resolve().then(async () => {
					try {
						const list = await getExecutionApi(environment).checkPackageUpdates({ names });
						const checkedAt = Date.now();
						const entries = list
							.filter((p) => p.latest)
							.map((p) => [p.name, { latest: p.latest, checkedAt }]);
						if (entries.length)
							set((s) => ({ packageUpdates: { ...s.packageUpdates, ...Object.fromEntries(entries) } }));
					} catch {
						// 查询失败不打断列表，下次进入面板时可重试。
					} finally {
						if (updatesRequest?.promise === request) updatesRequest = undefined;
					}
				});
				updatesRequest = { names, promise: request };
				return request;
			},
		};
	});
}

const stores = new Map<string, ReturnType<typeof createCatalogStore>>();
export function getCatalogStore(reference: EnvironmentRef = LOCAL_ENVIRONMENT) {
	const environment = environmentRef(reference);
	const key = environmentKey(environment);
	let store = stores.get(key);
	if (!store) {
		store = createCatalogStore(environment);
		stores.set(key, store);
	}
	return store;
}
const localStore = getCatalogStore();
export const useLocalCatalogStore = localStore;
function useBoundCatalogStore<T = CatalogStore>(selector?: (state: CatalogStore) => T): T {
	const store = getCatalogStore(useEnvironment());
	return useStore(store, selector ?? ((state) => state as unknown as T));
}
// Static access is the local compatibility entry. Environment operations use getCatalogStore(ref).
export const useCatalogStore = Object.assign(useBoundCatalogStore, localStore);
