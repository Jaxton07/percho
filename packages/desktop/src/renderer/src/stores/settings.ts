import type {
	AudioFeature,
	CustomProviderInput,
	CustomProviderUpdateInput,
	LanStatus,
	LoadedExtension,
	LoadedSkill,
	ModelPrefs,
	ProviderInfo,
	ProviderTestResult,
	ResourceDiagnosticInfo,
	SubagentInfo,
	UpstreamModelsInput,
	UpstreamModelsResult,
} from "@percho/shared";
import {
	type EnvironmentRef,
	environmentEntityRef,
	environmentKey,
	environmentRef,
	LOCAL_ENVIRONMENT,
	sameEnvironment,
	withModelHidden,
	withModelsHidden,
	withProviderModelsHidden,
} from "@percho/shared";
import { create, useStore } from "zustand";
import { getPi } from "../api";
import { getExecutionApi } from "../environment-api";
import { useEnvironment } from "../environment-context";
import { isRemoteWriteUncertain } from "../lib/remote-operation-feedback";
import { environmentPauseReason, sessionBaselineToken } from "./session-event-boundary";
import { useSessionsStore } from "./sessions";
import { pushToast } from "./toasts";

export type SettingsCategory =
	| "general"
	| "audio"
	| "appearance"
	| "memory"
	| "archived"
	| "models"
	| "skills"
	| "mcp"
	| "extensions"
	| "remote"
	| "lan"
	| "about"
	// 插件自带设置页分类（settings.panel 贡献动态拼接，id = plugin:<pluginName>:<contributionId>）
	| `plugin:${string}`;

interface RemoteManagementIntent {
	readonly visit: number;
	readonly target: EnvironmentRef | null;
}

type SkillMutation = { sessionId: string; name: string } & (
	| { state: "saving" | "unknown" | "verified" }
	| { state: "saved"; pending: string[]; failed: number }
	| { state: "rejected"; detail: string }
);

interface SettingsStore {
	open: boolean;
	audioOrigin: AudioFeature | null;
	remoteManagement: RemoteManagementIntent | null;
	openRemoteManagement: (target?: EnvironmentRef) => void;
	/** 当前设置分类（/settings 命令可定位到指定面板） */
	category: SettingsCategory;
	providers: ProviderInfo[];
	modelDiagnostic: string | null;
	/** 目录写入后的刷新世代，供只读提醒丢弃写入前的结果。 */
	catalogMutationVersion: number;
	invalidateConnection: () => void;
	checkModelCatalog: () => Promise<{ providers: ProviderInfo[]; diagnostic: string | null } | null>;
	/** 用户级模型可见性与子代理模型覆盖（null = 未加载） */
	modelPrefs: ModelPrefs | null;
	subagents: SubagentInfo[];
	loading: boolean;
	/** 联网刷新模型目录进行中（默认刷新只走本地，见 refreshProvidersFromNetwork） */
	refreshing: boolean;
	/** 内置权限门控已被手改 permissions.json 关闭（逃生舱态；null = 未加载，false 不禁用 chip） */
	permissionGateOff: boolean | null;
	/** channel-watch 跨会话频道唤醒开关（null = 未加载） */
	channelWatchEnabled: boolean | null;
	codemodeEnabled: boolean | null;
	codemodeOnly: boolean | null;
	codemodeSaving: boolean;
	/** 局域网观察服务运行状态（null = 未加载）。 */
	lanStatus: LanStatus | null;
	lanSaving: boolean;
	/** 当前目标会话的 Skills 管理清单，包含已停用条目。 */
	skills: LoadedSkill[] | null;
	skillSessionId: string | null;
	skillDiagnostics: ResourceDiagnosticInfo[];
	skillLoading: boolean;
	skillReadError: string | null;
	skillMutations: ReadonlyMap<string, SkillMutation>;
	skillCommandVersion: number;
	finishSkillRefresh: (sessionId: string, failed: boolean) => void;
	loadSkills: (sessionId: string) => Promise<void>;
	setSkillEnabled: (sessionId: string, skillId: string, enabled: boolean) => Promise<void>;
	/** 当前活跃会话已加载的扩展（null = 未加载/无会话） */
	extensions: LoadedExtension[] | null;
	extensionErrors: { path: string; error: string; level: "error" | "info" }[];
	/** providerId → 测试结果（"testing" 表示进行中） */
	testResults: Record<string, ProviderTestResult | "testing">;
	error: string | null;
	setOpen: (open: boolean) => void;
	/** 打开并（可选）定位到指定分类 */
	openWith: (category?: SettingsCategory, audioOrigin?: AudioFeature) => void;
	setCategory: (category: SettingsCategory) => void;
	refresh: () => Promise<void>;
	loadPermissionGate: () => Promise<void>;
	refreshAfterMutation: (domain: "provider" | "packages", sessionId?: string | null) => Promise<void>;
	/** 从 pi.dev 联网拉取最新模型目录（绕过新鲜度窗口；成功后同步模型选择器数据） */
	refreshProvidersFromNetwork: () => Promise<void>;
	saveKey: (providerId: string, key: string) => Promise<void>;
	removeCredential: (providerId: string) => Promise<void>;
	addCustom: (input: CustomProviderInput) => Promise<void>;
	listUpstreamModels: (input: UpstreamModelsInput) => Promise<UpstreamModelsResult>;
	updateCustom: (input: CustomProviderUpdateInput) => Promise<void>;
	removeCustom: (providerId: string) => Promise<void>;
	/** 内置 provider 的可选 baseUrl 覆写（留空 = 清除覆写回官方） */
	setProviderBaseUrl: (providerId: string, baseUrl: string, apiKey?: string) => Promise<void>;
	test: (providerId: string) => Promise<void>;
	loadModelPrefs: () => Promise<void>;
	setModelDisplayOrder: (provider: string, modelIds: string[]) => Promise<void>;
	setPinnedModels: (modelKeys: string[]) => Promise<void>;
	setProviderDisplayOrder: (providerIds: string[]) => Promise<void>;
	setModelHidden: (provider: string, modelId: string, hidden: boolean) => Promise<void>;
	setModelsHidden: (provider: string, modelIds: string[], hidden: boolean) => Promise<void>;
	setProviderModelsHidden: (provider: string, hidden: boolean) => Promise<void>;
	setSubagentModel: (agent: string, modelRef: string | null) => Promise<void>;
	/** 逐代理思考深度覆盖；null = 跟随 agent 定义 */
	setSubagentThinking: (agent: string, level: string | null) => Promise<void>;
	/** 内置 subagent 执行器优先（新会话生效） */
	setSubagentPreferBuiltin: (enabled: boolean) => Promise<void>;
	setChannelWatchEnabled: (enabled: boolean) => Promise<void>;
	setCodemodeEnabled: (enabled: boolean) => Promise<void>;
	setCodemodeOnly: (only: boolean) => Promise<void>;
	refreshLanStatus: () => Promise<void>;
	setLanEnabled: (enabled: boolean) => Promise<void>;
	setLanRemoteControl: (enabled: boolean) => Promise<void>;
}

/** 目录请求来源（产出快照的那次请求；仅用于诊断与断言） */
type CatalogSource = "local" | "network" | "mutation";

/** 目录及其 SDK 告警共用发布仲裁；子代理清单独立发布。 */
interface CatalogPayload {
	providers: ProviderInfo[];
	modelDiagnostic: string | null;
	sessionTokens: Map<string, number | undefined>;
	source?: CatalogSource;
}

/** Electron `invoke` 的失败信息带前缀（`Error invoking remote method '<channel>': Error: `），
 *  剥掉它只留后端原文 —— 表单校验提示（provider ID 非法 / 旧 provider 已改名 等）才读得懂 */
function errorMessage(error: unknown): string {
	const raw = error instanceof Error ? error.message : String(error);
	return raw.replace(/^Error invoking remote method '[^']*':\s*(?:Error:\s*)?/, "");
}

/**
 * 模型目录（providers）请求协调器（spec D3；机制与反例见 `.local/agent-work/probe/phase0-design.md` §2）。
 *
 * 三条**独立**仲裁，别合并：
 * - **发布**：请求开始领全局号 `token`，`token > publishedSeq`（后开始者赢）**且** 该读取发出后没有发生写盘
 *   （`epochAtStart === mutationEpoch`）才发布。后半条是「变更后的重读语义」的关键：写盘前发出的读取，
 *   无论多晚回、多成功都不能发布，否则刚删掉的 provider 会复活。
 * - **error**：只有结算时仍是全局最新号（`token === seq`）的请求写 —— 旧请求的成败不得覆盖新请求的结论。
 * - **spinner**：按类别（local=loading / network=refreshing）记在途号，只有该类别的**最新**请求有资格清。
 *   跨类别互不干扰（否则「本地在途 + 联网先结束」会让 loading 永久卡住）；同类别并发时（见下）旧请求也不清。
 *
 * 刻意**不采用**「失败也占位（已结算号水位）」的规则：那会让「首次打开面板 + 联网立刻失败」时本地读取被一并拒掉，
 * 面板空列表。代价是「同一写盘世代下，较老的成功读取可以兜底发布」。
 */
function createCatalogCoordinator(deps: {
	load: (kind: "local" | "network") => Promise<CatalogPayload>;
	publish: (payload: CatalogPayload) => void;
	setFlags: (flags: { loading?: boolean; refreshing?: boolean; error?: string | null }) => void;
}) {
	type Kind = "local" | "network";
	/** `token` = 该次请求的全局号：多个入口 await 同一个在途请求时，调用方靠它去重「每个有效发布只做一次副作用」 */
	type Result = { published: boolean; token: number; connection: number };
	let seq = 0;
	let publishedSeq = 0;
	const kindSeq: Record<Kind, number> = { local: 0, network: 0 };
	let mutationEpoch = 0;
	let localInFlight: { epoch: number; promise: Promise<Result> } | null = null;
	let networkInFlight: Promise<Result> | null = null;
	let connectionEpoch = 0;

	const setSpinner = (kind: Kind, on: boolean) =>
		deps.setFlags(kind === "network" ? { refreshing: on } : { loading: on });

	const run = async (kind: Kind, source: CatalogSource): Promise<Result> => {
		const token = ++seq;
		const kindToken = ++kindSeq[kind];
		const epochAtStart = mutationEpoch;
		const connectionAtStart = connectionEpoch;
		setSpinner(kind, true);
		deps.setFlags({ error: null }); // 新请求开始即清旧错误（结论由最新请求负责）
		try {
			const payload = await deps.load(kind);
			if (token > publishedSeq && epochAtStart === mutationEpoch && connectionAtStart === connectionEpoch) {
				publishedSeq = token;
				deps.publish({ ...payload, source });
				return { published: true, token, connection: connectionAtStart };
			}
			// 否则丢弃：要么已有更晚发出的结果落地，要么本快照可能早于某次写盘（不能复活旧数据）
			return { published: false, token, connection: connectionAtStart };
		} catch (error) {
			// 失败不发布：保留最后一次成功发布的快照（可能已过期），由 error 提示用户重试
			if (token === seq) deps.setFlags({ error: errorMessage(error) });
			return { published: false, token, connection: connectionAtStart };
		} finally {
			if (kindToken === kindSeq[kind]) setSpinner(kind, false);
		}
	};

	const startLocal = (source: CatalogSource): Promise<Result> => {
		const promise = run("local", source).finally(() => {
			if (localInFlight && localInFlight.promise === promise) localInFlight = null;
		});
		localInFlight = { epoch: mutationEpoch, promise };
		return promise;
	};

	return {
		connectionVersion: () => connectionEpoch,
		/** 连接变化使所有旧读取及其错误、加载状态和后续副作用失效。 */
		invalidateConnection(): void {
			connectionEpoch++;
			seq++;
			kindSeq.local++;
			kindSeq.network++;
			localInFlight = null;
			networkInFlight = null;
			deps.setFlags({ loading: false, refreshing: false });
		},
		/** 面板加载 / 分类切换：同一写盘世代下的在途读取可复用（single-flight） */
		refreshLocal(): Promise<Result> {
			const current = localInFlight;
			if (current && current.epoch === mutationEpoch) return current.promise;
			return startLocal("local");
		},
		/**
		 * 写盘成功后调用（**必须**读到写盘后的状态）：推进写盘世代 ⇒ 写盘前发出的读取一律不复用，
		 * 一定新发一次读取。调用方须保证此刻写盘 IPC 已 resolve（后端各变更最后一步 `refreshLocalModels()`
		 * 在 resolve 之前完成，见 `backend/src/settings/settings.ts`）。
		 */
		refreshAfterMutation(): Promise<Result> {
			mutationEpoch += 1;
			return startLocal("mutation");
		},
		/** 联网刷新（自动入口 + 手动入口共用，single-flight） */
		refreshNetwork(): Promise<Result> {
			if (networkInFlight) return networkInFlight;
			const promise = run("network", "network").finally(() => {
				if (networkInFlight === promise) networkInFlight = null;
			});
			networkInFlight = promise;
			return promise;
		},
	};
}

function createSettingsStore(environment: EnvironmentRef) {
	return create<SettingsStore>((set, get) => {
		// modelPrefs 的单写者：已确认底座 + 未完成操作重放；读与所有偏好 IPC 共用串行尾链。
		let confirmedPrefs: ModelPrefs | null = null;
		let prefsTail: Promise<void> = Promise.resolve();
		type PrefOperation = { apply: (prefs: ModelPrefs) => ModelPrefs };
		let pendingPrefs: PrefOperation[] = [];
		const publishPrefs = () => {
			const base = confirmedPrefs ?? { hiddenModels: {}, subagentModels: {} };
			set({
				modelPrefs: pendingPrefs.length
					? pendingPrefs.reduce((prefs, op) => op.apply(prefs), base)
					: confirmedPrefs,
			});
		};
		const enqueuePrefs = <T>(operation: () => Promise<T>): Promise<T> => {
			const result = prefsTail.then(operation);
			prefsTail = result.then(
				() => {},
				() => {},
			);
			return result;
		};
		const readPrefs = () =>
			enqueuePrefs(async () => {
				confirmedPrefs = await getExecutionApi(environment).getModelPrefs();
				publishPrefs();
			});
		const changePrefs = (
			apply: PrefOperation["apply"],
			commit: () => Promise<ModelPrefs>,
			refreshModels = false,
		): Promise<void> => {
			if (!pendingPrefs.length) confirmedPrefs = get().modelPrefs;
			// 先验证本次投影；非法输入不得留下永远不会发送的 pending 操作。
			apply(get().modelPrefs ?? { hiddenModels: {}, subagentModels: {} });
			const op = { apply };
			pendingPrefs.push(op);
			const result = enqueuePrefs(async () => {
				let succeeded = false;
				try {
					confirmedPrefs = await commit();
					succeeded = true;
				} catch (error) {
					pendingPrefs = pendingPrefs.filter((pending) => pending !== op);
					publishPrefs();
					// 队列仍被当前操作占住；后继 IPC 未发送，重读不会返回过期的后继快照。
					try {
						confirmedPrefs = await getExecutionApi(environment).getModelPrefs();
					} catch {
						/* 保留最后确认值 */
					}
					set({ error: errorMessage(error) });
				} finally {
					pendingPrefs = pendingPrefs.filter((pending) => pending !== op);
					publishPrefs();
				}
				if (succeeded && refreshModels) await useSessionsStore.getState().loadModels(environment);
			});
			// 先排队再通知订阅者：同步订阅里发起新动作时仍保留原始调用顺序。
			publishPrefs();
			return result;
		};

		/** 变更后刷新 provider 列表与模型选择器数据（目录重读必须推进写盘世代，见协调器 `refreshAfterMutation`） */
		const afterMutation = () => get().refreshAfterMutation("provider");

		/** 上一次触发过「选择器刷新」的目录请求号（同一在途请求的多个入口只刷一次） */
		let selectorRefreshToken = 0;

		/** 目录（providers）走协调器：谁多发谁发、谁后开始谁赢，都在里面仲裁 */
		const coordinator = createCatalogCoordinator({
			load: async (kind) => {
				const sessionTokens = new Map(
					useSessionsStore
						.getState()
						.sessions.map((meta) => [meta.sessionId, sessionBaselineToken(meta.sessionId)]),
				);
				const api = getExecutionApi(environment);
				const providers = await api.listProviders(
					kind === "network" ? { options: { forceNetwork: true } } : {},
				);
				return { providers, modelDiagnostic: await api.getModelDiagnostics(), sessionTokens };
			},
			publish: ({ providers, modelDiagnostic, sessionTokens }) => {
				set({ providers, modelDiagnostic });
				// 重开或新基线已替换的会话保留自己的诊断，不能被迟到的目录结果覆盖。
				useSessionsStore.getState().setModelDiagnostic(environment, modelDiagnostic, sessionTokens);
			},
			setFlags: (flags) => set(flags),
		});

		/**
		 * 子代理清单：**独立于目录请求**的轻量发布路径（review R3）。
		 * - network 请求根本不返回子代理清单 ⇒ 联网成功没有理由淘汰本地清单；
		 * - 只接受「最新一次子代理读取」的结果（自己的序号，乱序不回灌旧清单）；
		 * - 读失败只发 toast，既不挡目录发布，也不去抢目录的 `error` 字段。
		 */
		let subagentsSeq = 0;
		const loadSubagents = async (): Promise<void> => {
			const token = ++subagentsSeq;
			try {
				const subagents = await getExecutionApi(environment).listSubagents();
				if (token === subagentsSeq) set({ subagents });
			} catch (error) {
				pushToast("warning", "toast.subagentsLoadFailed", errorMessage(error));
			}
		};

		let skillReadSeq = 0;
		let skillConnectionVersion = 0;
		const isActive = (sessionId: string) => useSessionsStore.getState().activeSessionId === sessionId;
		let resourceRead: { sessionId: string; token: number; work: Promise<void>; toast: boolean } | undefined;
		const loadLoadedResources = async (expectedSessionId?: string | null, toast = true): Promise<void> => {
			const sessionId = useSessionsStore.getState().activeSessionId;
			if (expectedSessionId !== undefined && expectedSessionId !== sessionId) return;
			if (!sessionId || !sameEnvironment(environmentEntityRef(sessionId).environment, environment)) {
				++skillReadSeq;
				set({
					skills: null,
					skillSessionId: null,
					skillDiagnostics: [],
					skillReadError: null,
					skillLoading: false,
					extensions: null,
					extensionErrors: [],
				});
				return;
			}
			if (resourceRead?.sessionId === sessionId && resourceRead.token === skillReadSeq) {
				resourceRead.toast ||= toast;
				return resourceRead.work;
			}
			const token = ++skillReadSeq;
			const current = () => token === skillReadSeq && isActive(sessionId);
			const work = Promise.resolve().then(async () => {
				try {
					const resources = await getExecutionApi(environment).getLoadedResources({ sessionId });
					if (!current()) return;
					set((state) => {
						const skillMutations = new Map(state.skillMutations);
						let verified = false;
						for (const { id } of resources.skills) {
							if (!id) continue;
							const mutation = skillMutations.get(id);
							if (mutation?.state !== "unknown") continue;
							verified = true;
							skillMutations.set(id, { ...mutation, sessionId, state: "verified" });
						}
						return {
							skills: resources.skills,
							skillDiagnostics: resources.skillDiagnostics,
							extensions: resources.extensions,
							extensionErrors: resources.extensionErrors,
							skillMutations,
							skillLoading: false,
							skillCommandVersion: state.skillCommandVersion + Number(verified),
						};
					});
				} catch (error) {
					if (!current()) return;
					const detail = errorMessage(error);
					set({ skillLoading: false, skillReadError: detail });
					if (resourceRead?.toast) pushToast("warning", "toast.loadedResourcesFailed", detail);
				} finally {
					if (resourceRead?.token === token) resourceRead = undefined;
				}
			});
			resourceRead = { sessionId, token, work, toast };
			set((state) => ({
				skillSessionId: sessionId,
				skillLoading: true,
				skillReadError: null,
				...(state.skillSessionId === sessionId ? {} : { skills: null, skillDiagnostics: [] }),
			}));
			return work;
		};
		const loadSkills = (sessionId: string) => loadLoadedResources(sessionId, false);
		const setSkillEnabled: SettingsStore["setSkillEnabled"] = async (sessionId, skillId, enabled) => {
			const current = get();
			const skill = current.skills?.find((item) => item.id === skillId);
			const previous = current.skillMutations.get(skillId);
			if (
				!isActive(sessionId) ||
				current.skillSessionId !== sessionId ||
				!skill ||
				current.skillLoading ||
				current.skillReadError ||
				previous?.state === "saving" ||
				previous?.state === "unknown"
			)
				return;
			const connection = skillConnectionVersion;
			const identity = { sessionId, name: skill.name };
			const publish = (mutation: SkillMutation) =>
				set((state) => ({
					skillMutations: new Map(state.skillMutations).set(skillId, mutation),
				}));
			publish({ ...identity, state: "saving" });
			try {
				const result = await getExecutionApi(environment).setSkillEnabled({ sessionId, skillId, enabled });
				const committed = result.skills.find((item) => item.id === skillId);
				const restartRead = get().skillLoading;
				++skillReadSeq; // No read issued before this acknowledgement may restore the old value.
				set((state) => ({
					skillMutations: new Map(state.skillMutations).set(skillId, {
						...identity,
						state: "saved",
						pending: result.pending,
						failed: result.failed.length,
					}),
					skillLoading: false,
					skillCommandVersion: state.skillCommandVersion + 1,
					...(isActive(sessionId) &&
					state.skillSessionId === sessionId &&
					connection === skillConnectionVersion &&
					committed
						? { skills: state.skills?.map((item) => (item.id === skillId ? committed : item)) ?? null }
						: {}),
				}));
				const active = useSessionsStore.getState().activeSessionId;
				if (
					active &&
					get().skillSessionId === active &&
					!environmentPauseReason(environment) &&
					(restartRead || active !== sessionId || connection !== skillConnectionVersion || !committed)
				) {
					void loadSkills(active);
				}
			} catch (error) {
				const detail = errorMessage(error);
				const unknown = environment.kind === "ssh" && isRemoteWriteUncertain(error);
				publish(unknown ? { ...identity, state: "unknown" } : { ...identity, state: "rejected", detail });
				if (unknown) {
					const restartRead = get().skillLoading;
					++skillReadSeq; // A read started before the lost response is not verification.
					set((state) => ({ skillLoading: false, skillCommandVersion: state.skillCommandVersion + 1 }));
					const active = useSessionsStore.getState().activeSessionId;
					if (
						active &&
						get().skillSessionId === active &&
						(restartRead || connection !== skillConnectionVersion) &&
						!environmentPauseReason(environment)
					) {
						void loadSkills(active);
					}
				}
			}
		};

		/**
		 * 面板数据装载。目录（providers/subagents）经协调器仲裁（loading/error/发布都在里面）；
		 * 其余本地配置/偏好/资源各自独立发布 —— 不得因为目录请求被拒而丢字段。
		 */
		let permissionFlight: Promise<void> | null = null;
		let codemodeRevision = 0;
		let lanRevision = 0;
		const saveLan = async (write: () => Promise<LanStatus>): Promise<void> => {
			const revision = ++lanRevision;
			set({ lanSaving: true });
			try {
				const lanStatus = await write();
				if (revision === lanRevision) set({ lanStatus, lanSaving: false });
			} catch (error) {
				if (revision === lanRevision) set({ lanSaving: false, error: errorMessage(error) });
			}
		};
		const loadPermissionGate = (): Promise<void> => {
			if (permissionFlight) return permissionFlight;
			const work = getExecutionApi(environment)
				.getPermissionConfig()
				.then((permission) => {
					set({ permissionGateOff: !permission.enabled });
				})
				.catch(() => {})
				.finally(() => {
					if (permissionFlight === work) permissionFlight = null;
				});
			permissionFlight = work;
			return work;
		};
		const loadGeneral = (): void => {
			const revision = ++codemodeRevision;
			void getExecutionApi(environment)
				.getCodemodeConfig()
				.then((config) => {
					if (revision === codemodeRevision && !get().codemodeSaving)
						set({ codemodeEnabled: config.enabled, codemodeOnly: config.only === true });
				})
				.catch((error) => {
					if (revision === codemodeRevision) set({ error: errorMessage(error) });
				});
			void getExecutionApi(environment)
				.getChannelWatchConfig()
				.then((cw) => set({ channelWatchEnabled: cw.enabled }))
				.catch(() => {});
		};
		const loadModelsData = async (mode: "local" | "mutation"): Promise<void> => {
			await Promise.all([
				readPrefs().catch((error) => pushToast("warning", "toast.modelPrefsLoadFailed", errorMessage(error))),
				mode === "mutation" ? coordinator.refreshAfterMutation() : coordinator.refreshLocal(),
				loadSubagents(),
			]);
		};
		const loadPanel = (category: SettingsCategory): void => {
			switch (category) {
				case "general":
					loadGeneral();
					break;
				case "models":
					void loadModelsData("local");
					break;
				case "skills":
					if (!environmentPauseReason(environment)) void loadLoadedResources(undefined, false);
					break;
				case "extensions":
					void loadLoadedResources();
					break;
				case "lan":
					void get().refreshLanStatus();
					break;
				case "remote":
				case "memory":
				case "audio":
				case "appearance":
				case "mcp":
				case "about":
					break;
				default:
					void get().refresh();
			}
		};
		const loadFullData = async (): Promise<void> => {
			// 权限门控配置是本地文件读，独立加载，不被 provider 列表阻塞
			// （仅派生 enabled=false 逃生舱态供 chip 禁用提示；开关 UI 已撒，spec permission-mode D7）
			void loadPermissionGate();
			loadGeneral();
			// Full-refresh's historical silent LAN read must not take over the catalog error field.
			void getPi()
				.lanGetStatus()
				.then((lanStatus) => set({ lanStatus }))
				.catch(() => {});
			await loadModelsData("local");
			// 已加载资源：顺序排在目录之后（沿用改造前顺序）；目录失败也照取
			await loadLoadedResources();
		};

		let remoteVisit = 0;
		const remoteIntent = (target: EnvironmentRef | null) => ({ target, visit: ++remoteVisit });
		const showPanel = (
			category: SettingsCategory,
			target: EnvironmentRef | null = null,
			audioOrigin?: AudioFeature,
		) => {
			const previous = get();
			set({
				category,
				open: true,
				audioOrigin: category === "audio" ? (audioOrigin ?? null) : null,
				remoteManagement: category === "remote" ? remoteIntent(target) : null,
				testResults: {},
				error: null,
			});
			if (!previous.open) void loadPermissionGate();
			if (!previous.open || previous.category !== category) loadPanel(category);
		};

		return {
			open: false,
			category: "general",
			audioOrigin: null,
			remoteManagement: null,
			openRemoteManagement: (target) => showPanel("remote", target),
			providers: [],
			modelPrefs: null,
			modelDiagnostic: null,
			catalogMutationVersion: 0,
			invalidateConnection: () => {
				coordinator.invalidateConnection();
				++skillConnectionVersion;
				++skillReadSeq;
				set((state) => ({ skillLoading: false, skillCommandVersion: state.skillCommandVersion + 1 }));
			},
			checkModelCatalog: async () => {
				const result = await coordinator.refreshLocal();
				if (!result.published) return null;
				const { providers, modelDiagnostic } = get();
				return { providers, diagnostic: modelDiagnostic };
			},
			subagents: [],
			loading: false,
			refreshing: false,
			permissionGateOff: null,
			channelWatchEnabled: null,
			codemodeEnabled: null,
			codemodeOnly: null,
			codemodeSaving: false,
			lanStatus: null,
			lanSaving: false,
			skills: null,
			skillSessionId: null,
			skillDiagnostics: [],
			skillLoading: false,
			skillReadError: null,
			skillMutations: new Map(),
			skillCommandVersion: 0,
			finishSkillRefresh: (sessionId, failed) =>
				set((state) => {
					const skillMutations = new Map(state.skillMutations);
					for (const [id, mutation] of skillMutations) {
						if (mutation.state !== "saved" || !mutation.pending.includes(sessionId)) continue;
						skillMutations.set(id, {
							...mutation,
							pending: mutation.pending.filter((value) => value !== sessionId),
							failed: mutation.failed + Number(failed),
						});
					}
					return { skillMutations, skillCommandVersion: state.skillCommandVersion + 1 };
				}),
			loadSkills,
			setSkillEnabled,
			extensions: null,
			extensionErrors: [],
			testResults: {},
			error: null,

			setOpen: (open) => {
				if (open && !get().open) {
					get().openWith();
					return;
				}
				set({
					open,
					audioOrigin: open ? get().audioOrigin : null,
					remoteManagement: open ? get().remoteManagement : null,
					testResults: {},
					error: null,
				});
			},

			openWith: (category = "general", audioOrigin) => showPanel(category, null, audioOrigin),

			setCategory: (category) => {
				if (get().category === category) return;
				set({
					category,
					audioOrigin: null,
					remoteManagement: category === "remote" ? remoteIntent(null) : null,
				});
				if (get().open) loadPanel(category);
			},
			loadPermissionGate,
			refreshAfterMutation: async (domain, sessionId) => {
				const connection = coordinator.connectionVersion();
				const work = loadModelsData("mutation");
				set((state) => ({ catalogMutationVersion: state.catalogMutationVersion + 1 }));
				await work;
				if (connection !== coordinator.connectionVersion()) return;
				if (
					domain === "packages" &&
					(sessionId === undefined || sessionId === useSessionsStore.getState().activeSessionId)
				) {
					++skillReadSeq;
					await loadLoadedResources(sessionId);
				}
				if (connection !== coordinator.connectionVersion()) return;
				await useSessionsStore.getState().loadModels(environment);
			},

			refresh: async () => {
				// 目录走协调器（loading/error/发布都受仲裁）；prefs/subagents/资源各自独立发布
				await loadFullData();
			},

			refreshProvidersFromNetwork: async () => {
				const { published, token, connection } = await coordinator.refreshNetwork();
				// runtime 已持有最新目录，本地刷新模型选择器数据即可；
				// 只有**真的发布了新目录**才刷新 Composer 的模型选择器（被拒的旧结果不触发副作用，见 spec D3）；
				// 同一在途请求被多个入口 await（进入分类自动 + 手动点击）时按请求号去重，只刷一次。
				if (!published || token === selectorRefreshToken || connection !== coordinator.connectionVersion())
					return;
				selectorRefreshToken = token;
				await useSessionsStore.getState().loadModels(environment);
			},

			setChannelWatchEnabled: async (enabled) => {
				const previous = get().channelWatchEnabled;
				set({ channelWatchEnabled: enabled });
				try {
					await getExecutionApi(environment).setChannelWatchEnabled({ enabled });
				} catch (error) {
					set({
						channelWatchEnabled: previous,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			},

			setCodemodeEnabled: async (enabled) => {
				if (get().codemodeSaving) return;
				++codemodeRevision;
				set({ codemodeSaving: true });
				try {
					await getExecutionApi(environment).setCodemodeEnabled({ enabled });
					set({ codemodeEnabled: enabled, error: null });
				} catch (error) {
					set({ error: errorMessage(error) });
				} finally {
					++codemodeRevision;
					set({ codemodeSaving: false });
				}
			},

			setCodemodeOnly: async (only) => {
				if (get().codemodeSaving) return;
				++codemodeRevision;
				set({ codemodeSaving: true });
				try {
					await getExecutionApi(environment).setCodemodeOnly({ only });
					set({ codemodeOnly: only, error: null });
				} catch (error) {
					set({ error: errorMessage(error) });
				} finally {
					++codemodeRevision;
					set({ codemodeSaving: false });
				}
			},

			refreshLanStatus: async () => {
				if (get().lanSaving) return;
				const revision = ++lanRevision;
				try {
					const lanStatus = await getPi().lanGetStatus();
					if (revision === lanRevision) set({ lanStatus });
				} catch (error) {
					if (revision === lanRevision) set({ error: errorMessage(error) });
				}
			},

			setLanEnabled: (enabled) => saveLan(() => getPi().lanSetEnabled({ enabled })),

			setLanRemoteControl: (enabled) => saveLan(() => getPi().lanSetRemoteControl({ enabled })),

			saveKey: async (providerId, key) => {
				try {
					await getExecutionApi(environment).saveApiKey({ providerId, key });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
				}
			},

			removeCredential: async (providerId) => {
				try {
					await getExecutionApi(environment).removeCredential({ providerId });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
				}
			},

			addCustom: async (input) => {
				try {
					await getExecutionApi(environment).addCustomProvider({ input });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
					throw error;
				}
			},

			updateCustom: async (input) => {
				try {
					await getExecutionApi(environment).updateCustomProvider({ input });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
					throw error;
				}
			},

			listUpstreamModels: (input) => getExecutionApi(environment).listUpstreamModels(input),
			removeCustom: async (providerId) => {
				try {
					await getExecutionApi(environment).removeCustomProvider({ providerId });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
				}
			},

			setProviderBaseUrl: async (providerId, baseUrl, apiKey) => {
				try {
					await getExecutionApi(environment).setProviderBaseUrl({ providerId, baseUrl, apiKey });
					await afterMutation();
				} catch (error) {
					set({ error: errorMessage(error) });
					throw error;
				}
			},

			loadModelPrefs: readPrefs,
			setModelDisplayOrder: (provider, modelIds) => {
				const ids = [...modelIds];
				return enqueuePrefs(async () => {
					confirmedPrefs = await getExecutionApi(environment).setModelDisplayOrder({
						provider,
						modelIds: ids,
					});
					publishPrefs();
				});
			},
			setPinnedModels: (modelKeys) => {
				const keys = [...modelKeys];
				return enqueuePrefs(async () => {
					confirmedPrefs = await getExecutionApi(environment).setPinnedModels({ modelKeys: keys });
					publishPrefs();
				});
			},
			setProviderDisplayOrder: (providerIds) => {
				const ids = [...providerIds];
				return enqueuePrefs(async () => {
					confirmedPrefs = await getExecutionApi(environment).setProviderDisplayOrder({
						providerIds: ids,
					});
					publishPrefs();
				});
			},

			setModelHidden: async (provider, modelId, hidden) =>
				changePrefs(
					(prefs) => withModelHidden(prefs, provider, modelId, hidden),
					() => getExecutionApi(environment).setModelHidden({ provider, modelId, hidden }),
					true,
				),

			setModelsHidden: async (provider, modelIds, hidden) => {
				const ids = [...modelIds]; // 固定点击时的意图，不受调用方后续数组修改影响
				return changePrefs(
					(prefs) => withModelsHidden(prefs, provider, ids, hidden),
					() => getExecutionApi(environment).setModelsHidden({ provider, modelIds: ids, hidden }),
					true,
				);
			},

			setProviderModelsHidden: async (provider, hidden) =>
				changePrefs(
					(prefs) => withProviderModelsHidden(prefs, provider, hidden),
					() => getExecutionApi(environment).setProviderModelsHidden({ provider, hidden }),
					true,
				),

			setSubagentModel: async (agent, modelRef) =>
				changePrefs(
					(prefs) => {
						const next = { ...prefs, subagentModels: { ...prefs.subagentModels } };
						if (modelRef) next.subagentModels[agent] = modelRef;
						else delete next.subagentModels[agent];
						return next;
					},
					() => getExecutionApi(environment).setSubagentModel({ agent, modelRef }),
				),

			setSubagentThinking: async (agent, level) =>
				changePrefs(
					(prefs) => {
						const thinking = { ...prefs.subagentThinking };
						const next: ModelPrefs = { ...prefs, subagentThinking: thinking };
						if (level) thinking[agent] = level;
						else delete thinking[agent];
						if (!Object.keys(thinking).length) delete next.subagentThinking;
						return next;
					},
					() => getExecutionApi(environment).setSubagentThinking({ agent, level }),
				),

			setSubagentPreferBuiltin: async (enabled) =>
				changePrefs(
					(prefs) => ({ ...prefs, subagentPreferBuiltin: enabled }),
					() => getExecutionApi(environment).setSubagentPreferBuiltin({ enabled }),
				),

			test: async (providerId) => {
				set((state) => ({ testResults: { ...state.testResults, [providerId]: "testing" } }));
				try {
					const result = await getExecutionApi(environment).testProvider({ providerId });
					set((state) => ({ testResults: { ...state.testResults, [providerId]: result } }));
				} catch (error) {
					set((state) => ({
						testResults: {
							...state.testResults,
							[providerId]: { ok: false, error: error instanceof Error ? error.message : String(error) },
						},
					}));
				}
			},
		};
	});
}

const stores = new Map<string, ReturnType<typeof createSettingsStore>>();

/** Connection changes only invalidate existing settings, without creating a store. */
export function invalidateRemoteSettings(environment: EnvironmentRef): void {
	if (environment.kind === "ssh") stores.get(environmentKey(environment))?.getState().invalidateConnection();
}

export function getSettingsStore(reference: EnvironmentRef = LOCAL_ENVIRONMENT) {
	const environment = environmentRef(reference);
	const key = environmentKey(environment);
	let store = stores.get(key);
	if (!store) {
		store = createSettingsStore(environment);
		stores.set(key, store);
	}
	return store;
}
const localStore = getSettingsStore();
export const useLocalSettingsStore = localStore;
function useBoundSettingsStore<T = SettingsStore>(selector?: (state: SettingsStore) => T): T {
	const store = getSettingsStore(useEnvironment());
	return useStore(store, selector ?? ((state) => state as unknown as T));
}
// Static access is the local compatibility entry. Environment operations use getSettingsStore(ref).
export const useSettingsStore = Object.assign(useBoundSettingsStore, localStore);
