import { CACHE_WARMING_MODES, type CacheWarmingInfo, type CacheWarmingMode } from "./cache-warming";
import type { ChannelSubscriptionsSnapshot } from "./channel-subscriptions";
import type {
	ChannelDirectoryPage,
	ChannelDirectoryQuery,
	ChannelHistoryPage,
	ChannelHistoryRequest,
	ChannelHumanPostConfirmation,
	ChannelHumanPostLookup,
	ChannelHumanPostOutcome,
	ChannelHumanPostRequest,
} from "./collaboration-channels";
import type { ComposerDocument } from "./composer-document";
import type { EnvironmentRef } from "./environment";
import type { EnvironmentUiState } from "./environment-ui-state";
import type {
	ExtensionDialogRequest,
	ExtensionDialogResolved,
	ExtensionDialogRespond,
	ExtensionEditorTextEvent,
	ExtensionNotifyEvent,
} from "./extension-dialog";
import type { LanStatus } from "./lan";
import {
	MCP_EXPOSURES,
	type McpConfigListResult,
	type McpMutationResult,
	type McpServersChangedPayload,
	type McpUpsertInput,
} from "./mcp";
import type {
	BuiltinCapabilityInfo,
	CatalogPackageType,
	CatalogSnapshot,
	LegacyCatalogSearchResult,
	PackageInventory,
	PackageUpdateInfo,
	PackageUpdateResult,
} from "./packages";
import type { ProjectFolderSettings } from "./project-folders";
import { RENDERER_REMOTE_DIAGNOSTICS, type RendererRemoteDiagnosticReport } from "./remote-diagnostics";
import type {
	MutationReceipt,
	RemoteAddCommand,
	RemoteAuthGuide,
	RemoteCatalogSnapshot,
	RemoteConnectionBoundary,
	RemoteConnectionStatus,
	RemoteRecordCommand,
	RemoteRemoveCommand,
	RemoteStartupAutoConnectCommand,
	RemoteTokenCommand,
	SshAliasDiscovery,
	SshPreflight,
} from "./remote-runtime";
import { type ArgumentRules, type InputRule, input, validateArguments } from "./request-validation";
import type {
	AppInfo,
	AvailableModel,
	ChannelWatchConfigInfo,
	ContextUsageInfo,
	CreateSessionOptions,
	GitBranches,
	ImageInput,
	LoadedResources,
	LoadedSessionSummary,
	PendingInteractions,
	PendingMessageAction,
	PendingMessageActionResult,
	PermissionAnswer,
	PermissionConfigInfo,
	PermissionMode,
	PermissionRequest,
	PermissionResolved,
	QueuedMessages,
	QuotaInfo,
	SessionBaseline,
	SessionCloseIntent,
	SessionEventEnvelope,
	SessionGoalInput,
	SessionHistoryPage,
	SessionMessage,
	SessionMeta,
	SessionNavigation,
	SessionStats,
	SkillRefreshEvent,
	SlashCommandInfo,
	TrustAnswer,
	TrustRequest,
	TrustResolved,
	UiState,
} from "./session";
import type { SessionMediaJob, SessionMediaTransaction } from "./session-media-maintenance";
import type { SessionSwitchFixture, SessionSwitchProbe } from "./session-switch-diagnostics";
import type {
	CustomProviderInput,
	CustomProviderUpdateInput,
	ListProvidersOptions,
	LoginEventPayload,
	ModelPrefs,
	ProviderInfo,
	ProviderTestResult,
	SubagentInfo,
	UpstreamModelsInput,
	UpstreamModelsResult,
	WebSearchSettings,
	WebSearchSettingsInput,
} from "./settings";
import type { StorageStartupAction, StorageStartupState } from "./storage-startup";
import type { TodoItem } from "./todo";
import type {
	DesktopPetCommand,
	UiPluginFeedEvent,
	UiPluginInfo,
	UiPluginManifest,
	UiPluginStateChange,
	UiPluginsConfig,
	UiPluginsEventPayload,
} from "./ui-plugins";
import type { UpdateState } from "./update";
import type { UpdateDiagnosticsInfo } from "./update-diagnostics";

/**
 * IPC invoke 通道单一事实源（D5）：key（= PiApi 方法名）→ 通道字符串 + 参数/返回类型。
 *
 * 约定：
 * - 参数统一「单对象」形态（无参通道 args = void）；main→renderer 单向事件通道不在此表
 *   （见下方 SUBSCRIPTION_TABLE，send-only 无 invoke 返回语义）
 * - ch("domain:action")<{...args}, Ret>()：通道字面量只写一次，运行时包含执行域、读/变更分类与参数校验
 * - main 侧经 registerInvokeHandlers(子表, handlers) 注册；preload 对 CHANNEL_TABLE 循环注册
 */

/** 通道定义：channel 字面量 + args/ret（args/ret 仅类型占位，运行时不存在） */
export type ChannelScope = "environment" | "desktop";

export interface ChannelDef<
	C extends string = string,
	A = void,
	R = unknown,
	S extends ChannelScope = ChannelScope,
> {
	channel: C;
	scope: S;
	operation: "read" | "mutation";
	validate: (value: unknown) => void;
	args: A;
	ret: R;
}

/** 已知 channel 字面量的 args/ret 构造器（第二段显式泛型） */
export type ChannelCtor<C extends string, S extends ChannelScope = "environment"> = <A, R>(
	...rules: undefined extends A
		? []
		: [fields: ArgumentRules<A> | (S extends "desktop" ? "domain" : InputRule<A>)]
) => ChannelDef<C, A, R, S>;

export function ch<const C extends string, const S extends ChannelScope = "environment">(
	channel: C,
	scope: S = "environment" as S,
	operation: "read" | "mutation" = "mutation",
): ChannelCtor<C, S> {
	// 无参数必须传 undefined；复杂桌面载荷需显式交给领域入口解析。
	const ctor = (fields?: Record<string, InputRule<unknown>> | InputRule<unknown> | "domain") => ({
		channel,
		scope,
		operation,
		validate: (value: unknown) => {
			if (fields === "domain") return;
			if (typeof fields?.validate === "function") fields.validate(value);
			else validateArguments(fields as Record<string, InputRule<unknown>> | undefined, value);
		},
	});
	return ctor as unknown as ChannelCtor<C, S>;
}

/** 泛型容器最小约束（args/ret 任意；channel 字面量保留） */
export type AnyChannelDef = ChannelDef<string, any, any>;

/** 会话域：生命周期/提示/导出/fork/撤回 + 模型列表 */
export const SESSION_CHANNELS = {
	getSchedule: ch("schedule:get", "environment", "read")<
		void,
		import("./scheduled-tasks").ScheduleSnapshot
	>(),
	scheduleCommand: ch(
		"schedule:command",
		"environment",
		"mutation",
	)<{ command: import("./scheduled-tasks").ScheduleCommand }, import("./scheduled-tasks").ScheduleSnapshot>({
		command: input.union<import("./scheduled-tasks").ScheduleCommand>(
			input.object({
				action: input.oneOf("save"),
				planId: input.optional(input.id),
				proposalId: input.optional(input.id),
				draft: input.jsonObject<import("./scheduled-tasks").ScheduleDraft>(),
			}),
			input.object({ action: input.oneOf("reject", "confirmChange"), proposalId: input.id }),
			input.object({ action: input.oneOf("reviewFailure"), planId: input.id, runId: input.id }),
			input.object({ action: input.oneOf("run", "pause", "resume", "end", "delete"), planId: input.id }),
		),
	}),
	/** 建会话（cwd 必选；模型/思考级别可选，缺省用全局默认） */
	createSession: ch(
		"session:create",
		"environment",
		"mutation",
	)<{ options: CreateSessionOptions }, SessionMeta>({
		options: input.object({
			cwd: input.id,
			provider: input.optional(input.id),
			modelId: input.optional(input.id),
			thinkingLevel: input.optional(input.text),
		}),
	}),
	/** 列当前目录历史会话（排除活跃） */
	listSessions: ch(
		"session:list",
		"environment",
		"read",
	)<{ cwd?: string }, SessionMeta[]>({ cwd: input.optional(input.id) }),
	/** opencode-go 套餐额度（全局；无 key/无订阅 null） */
	getQuota: ch("session:getQuota", "environment", "read")<void, QuotaInfo | null>(),
	/** 切换模型并返回实际档位；旧 SSH 运行时没有返回值。 */
	setModel: ch(
		"session:setModel",
		"environment",
		"mutation",
	)<
		{ sessionId: string; provider: string; modelId: string; confirmAudio?: boolean },
		{ thinkingLevel: string } | undefined
	>({
		sessionId: input.id,
		provider: input.id,
		modelId: input.id,
		confirmAudio: input.optional(input.boolean),
	}),
	/** 跨全部项目目录枚举历史会话（项目管理页用，含活跃） */
	listAllSessions: ch("session:listAll", "environment", "read")<void, SessionMeta[]>(),
	previewSessionProjectDeletion: ch(
		"session:projectDeletePreview",
		"environment",
		"read",
	)<{ cwd: string }, import("./session-catalog").SessionProjectDeletionPreview>({ cwd: input.id }),
	deleteSessionProject: ch(
		"session:projectDelete",
		"environment",
		"mutation",
	)<{ cwd: string; token: string }, import("./session-catalog").SessionProjectDeletionResult>({
		cwd: input.id,
		token: input.id,
	}),
	querySessionProjects: ch("session:catalogProjects", "environment", "read")<
		void,
		import("./session-catalog").SessionCatalogProjects
	>(),
	querySessionCatalog: ch(
		"session:catalogQuery",
		"environment",
		"read",
	)<
		{ query: import("./session-catalog").SessionCatalogQuery },
		import("./session-catalog").SessionCatalogPage
	>({
		query: input.object({
			cwd: input.optional(input.id),
			search: input.optional(input.text),
			archived: input.optional(input.boolean),
			sort: input.optional(input.oneOf("archived", "modified", "created", "name")),
			limit: input.optional(input.number),
			cursor: input.optional(input.id),
			refresh: input.optional(input.boolean),
		}),
	}),
	verifySessionCatalog: ch(
		"session:catalogVerify",
		"environment",
		"read",
	)<
		{ references: import("./session-catalog").SessionCatalogReference[] },
		import("./session-catalog").SessionCatalogVerification[]
	>({
		references: input.array(
			input.object({ sessionId: input.optional(input.id), sessionFile: input.optional(input.id) }),
		),
	}),
	archiveSession: ch(
		"session:archive",
		"environment",
		"mutation",
	)<import("./session-catalog").SessionArchiveInput, import("./session-catalog").SessionArchiveResult>({
		sessionId: input.id,
		sessionFile: input.id,
		expectedRevision: input.nonNegativeInt,
	}),
	unarchiveSession: ch(
		"session:unarchive",
		"environment",
		"mutation",
	)<import("./session-catalog").SessionArchiveInput, import("./session-catalog").SessionArchiveResult>({
		sessionId: input.id,
		sessionFile: input.id,
		expectedRevision: input.nonNegativeInt,
	}),
	openSession: ch(
		"session:open",
		"environment",
		"mutation",
	)<{ filePath: string }, SessionMeta>({ filePath: input.id }),
	// closed=false = 后端拒绝（agent 正在跑/等审批，见 PiBackend.closeSession 的 isStreaming 守卫；
	// intent:"gc" 且有频道订阅时也拒绝，见 channel-watch retention）；
	// 没有该会话（已关/从未打开）也算 closed=true（幂等「它就是没在跑」）
	closeSession: ch(
		"session:close",
		"environment",
		"mutation",
	)<
		{ sessionId: string; intent?: SessionCloseIntent; boundary?: RemoteConnectionBoundary },
		{ closed: boolean }
	>({
		sessionId: input.id,
		intent: input.optional(input.oneOf("user", "gc")),
		boundary: input.optional(input.object({ epoch: input.id, generation: input.nonNegativeInt })),
	}),
	/** 删除会话（含磁盘 jsonl 文件，不可恢复） */
	deleteSession: ch(
		"session:delete",
		"environment",
		"mutation",
	)<{ sessionId: string; sessionFile?: string }, void>({
		sessionId: input.id,
		sessionFile: input.optional(input.text),
	}),
	/** 发送消息；images 为随消息附带的图片（base64） */
	prompt: ch(
		"session:prompt",
		"environment",
		"mutation",
	)<
		{
			sessionId: string;
			text: string;
			images?: ImageInput[];
			document?: ComposerDocument;
			audio?: import("./composer-document").AudioInput[];
		},
		void
	>({
		sessionId: input.id,
		text: input.text,
		audio: input.optional(
			input.array(
				input.object({ name: input.text, mimeType: input.text, data: input.text, duration: input.number }),
			),
		),
		images: input.optional(input.array(input.object({ data: input.text, mimeType: input.text }))),
		document: input.optional(input.jsonObject<ComposerDocument>()),
	}),
	/** 仅重试当前末端模型失败，不新增用户消息；受理即返回，执行结果走事件流。 */
	retryLastFailedTurn: ch(
		"session:retryLastFailedTurn",
		"environment",
		"mutation",
	)<{ sessionId: string; ref: { timestamp: number; entryId: string } }, void>({
		sessionId: input.id,
		ref: input.object({ timestamp: input.number, entryId: input.text }),
	}),
	abort: ch("session:abort", "environment", "mutation")<{ sessionId: string }, void>({ sessionId: input.id }),
	setSessionGoal: ch(
		"session:setGoal",
		"environment",
		"mutation",
	)<SessionGoalInput, void>(
		input.union<SessionGoalInput>(
			input.object({
				sessionId: input.id,
				action: input.oneOf("start"),
				text: input.text,
				source: input.optional(input.oneOf("composer")),
			}),
			input.object({
				sessionId: input.id,
				action: input.oneOf("update"),
				goalId: input.id,
				text: input.text,
			}),
			input.object({
				sessionId: input.id,
				action: input.oneOf("pause", "resume", "clear"),
				goalId: input.id,
			}),
		),
	),
	setThinkingLevel: ch(
		"session:setThinkingLevel",
		"environment",
		"mutation",
	)<{ sessionId: string; level: string }, { thinkingLevel: string } | undefined>({
		sessionId: input.id,
		level: input.text,
	}),
	/** 读取会话历史消息（打开历史会话时回放） */
	getPendingInteractions: ch("session:getPendingInteractions", "environment", "read")<
		void,
		PendingInteractions
	>(),
	getLoadedSessions: ch("session:getLoaded", "environment", "read")<void, LoadedSessionSummary[]>(),
	/** 仅当前检视的子代理转发详细事件；省略 ID 停止观察，不停止运行。 */
	setViewedSubagent: ch(
		"session:setViewedSubagent",
		"environment",
		"mutation",
	)<{ sessionId?: string }, void>({ sessionId: input.optional(input.id) }),
	getSessionBaseline: ch(
		"session:getBaseline",
		"environment",
		"read",
	)<{ sessionId: string; imageMode?: "references"; historyTurns?: number }, SessionBaseline>({
		sessionId: input.id,
		imageMode: input.optional(input.oneOf("references")),
		historyTurns: input.optional(input.number),
	}),

	getSessionMessages: ch(
		"session:getMessages",
		"environment",
		"read",
	)<{ sessionId: string; imageMode?: "references" }, SessionMessage[]>({
		sessionId: input.id,
		imageMode: input.optional(input.oneOf("references")),
	}),
	getSessionHistoryPage: ch(
		"session:historyPage",
		"environment",
		"read",
	)<{ sessionId: string; cursor: string }, SessionHistoryPage>({ sessionId: input.id, cursor: input.id }),
	getSessionNavigation: ch(
		"session:navigation",
		"environment",
		"read",
	)<{ sessionId: string }, SessionNavigation>({ sessionId: input.id }),
	startSessionMediaCompaction: ch(
		"session:mediaCompact",
		"environment",
		"mutation",
	)<{ sessionFile: string; requestId: string; expectedHash: string; confirmed: boolean }, SessionMediaJob>({
		sessionFile: input.text,
		requestId: input.id,
		expectedHash: input.id,
		confirmed: input.boolean,
	}),
	startSessionMediaRestore: ch(
		"session:mediaRestore",
		"environment",
		"mutation",
	)<{ requestId: string; compactionRequestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		compactionRequestId: input.id,
		confirmed: input.boolean,
	}),
	resumeSessionMediaJob: ch(
		"session:mediaResume",
		"environment",
		"mutation",
	)<{ requestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		confirmed: input.boolean,
	}),
	abandonSessionMediaJob: ch(
		"session:mediaAbandon",
		"environment",
		"mutation",
	)<{ requestId: string; confirmed: boolean }, SessionMediaJob>({
		requestId: input.id,
		confirmed: input.boolean,
	}),
	getSessionMediaTransaction: ch(
		"session:mediaTransaction",
		"environment",
		"read",
	)<{ requestId: string }, SessionMediaTransaction | null>({ requestId: input.id }),
	getSessionMediaMaintenance: ch(
		"session:mediaMaintenance",
		"environment",
		"read",
	)<{ sessionFile: string }, SessionMediaTransaction | null>({ sessionFile: input.text }),
	startSessionMediaPreview: ch(
		"session:mediaPreview",
		"environment",
		"read",
	)<{ sessionFile: string }, SessionMediaJob>({ sessionFile: input.text }),
	getSessionMediaJob: ch(
		"session:mediaJob",
		"environment",
		"read",
	)<{ jobId: string }, SessionMediaJob>({ jobId: input.id }),
	cancelSessionMediaJob: ch(
		"session:mediaJobCancel",
		"environment",
		"mutation",
	)<{ jobId: string }, SessionMediaJob>({ jobId: input.id }),
	readSessionMedia: ch(
		"session:readMedia",
		"environment",
		"read",
	)<{ sessionId: string } & import("./chat-media").MediaRequest, import("./chat-media").MediaChunk>({
		sessionId: input.id,
		target: input.id,
		asset: input.optional(input.id),
		thumbnail: input.optional(input.boolean),
		version: input.optional(input.id),
		offset: input.optional(input.nonNegativeInt),
	}),
	getSessionImage: ch(
		"session:getImage",
		"environment",
		"read",
	)<{ sessionId: string; imageId: string; revision: string }, ImageInput & { byteLength: number }>({
		sessionId: input.id,
		imageId: input.id,
		revision: input.id,
	}),
	/** 首份完整历史已落到 renderer；解除启动期频道唤醒屏障 */
	markSessionHistoryReady: ch(
		"session:historyReady",
		"environment",
		"mutation",
	)<{ sessionId: string; hydrationToken: string }, void>({ sessionId: input.id, hydrationToken: input.id }),
	/** 读取会话当前 todo 列表（无则空数组） */
	getTodos: ch(
		"session:getTodos",
		"environment",
		"read",
	)<{ sessionId: string }, TodoItem[]>({ sessionId: input.id }),
	compact: ch(
		"session:compact",
		"environment",
		"mutation",
	)<{ sessionId: string; customInstructions?: string }, void>({
		sessionId: input.id,
		customInstructions: input.optional(input.text),
	}),
	getStats: ch(
		"session:stats",
		"environment",
		"read",
	)<{ sessionId: string }, SessionStats>({ sessionId: input.id }),
	/** 当前模型上下文使用（无会话或未知时返回 null） */
	getContextUsage: ch(
		"session:getContextUsage",
		"environment",
		"read",
	)<{ sessionId: string }, ContextUsageInfo | null>({ sessionId: input.id }),
	/** 对一条待发送消息做动作：引导 / 撤回 / 取回 / 删除，返回最新列表与被取回的内容 */
	queueAction: ch(
		"session:queueAction",
		"environment",
		"mutation",
	)<{ sessionId: string; itemId: string; action: PendingMessageAction }, PendingMessageActionResult>({
		sessionId: input.id,
		itemId: input.id,
		action: input.oneOf("steer", "unsteer", "restore", "delete"),
	}),
	/** 清空运行中排队的消息，返回被清内容（还原草稿用） */
	clearQueue: ch(
		"session:clearQueue",
		"environment",
		"mutation",
	)<{ sessionId: string }, QueuedMessages>({ sessionId: input.id }),
	getFollowUpMessages: ch(
		"session:getFollowUpMessages",
		"environment",
		"read",
	)<{ sessionId: string }, string[]>({ sessionId: input.id }),
	listSlashCommands: ch(
		"session:listSlashCommands",
		"environment",
		"read",
	)<{ sessionId: string }, SlashCommandInfo[]>({ sessionId: input.id }),
	/** 无会话斜杠命令列表（draft 新会话按 cwd 拉取；信任未决不弹窗，只含用户级资源） */
	listSlashCommandsForCwd: ch(
		"session:listSlashCommandsForCwd",
		"environment",
		"read",
	)<{ cwd?: string }, SlashCommandInfo[]>({ cwd: input.optional(input.id) }),
	/** 改会话名；历史会话走离线写会话文件，`cwd` 用于精确定位文件（见 PiBackend.setSessionName） */
	setSessionName: ch(
		"session:setName",
		"environment",
		"mutation",
	)<{ sessionId: string; name: string; cwd?: string }, void>({
		sessionId: input.id,
		name: input.text,
		cwd: input.optional(input.id),
	}),
	exportSession: ch(
		"session:export",
		"environment",
		"read",
	)<{ sessionId: string; format: "html" | "jsonl" }, string>({
		sessionId: input.id,
		format: input.oneOf("html", "jsonl"),
	}),
	/** fork：以 ref 定位分支点新建会话 */
	forkSession: ch(
		"session:fork",
		"environment",
		"mutation",
	)<{ sessionId: string; ref: { entryId?: string; text?: string } }, SessionMeta>({
		sessionId: input.id,
		ref: input.object({ entryId: input.optional(input.text), text: input.optional(input.text) }),
	}),
	/** 撤回用户消息（回退到该消息之前，内容放回输入框） */
	recallMessage: ch(
		"session:recall",
		"environment",
		"mutation",
	)<
		{ sessionId: string; ref: { entryId?: string; text?: string; timestamp?: number } },
		{
			text: string;
			images: ImageInput[];
			document?: ComposerDocument;
			audio?: import("./composer-document").AudioInput[];
		}
	>({
		sessionId: input.id,
		ref: input.object({
			entryId: input.optional(input.text),
			text: input.optional(input.text),
			timestamp: input.optional(input.number),
		}),
	}),
	/** 读取会话已加载的资源（skills/扩展；设置页展示用） */
	getLoadedResources: ch(
		"session:getLoadedResources",
		"environment",
		"read",
	)<{ sessionId: string }, LoadedResources>({ sessionId: input.id }),
	setSkillEnabled: ch(
		"skills:setEnabled",
		"environment",
		"mutation",
	)<
		{ sessionId: string; skillId: string; enabled: boolean },
		{ skills: LoadedResources["skills"]; pending: string[]; failed: string[] }
	>({ sessionId: input.id, skillId: input.id, enabled: input.boolean }),
	/**
	 * 有有效频道订阅的**已加载**会话 ID（renderer 内存策略保护用；顺序不构成契约）。
	 * 会话被卸载/关闭后不再返回（backend 快照同步清理）。
	 */
	getChannelSubscriptionSessionIds: ch("session:getChannelSubscriptionSessionIds", "environment", "read")<
		void,
		string[]
	>(),
	/**
	 * 单会话的频道订阅快照（spec D1）。与上面的 GC 查询**语义不同**：这里不按 registry 过滤 ——
	 * 扩展可能早于 registry.add 上报，过滤会让「刚打开就有订阅」的会话查到空集（胶囊闪一下才出现）。
	 */
	getChannelSubscriptions: ch(
		"session:getChannelSubscriptions",
		"environment",
		"read",
	)<{ sessionId: string }, ChannelSubscriptionsSnapshot>({ sessionId: input.id }),
	/** 可用模型列表（providers × models，含 authed/thinkingLevels/imageInput 元数据） */
	listModels: ch("models:list", "environment", "read")<void, AvailableModel[]>(),
	/** @ 补全数据源：项目文件相对路径列表（目录带尾 /） */
	listProjectFiles: ch(
		"project:listFiles",
		"environment",
		"read",
	)<{ cwd?: string }, string[]>({ cwd: input.optional(input.id) }),
	/** 项目信任前置决策（添加项目/切换 draft cwd 时调用，未决则弹窗） */
	ensureProjectTrust: ch(
		"project:ensureTrust",
		"environment",
		"mutation",
	)<{ cwd: string }, boolean>({ cwd: input.id }),
} as const;

/** 社区发现目录是桌面数据，不依赖安装目标的 SSH 连接。 */
export const PACKAGE_CATALOG_CHANNELS = {
	getPackageCatalog: ch("packages:getCatalog", "desktop", "read")<void, CatalogSnapshot | null>(),
	/** 仅返回成功保存的新快照；无更新则返回 null，刷新失败则保留旧快照。 */
	refreshPackageCatalog: ch("packages:refreshCatalog", "desktop")<void, CatalogSnapshot | null>(),
} as const;

/** 所选安装环境中的包管理。 */
export const PACKAGES_CHANNELS = {
	/** 仅为旧版桌面端保留环境目录搜索（服务端模糊匹配，50 条/页）。 */
	searchCatalog: ch(
		"packages:searchCatalog",
		"environment",
		"read",
	)<{ query: string; type?: CatalogPackageType | ""; page?: number }, LegacyCatalogSearchResult>({
		query: input.text,
		type: input.optional(input.oneOf("extension", "skill", "prompt", "theme", "")),
		page: input.optional(input.number),
	}),
	/** 安装社区包（npm:<name>，用户级）；成功后热重载非流式活跃会话 */
	installPackage: ch(
		"packages:install",
		"environment",
		"mutation",
	)<{ name: string }, void>({ name: input.text }),
	/** 卸载已配置的包（按 source + scope 移除并持久化）；成功后热重载非流式活跃会话 */
	removePackage: ch(
		"packages:remove",
		"environment",
		"mutation",
	)<{ source: string; scope: "user" | "project"; projectPath?: string }, void>({
		source: input.text,
		scope: input.oneOf("user", "project"),
		projectPath: input.optional(input.text),
	}),
	updatePackage: ch(
		"packages:update",
		"environment",
		"mutation",
	)<
		{ source: string; scope: "user" | "project"; targetVersion: string; projectPath?: string },
		PackageUpdateResult
	>({
		source: input.text,
		scope: input.oneOf("user", "project"),
		targetVersion: input.text,
		projectPath: input.optional(input.text),
	}),
	getPackageInventory: ch(
		"packages:getInventory",
		"environment",
		"read",
	)<{ projectPath?: string }, PackageInventory>({ projectPath: input.optional(input.text) }),
	getBuiltinCapabilities: ch(
		"packages:getBuiltinCapabilities",
		"environment",
		"read",
	)<Record<string, never>, BuiltinCapabilityInfo[]>({}),
	/** 只查 npm 最新版本，不重复读取本地安装清单。 */
	checkPackageUpdates: ch(
		"packages:checkUpdates",
		"environment",
		"read",
	)<{ names: string[] }, PackageUpdateInfo[]>({ names: input.array(input.text) }),
} as const;

/** MCP 域：配置只落盘，重启后生效；重连委托官方命令，状态走 mcp.servers:changed。 */
export const MCP_CHANNELS = {
	mcpLogin: ch(
		"mcp:login",
		"environment",
		"mutation",
	)<{ instanceId: string; name: string }, void>({
		instanceId: input.id,
		name: input.id,
	}),
	/** 读全局 + 项目级 mcp.json（项目级只在受信项目读，与官方 trust-manager 同款） */
	mcpConfigList: ch(
		"mcp:configList",
		"environment",
		"read",
	)<{ cwd?: string; instanceId?: string }, McpConfigListResult>({
		cwd: input.optional(input.id),
		instanceId: input.optional(input.id),
	}),
	/** 新增/编辑一个 server（新建默认写 exposure: "deferred"；新建文件时顶层写 autoEnableCodemode: false） */
	mcpConfigUpsert: ch(
		"mcp:configUpsert",
		"environment",
		"mutation",
	)<McpUpsertInput, McpMutationResult>({
		scope: input.oneOf("user", "project"),
		cwd: input.optional(input.id),
		name: input.id,
		command: input.optional(input.text),
		args: input.optional(input.array(input.text)),
		url: input.optional(input.text),
		description: input.optional(input.text),
		enabled: input.optional(input.boolean),
		exposure: input.optional(input.oneOf(...MCP_EXPOSURES)),
	}),
	mcpConfigImport: ch(
		"mcp:configImport",
		"environment",
		"mutation",
	)<{ json: string; cwd?: string }, McpMutationResult>({
		json: input.text,
		cwd: input.optional(input.id),
	}),
	/** 只重连所选运行实例中的服务器，不重读配置或重载会话。 */
	mcpReconnect: ch(
		"mcp:reconnect",
		"environment",
		"mutation",
	)<{ instanceId: string; name: string }, void>({
		instanceId: input.id,
		name: input.id,
	}),
	/** 删除一个 server（按 name + scope）；运行中的会话跳过重连并回报 */
	mcpConfigRemove: ch(
		"mcp:configRemove",
		"environment",
		"mutation",
	)<{ scope: "user" | "project"; cwd?: string; name: string }, McpMutationResult>({
		scope: input.oneOf("user", "project"),
		cwd: input.optional(input.id),
		name: input.text,
	}),
} as const;

/** LAN 观察域：本机服务开关与远程控制开关 */
export const LAN_CHANNELS = {
	/** 读取局域网观察服务状态（URL/二维码只在启用并监听后提供） */
	lanGetStatus: ch("lan:getStatus", "desktop")<void, LanStatus>(),
	/** 启用或停止局域网只读观察服务；启用时轮换访问 token */
	lanSetEnabled: ch("lan:setEnabled", "desktop")<{ enabled: boolean }, LanStatus>({ enabled: input.boolean }),
	/** 远程控制二级开关（独立于观察开关；未开观察时允许配置但不生效） */
	lanSetRemoteControl: ch(
		"lan:setRemoteControl",
		"desktop",
	)<{ enabled: boolean }, LanStatus>({ enabled: input.boolean }),
} as const;

/** 扩展对话框域：renderer 应答（请求/结算/通知为 main→renderer 单向事件，在 index.ts 转发） */
export const EXTENSION_DIALOG_CHANNELS = {
	/** 应答扩展对话框（宿主按 requestId 归属路由，未知 id 静默忽略） */
	respondExtensionDialog: ch(
		"extension-dialog:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: ExtensionDialogRespond }, void>({
		requestId: input.id,
		answer: input.union<ExtensionDialogRespond>(
			input.object({ value: input.text }),
			input.object({ confirmed: input.boolean }),
			input.object({
				answers: input.array(
					input.object({ selected: input.array(input.text), custom: input.optional(input.text) }),
				),
			}),
			input.object({ cancelled: input.oneOf(true) }),
		),
	}),
} as const;

/** 设置域：provider 设置 + 模型偏好 + 登录流程 + 权限/上下文/频道开关 + 信任应答 */
export const SETTINGS_CHANNELS = {
	getModelDiagnostics: ch("settings:modelDiagnostics", "environment", "read")<void, string | null>(),
	/** 列出 provider（默认只走内置目录+本地缓存；forceNetwork 时联网拉最新模型目录，触发点 = 手动刷新 / 进入模型分类自动刷新） */
	listProviders: ch(
		"settings:listProviders",
		"environment",
		"read",
	)<{ options?: ListProvidersOptions }, ProviderInfo[]>({
		options: input.optional(input.object({ forceNetwork: input.optional(input.boolean) })),
	}),
	/** 内置 web_search 的独立端点/凭据覆盖 */
	getWebSearch: ch("settings:webSearch", "environment", "read")<void, WebSearchSettings>(),
	setWebSearch: ch(
		"settings:setWebSearch",
		"environment",
		"mutation",
	)<WebSearchSettingsInput, void>({
		baseUrl: input.text,
		apiKey: input.optional(input.text),
	}),
	saveApiKey: ch(
		"settings:saveApiKey",
		"environment",
		"mutation",
	)<{ providerId: string; key: string }, void>({ providerId: input.id, key: input.text }),
	removeCredential: ch(
		"settings:removeCredential",
		"environment",
		"mutation",
	)<{ providerId: string }, void>({ providerId: input.id }),
	addCustomProvider: ch(
		"settings:addCustomProvider",
		"environment",
		"mutation",
	)<{ input: CustomProviderInput }, void>({ input: input.jsonObject<CustomProviderInput>() }),
	/** 更新自定义 provider（ID 不可改；apiKey 留空保持不变） */
	updateCustomProvider: ch(
		"settings:updateCustomProvider",
		"environment",
		"mutation",
	)<{ input: CustomProviderUpdateInput }, void>({ input: input.jsonObject<CustomProviderUpdateInput>() }),
	/** 从指定上游获取模型；凭证仅在所属执行环境解析和使用。 */
	listUpstreamModels: ch(
		"settings:listUpstreamModels",
		"environment",
		"read",
	)<UpstreamModelsInput, UpstreamModelsResult>({
		providerId: input.optional(input.id),
		baseUrl: input.text,
		api: input.text,
		apiKey: input.optional(input.text),
	}),
	removeCustomProvider: ch(
		"settings:removeCustomProvider",
		"environment",
		"mutation",
	)<{ providerId: string }, void>({ providerId: input.id }),
	/** 内置 provider 的可选 baseUrl 覆写（不写 models，共享官方模型列表）；baseUrl 空串 = 清除覆写回官方 */
	setProviderBaseUrl: ch(
		"settings:setProviderBaseUrl",
		"environment",
		"mutation",
	)<{ providerId: string; baseUrl: string; apiKey?: string }, void>({
		providerId: input.id,
		baseUrl: input.text,
		apiKey: input.optional(input.text),
	}),
	testProvider: ch(
		"settings:testProvider",
		"environment",
		"mutation",
	)<{ providerId: string; modelId?: string }, ProviderTestResult>({
		providerId: input.id,
		modelId: input.optional(input.id),
	}),
	/** 用户级模型偏好：隐藏模型 + 子代理模型/思考深度覆盖 + 执行器偏好 */
	getModelPrefs: ch("settings:getModelPrefs", "environment", "read")<void, ModelPrefs>(),
	/** 保存服务商内的展示顺序；空数组恢复目录顺序。 */
	setModelDisplayOrder: ch(
		"settings:setModelDisplayOrder",
		"environment",
		"mutation",
	)<{ provider: string; modelIds: string[] }, ModelPrefs>({
		provider: input.id,
		modelIds: input.array(input.id),
	}),
	/** 保存置顶常用模型键顺序（`${provider}/${modelId}`）；空数组清空置顶。 */
	setPinnedModels: ch(
		"settings:setPinnedModels",
		"environment",
		"mutation",
	)<{ modelKeys: string[] }, ModelPrefs>({ modelKeys: input.array(input.id) }),
	/** 保存服务商分组展示顺序；空数组恢复目录顺序。 */
	setProviderDisplayOrder: ch(
		"settings:setProviderDisplayOrder",
		"environment",
		"mutation",
	)<{ providerIds: string[] }, ModelPrefs>({ providerIds: input.array(input.id) }),
	/** 设置模型在选择器中的可见性；隐藏不影响已经选中的会话运行 */
	setModelHidden: ch(
		"settings:setModelHidden",
		"environment",
		"mutation",
	)<{ provider: string; modelId: string; hidden: boolean }, ModelPrefs>({
		provider: input.id,
		modelId: input.id,
		hidden: input.boolean,
	}),
	/** 批量设置指定 IDs 的可见性，不改变 provider 默认策略；一次写盘 */
	setModelsHidden: ch(
		"settings:setModelsHidden",
		"environment",
		"mutation",
	)<{ provider: string; modelIds: string[]; hidden: boolean }, ModelPrefs>({
		provider: input.id,
		modelIds: input.array(input.text),
		hidden: input.boolean,
	}),
	/** 设置全源默认可见性，清空该源具体 ID 隐藏/显示名单 */
	setProviderModelsHidden: ch(
		"settings:setProviderModelsHidden",
		"environment",
		"mutation",
	)<{ provider: string; hidden: boolean }, ModelPrefs>({ provider: input.id, hidden: input.boolean }),
	/** 为子代理指定 provider/model；null = 继承父会话模型 */
	setSubagentModel: ch(
		"settings:setSubagentModel",
		"environment",
		"mutation",
	)<{ agent: string; modelRef: string | null }, ModelPrefs>({
		agent: input.id,
		modelRef: input.nullable(input.text),
	}),
	/** 为子代理指定思考深度；null = 跟随 agent 定义（无定义时走 SDK 默认链） */
	setSubagentThinking: ch(
		"settings:setSubagentThinking",
		"environment",
		"mutation",
	)<{ agent: string; level: string | null }, ModelPrefs>({
		agent: input.id,
		level: input.nullable(input.text),
	}),
	/** 内置 subagent 执行器优先；新会话/恢复会话生效 */
	setSubagentPreferBuiltin: ch(
		"settings:setSubagentPreferBuiltin",
		"environment",
		"mutation",
	)<{ enabled: boolean }, ModelPrefs>({ enabled: input.boolean }),
	/** 只列内置与用户级 subagent（设置是全局配置，不绑定项目） */
	listSubagents: ch("settings:listSubagents", "environment", "read")<void, SubagentInfo[]>(),
	/** 启动 provider 交互登录（预检通过即返回；终态由 onProviderLoginEvent 的 result 事件推送） */
	startProviderLogin: ch(
		"settings:loginStart",
		"environment",
		"mutation",
	)<{ loginId: string; providerId: string }, void>({ loginId: input.id, providerId: input.id }),
	/** 取消进行中的登录流程（未知 loginId 静默忽略） */
	cancelProviderLogin: ch(
		"settings:loginCancel",
		"environment",
		"mutation",
	)<{ loginId: string }, void>({ loginId: input.id }),
	/** 应答登录过程中的输入/选择提示（promptId 已被外部取消时静默忽略） */
	respondProviderLogin: ch(
		"settings:loginRespond",
		"environment",
		"mutation",
	)<{ loginId: string; promptId: string; value: string }, void>({
		loginId: input.id,
		promptId: input.id,
		value: input.text,
	}),
	/** 权限请求应答（requestId 全局唯一，gate 遍历幂等） */
	respondPermission: ch(
		"permission:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: PermissionAnswer }, void>({
		requestId: input.id,
		answer: input.oneOf("allow", "deny", "allowAlways", "allowDir"),
	}),
	/** 读取权限门控配置（enabled=false = 手改 permissions.json 的隐藏逃生舱态，chip 禁用提示用） */
	getPermissionConfig: ch("permission:getConfig", "environment", "read")<void, PermissionConfigInfo>(),
	/** 读取会话权限模式（default 缺省；关 tab 重开后端已归零，renderer 对齐真值用） */
	getPermissionMode: ch(
		"permission:getMode",
		"environment",
		"read",
	)<{ sessionId: string }, PermissionMode>({ sessionId: input.id }),
	/** 设置会话权限模式（内存态即时生效、不落盘、重启归零） */
	setPermissionMode: ch(
		"permission:setMode",
		"environment",
		"mutation",
	)<{ sessionId: string; mode: PermissionMode }, void>({
		sessionId: input.id,
		mode: input.oneOf("default", "fullAccess"),
	}),
	/** channel-watch 跨会话频道唤醒开关 */
	getChannelWatchConfig: ch("channelWatch:getConfig", "environment", "read")<void, ChannelWatchConfigInfo>(),
	getCodemodeConfig: ch("codemode:getConfig", "environment", "read")<
		void,
		{ enabled: boolean; only: boolean }
	>(),
	setCodemodeOnly: ch(
		"codemode:setOnly",
		"environment",
		"mutation",
	)<{ only: boolean }, void>({ only: input.boolean }),
	getCacheWarming: ch("cacheWarming:get", "environment", "read")<void, CacheWarmingInfo>(),
	setCacheWarming: ch(
		"cacheWarming:set",
		"environment",
		"mutation",
	)<{ mode: CacheWarmingMode }, CacheWarmingInfo>({ mode: input.oneOf(...CACHE_WARMING_MODES) }),
	setCodemodeEnabled: ch(
		"codemode:setEnabled",
		"environment",
		"mutation",
	)<{ enabled: boolean }, void>({
		enabled: input.boolean,
	}),
	setChannelWatchEnabled: ch(
		"channelWatch:setEnabled",
		"environment",
		"mutation",
	)<{ enabled: boolean }, void>({ enabled: input.boolean }),
	/** 项目信任请求应答（选项下标） */
	respondTrust: ch(
		"trust:respond",
		"environment",
		"mutation",
	)<{ requestId: string; answer: TrustAnswer }, void>({ requestId: input.id, answer: input.number }),
} as const;

export type PendingActionsWindowCommand =
	| { kind: "prepare" }
	| { kind: "layout"; token: string; width: number; height: number }
	| { kind: "hit"; token: string; active: boolean }
	| { kind: "dragStart" | "dragMove" | "dragEnd"; token: string; x: number; y: number }
	| { kind: "dragCancel" | "restore" | "close"; token: string };

/** 应用域：窗口级功能（对话框/背景/更新/tabs/ui-state/git/外链等，多为非透传 handler） */
export const APP_CHANNELS = {
	windowPendingActions: ch(
		"pendingActions:window",
		"desktop",
	)<{ command: PendingActionsWindowCommand }, string | boolean | null>({
		command: input.union<PendingActionsWindowCommand>(
			input.object({ kind: input.oneOf("prepare") }),
			input.object({
				kind: input.oneOf("layout"),
				token: input.id,
				width: input.nonNegativeInt,
				height: input.nonNegativeInt,
			}),
			input.object({ kind: input.oneOf("hit"), token: input.id, active: input.boolean }),
			input.object({
				kind: input.oneOf("dragStart", "dragMove", "dragEnd"),
				token: input.id,
				x: input.number,
				y: input.number,
			}),
			input.object({ kind: input.oneOf("dragCancel", "restore", "close"), token: input.id }),
		),
	}),
	getMemoryModel: ch("memory:model", "desktop", "read")<void, import("./session").SessionModelRef>(),
	previewMemory: ch(
		"memory:preview",
		"desktop",
		"read",
	)<{ range: import("./memory").MemoryRange }, import("./memory").MemoryPreview>("domain"),
	memorySource: ch("memory:source", "desktop", "read")<{ id: string }, string | null>({ id: input.text }),
	memoryLog: ch(
		"memory:log",
		"desktop",
		"read",
	)<{ id: string }, import("./memory").MemoryLogEntry[]>({ id: input.text }),
	getMemory: ch("memory:get", "desktop", "read")<void, import("./memory").MemorySnapshot>(),
	memoryCommand: ch(
		"memory:command",
		"desktop",
	)<{ command: import("./memory").MemoryCommand }, import("./memory").MemorySnapshot>("domain"),
	/** Resolve only after the verified loopback callback listeners are ready. */
	startLoginCallback: ch(
		"loginCallback:start",
		"desktop",
	)<{ loginId: string; providerId: string; url: string }, { ready: boolean }>({
		loginId: input.id,
		providerId: input.id,
		url: input.text,
	}),
	cancelLoginCallback: ch(
		"loginCallback:cancel",
		"desktop",
	)<{ loginId: string }, void>({
		loginId: input.id,
	}),
	getSessionSwitchFixtures: ch("app:sessionSwitchFixtures", "desktop", "read")<
		void,
		SessionSwitchFixture[]
	>(),
	beginSessionSwitchProbe: ch("app:beginSessionSwitchProbe", "desktop", "mutation")<void, void>(),
	finishSessionSwitchProbe: ch("app:finishSessionSwitchProbe", "desktop", "read")<void, SessionSwitchProbe>(),
	setTaskNotificationNavigationReady: ch(
		"notifications:navigationReady",
		"desktop",
	)<{ ready: boolean }, void>({ ready: input.boolean }),
	setNotificationLanguage: ch(
		"notifications:language",
		"desktop",
	)<{ language: "zh" | "en" }, void>({ language: input.oneOf("zh", "en") }),
	testTaskNotification: ch("notifications:test", "desktop")<
		void,
		import("./task-notifications").NotificationSendResult
	>(),
	dictate: ch(
		"composer:dictate",
		"desktop",
	)<import("./dictation").DictationRequest, import("./dictation").DictationReply>("domain"),
	readSpeech: ch(
		"message:read-speech",
		"desktop",
	)<import("./reading").ReadingRequest, import("./reading").ReadingReply>("domain"),
	showComposerEditMenu: ch(
		"composer:editMenu",
		"desktop",
	)<{ token: string; x: number; y: number }, void>({ token: input.text, x: input.number, y: input.number }),
	cancelComposerEditMenu: ch(
		"composer:cancelEditMenu",
		"desktop",
	)<{ token: string }, void>({ token: input.text }),
	listProjectDirectories: ch(
		"project:listDirectories",
		"environment",
		"read",
	)<{ path?: string }, { path: string; directories: { name: string; path: string }[]; truncated: boolean }>({
		path: input.optional(input.text),
	}),
	validateProjectDirectory: ch(
		"project:validateDirectory",
		"environment",
		"read",
	)<{ path: string }, string>({ path: input.text }),
	/** 弹保存对话框并写文件；用户取消返回 null，成功返回写入路径 */
	saveFileDialog: ch(
		"file:saveDialog",
		"desktop",
	)<{ defaultName: string; content: string }, string | null>({
		defaultName: input.text,
		content: input.text,
	}),
	/** 目录选择对话框（取消返回 null） */
	pickDirectory: ch("project:pickDirectory", "desktop")<void, string | null>(),
	loadProjectFolders: ch(
		"project:loadFolders",
		"desktop",
	)<{ cwd: string }, ProjectFolderSettings>({
		cwd: input.id,
	}),
	saveProjectFolders: ch(
		"project:saveFolders",
		"desktop",
	)<{ cwd: string; folders: string[] }, void>({
		cwd: input.id,
		folders: input.array(input.text),
	}),
	getGitBranch: ch(
		"project:getGitBranch",
		"environment",
		"read",
	)<{ cwd: string }, string | null>({ cwd: input.id }),
	listGitBranches: ch(
		"project:listGitBranches",
		"environment",
		"read",
	)<{ cwd: string }, GitBranches>({ cwd: input.id }),
	/** 切换分支；返回切换后的当前分支（失败抛错） */
	checkoutBranch: ch(
		"project:checkoutBranch",
		"environment",
		"mutation",
	)<{ cwd: string; branch: string }, string>({ cwd: input.id, branch: input.text }),

	prepareMedia: ch(
		"app:prepareMedia",
		"desktop",
	)<
		{ sessionId: string; target: string; asset?: string; choose?: boolean },
		import("./chat-media").MediaTicket | { problem: import("./chat-media").MediaProblem } | null
	>("domain"),
	mediaAction: ch(
		"app:mediaAction",
		"desktop",
	)<
		{ url: string; action: "release" | "save" | "reveal" | "open" },
		import("./chat-media").MediaTicket | null
	>("domain"),
	/** 用系统浏览器打开链接（仅 http(s)，防 file:// 协议滥用） */
	openExternal: ch("app:openExternal", "desktop")<{ url: string }, void>({ url: input.text }),
	/** 解析文件路径为绝对路径（相对/`~`/`file://`/带 `:行:列` 锚点均可；不存在抛错） */
	resolvePath: ch(
		"app:resolvePath",
		"environment",
		"read",
	)<{ target: string; cwd: string | null }, string>({ target: input.text, cwd: input.nullable(input.id) }),
	/** 用系统默认应用打开文件（路径解析同上；打开失败把系统报错抛给渲染端） */
	openPath: ch(
		"app:openPath",
		"desktop",
	)<{ target: string; cwd: string | null }, void>({ target: input.text, cwd: input.nullable(input.text) }),
	/** 在系统文件管理器中显示该文件（macOS = 访达；路径解析同上） */
	revealPath: ch(
		"app:revealPath",
		"desktop",
	)<{ target: string; cwd: string | null }, void>({ target: input.text, cwd: input.nullable(input.text) }),
	/** 应用信息（版本/运行时版本/仓库地址，设置关于页用） */
	getAppInfo: ch("app:getInfo", "desktop")<void, AppInfo>(),
	/** 本机日常聊天工作台目录（懒创建）；独立远端宿主返回 null，不创建目录。 */
	getDailyDir: ch("app:getDailyDir", "environment", "read")<void, string | null>(),
	/** 读取持久化 UI 状态（上次使用的模型/思考级别/主题/背景；无数据返回 null） */
	loadEnvironmentUiState: ch("environmentUi:load", "desktop")<void, EnvironmentUiState | null>(),
	saveEnvironmentUiState: ch("environmentUi:save", "desktop")<{ state: EnvironmentUiState }, void>("domain"),
	loadUiState: ch("uiState:load", "desktop")<void, UiState | null>(),
	/** 持久化 UI 状态（主进程合并写入 userData/ui-state.json，传补丁即可） */
	saveUiState: ch("uiState:save", "desktop")<{ state: Partial<UiState> }, void>("domain"),
	/** 弹图选框选背景图并拷贝进 userData/backgrounds/；取消返回 null */
	pickBackgroundImage: ch("background:pick", "desktop")<void, string | null>(),
	/** 检查更新（纯检查：发现新版只提示不下载） */
	checkForUpdates: ch("update:check", "desktop")<void, void>(),
	/** 下载更新（已发现新版→下载；未发现→先检查）；仅用户显式点击触发 */
	downloadUpdate: ch("update:download", "desktop")<void, void>(),
	/** 重启并安装已下载的更新 */
	installUpdate: ch("update:install", "desktop")<void, void>(),
	/** 上一次安装交接是否已观察到目标版本启动（不推断安装器退出结果） */
	getUpdateDiagnostics: ch("update:diagnostics", "desktop")<void, UpdateDiagnosticsInfo>(),
	/** 用户选择路径后导出专用更新诊断；取消返回 null，不含会话/认证文件 */
	exportUpdateDiagnostics: ch("update:exportDiagnostics", "desktop")<void, string | null>(),
	/** 匿名使用统计开关（缺省打开）；只影响每日心跳是否发送 */
	getUsageStatsEnabled: ch("usageStats:getEnabled", "desktop", "read")<void, boolean>(),
	setUsageStatsEnabled: ch(
		"usageStats:setEnabled",
		"desktop",
	)<{ enabled: boolean }, void>({
		enabled: input.boolean,
	}),
	/** 渲染端声明退出确认已就绪 */
	setQuitGuard: ch("app:setQuitGuard", "desktop")<{ enabled: boolean }, void>({ enabled: input.boolean }),
	/** 当前退出确认窗已上屏 */
	quitDialogShown: ch("app:quitDialogShown", "desktop")<{ requestId: string }, void>({ requestId: input.id }),
	confirmQuit: ch("app:confirmQuit", "desktop")<{ requestId: string }, void>({ requestId: input.id }),
	cancelQuit: ch("app:cancelQuit", "desktop")<{ requestId: string }, void>({ requestId: input.id }),
} as const;

/** UI 插件域：配置读写 / 列表 / 构建 / 代码读取 / 目录打开（参数校验在 handler 内） */
export const UI_PLUGINS_CHANNELS = {
	uiPluginsPet: ch("uiPlugins:pet", "desktop")<DesktopPetCommand, string | null>("domain"),
	/** 读 UI 插件启用信任表和槽位指派 */
	uiPluginsGetConfig: ch("uiPlugins:getConfig", "desktop")<void, UiPluginsConfig>(),
	/** 列 UI 插件（含 enabled/trusted/buildError/invalidReason） */
	uiPluginsList: ch("uiPlugins:list", "desktop")<void, UiPluginInfo[]>(),
	/** 由工作台选择并注册本地插件副本；取消返回 null。 */
	uiPluginsRegister: ch("uiPlugins:register", "desktop")<void, string | null>(),
	/** 经工作台原生确认后将非内置插件副本移至废纸篓；取消返回 false。 */
	uiPluginsRemove: ch("uiPlugins:remove", "desktop")<{ name: string }, boolean>({ name: input.text }),
	/** 读插件构建产物（name 必须是扫描到的合法插件名，禁路径） */
	uiPluginsReadCode: ch(
		"uiPlugins:readCode",
		"desktop",
	)<{ name: string }, { manifest: UiPluginManifest; code: string } | { error: string }>({ name: input.text }),
	/** 启用/停用单个插件（启用=信任，同步落盘） */
	uiPluginsSetPluginEnabled: ch(
		"uiPlugins:setPluginEnabled",
		"desktop",
	)<{ name: string; enabled: boolean }, void>("domain"),
	/** 槽位指派（pluginName=null 取消指派） */
	uiPluginsAssignSlot: ch(
		"uiPlugins:assignSlot",
		"desktop",
	)<{ slot: string; pluginName: string | null }, void>("domain"),
	/** 重新构建插件（构建失败返回错误信息，旧产物保留） */
	uiPluginsRebuild: ch(
		"uiPlugins:rebuild",
		"desktop",
	)<{ name: string }, { ok: true } | { ok: false; error: string }>({ name: input.text }),
	/** 打开插件目录（不传 name 开根目录；shell.openPath） */
	uiPluginsOpenDir: ch("uiPlugins:openDir", "desktop")<{ name?: string }, void>("domain"),
	uiPluginsOpenFeedDir: ch(
		"uiPlugins:openFeedDir",
		"desktop",
	)<{ name: string }, boolean>({ name: input.text }),
	uiPluginsWatchFeed: ch(
		"uiPlugins:watchFeed",
		"desktop",
	)<{ name: string; feed: string; subscriptionId: string }, void>("domain"),
	uiPluginsUnwatchFeed: ch("uiPlugins:unwatchFeed", "desktop")<{ subscriptionId: string }, void>("domain"),
	/** 读指定插件最新已接收的整份状态；未启用、未信任时读空。 */
	uiPluginsReadState: ch(
		"uiPlugins:readState",
		"desktop",
	)<{ name: string }, Record<string, unknown>>({ name: input.text }),
	/** 批量提交小状态修改；成功表示主进程已接收，磁盘写入另行合批。 */
	uiPluginsWriteState: ch(
		"uiPlugins:writeState",
		"desktop",
	)<{ name: string; changes: UiPluginStateChange[] }, { ok: true } | { ok: false; error: string }>("domain"),
} as const;

/** Each control action is bound to the observed desktop epoch, slot and saved target. */
const remoteRecordRules = {
	epoch: input.id,
	generation: input.nonNegativeInt,
	connectionId: input.id,
};

/** Desktop-owned connection control; never forwarded to a remote business handler. */
export const REMOTE_CHANNELS = {
	remoteReportDiagnostic: ch(
		"remote:reportDiagnostic",
		"desktop",
	)<RendererRemoteDiagnosticReport, void>({
		kind: input.oneOf(...RENDERER_REMOTE_DIAGNOSTICS),
		connectionId: input.nullable(input.id),
	}),
	remoteListSshAliases: ch("remote:listSshAliases", "desktop")<void, SshAliasDiscovery>(),
	remoteAuthGuide: ch(
		"remote:authGuide",
		"desktop",
	)<{ environment: EnvironmentRef }, RemoteAuthGuide>("domain"),
	remoteGetCatalog: ch("remote:catalog", "desktop")<void, RemoteCatalogSnapshot>(),
	remoteSetStartupAutoConnect: ch(
		"remote:setStartupAutoConnect",
		"desktop",
	)<RemoteStartupAutoConnectCommand, RemoteCatalogSnapshot>({
		epoch: input.id,
		connectionId: input.id,
		recordRevision: input.nonNegativeInt,
		startupAutoConnect: input.boolean,
	}),
	remoteAdd: ch(
		"remote:add",
		"desktop",
	)<RemoteAddCommand, { connectionId: string; catalog: RemoteCatalogSnapshot }>({
		epoch: input.id,
		generation: input.nonNegativeInt,
		catalogRevision: input.nonNegativeInt,
		alias: input.id,
	}),
	remoteResetCatalog: ch(
		"remote:resetCatalog",
		"desktop",
	)<{ epoch: string; token: string }, RemoteCatalogSnapshot>({ epoch: input.id, token: input.id }),
	remoteStopService: ch(
		"remote:stopService",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remotePreflight: ch(
		"remote:preflight",
		"desktop",
	)<RemoteRecordCommand, SshPreflight | null>(remoteRecordRules),
	remoteForget: ch(
		"remote:forget",
		"desktop",
	)<RemoteRemoveCommand, RemoteCatalogSnapshot>({
		...remoteRecordRules,
		recordRevision: input.nonNegativeInt,
	}),
	remoteCheckOperation: ch(
		"remote:checkOperation",
		"desktop",
	)<{ operationId: string }, MutationReceipt>({ operationId: input.id }),
	remoteDismissOperation: ch(
		"remote:dismissOperation",
		"desktop",
	)<{ operationId: string }, void>({ operationId: input.id }),
	remoteGetStatus: ch("remote:status", "desktop")<void, RemoteConnectionStatus>(),
	remotePrepareInstall: ch(
		"remote:prepareInstall",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteInstall: ch(
		"remote:install",
		"desktop",
	)<RemoteTokenCommand, RemoteConnectionStatus>({
		...remoteRecordRules,
		token: input.id,
	}),
	remoteConfirmTarget: ch(
		"remote:confirmTarget",
		"desktop",
	)<RemoteTokenCommand, RemoteConnectionStatus>({
		...remoteRecordRules,
		token: input.id,
	}),
	remoteConnect: ch(
		"remote:connect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteReconnect: ch(
		"remote:reconnect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
	remoteDisconnect: ch(
		"remote:disconnect",
		"desktop",
	)<RemoteRecordCommand, RemoteConnectionStatus>(remoteRecordRules),
} as const;

/** 已表化通道全集（分批迁移，终态 = 全部 invoke 通道） */
export const STORAGE_STARTUP_CHANNELS = {
	storageStartupGet: ch("storageStartup:get", "desktop")<void, StorageStartupState>(),
	storageStartupAct: ch(
		"storageStartup:act",
		"desktop",
	)<{ action: StorageStartupAction }, void>({
		action: input.oneOf("scan", "back", "copy", "empty", "adopt", "retry", "cancel", "exit"),
	}),
} as const;

const channelPageLimit: InputRule<number> = {
	validate(value) {
		if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 1 || value > 100)
			throw new Error("Invalid execution request arguments");
	},
};

export const COLLABORATION_CHANNELS = {
	postChannelMessage: ch(
		"collaboration:postChannelMessage",
		"environment",
		"mutation",
	)<ChannelHumanPostRequest, ChannelHumanPostOutcome>({
		databaseId: input.id,
		projectRoot: input.id,
		topic: input.id,
		requestId: input.id,
		body: input.text,
	}),
	confirmChannelPost: ch(
		"collaboration:confirmChannelPost",
		"environment",
		"read",
	)<ChannelHumanPostLookup, ChannelHumanPostConfirmation>({
		databaseId: input.id,
		projectRoot: input.id,
		topic: input.id,
		requestId: input.id,
	}),
	getChannelDirectory: ch(
		"collaboration:getChannelDirectory",
		"environment",
		"read",
	)<ChannelDirectoryQuery, ChannelDirectoryPage>({
		filter: input.optional(input.oneOf("active", "archived", "all")),
		cursor: input.optional(input.id),
		limit: input.optional(channelPageLimit),
	}),
	getChannelHistory: ch(
		"collaboration:getChannelHistory",
		"environment",
		"read",
	)<ChannelHistoryRequest, ChannelHistoryPage>({
		databaseId: input.id,
		projectRoot: input.id,
		topic: input.id,
		cursor: input.optional(input.id),
		limit: input.optional(channelPageLimit),
		after: input.optional(input.id),
	}),
} as const;

export const CHANNEL_TABLE = {
	...COLLABORATION_CHANNELS,
	...STORAGE_STARTUP_CHANNELS,
	...REMOTE_CHANNELS,
	...SESSION_CHANNELS,
	...SETTINGS_CHANNELS,
	...PACKAGE_CATALOG_CHANNELS,
	...PACKAGES_CHANNELS,
	...MCP_CHANNELS,
	...APP_CHANNELS,
	...LAN_CHANNELS,
	...EXTENSION_DIALOG_CHANNELS,
	...UI_PLUGINS_CHANNELS,
} as const;

export type ChannelTable = typeof CHANNEL_TABLE;

/** invoke API 形状推导（表 key = PiApi 方法名；void 参数 → 零参调用） */
export type InvokeApi<T extends Record<string, AnyChannelDef>> = {
	[K in keyof T]: T[K]["args"] extends void
		? () => Promise<T[K]["ret"]>
		: (args: T[K]["args"]) => Promise<T[K]["ret"]>;
};

/** main 侧 handler 形状（handler 构造点 satisfies 校验 args/ret） */
export type InvokeHandlers<T extends Record<string, AnyChannelDef>> = {
	[K in keyof T]: T[K]["args"] extends void
		? () => T[K]["ret"] | Promise<T[K]["ret"]>
		: (args: T[K]["args"]) => T[K]["ret"] | Promise<T[K]["ret"]>;
};

/** 表 → 通道字符串映射（值维度） */
function channelsFromTable<T extends Record<string, AnyChannelDef>>(
	table: T,
): { [K in keyof T]: T[K]["channel"] } {
	return Object.fromEntries(Object.entries(table).map(([key, def]) => [key, def.channel])) as {
		[K in keyof T]: T[K]["channel"];
	};
}

/** Payload is a type-only slot like invoke args/ret; void requires an explicit runtime marker. */
function subscription<P, S extends ChannelScope = "environment">(scope: S = "environment" as S) {
	return <const A extends string, const C extends string>(
		alias: A,
		channel: C,
		...noPayload: [P] extends [ReturnType<() => void>] ? [true] : []
	) =>
		({ alias, channel, scope, noPayload: noPayload[0] ?? false }) as {
			alias: A;
			channel: C;
			payload: P;
			scope: S;
			noPayload: boolean;
		};
}

/** A live, settled task outcome, independent of OS notification preferences. */
export interface TaskVoiceOutcome {
	source: "session" | "scheduled";
	status: "completed" | "failed";
	sessionId?: string;
}

/** Sole subscription definition: API key + explicit legacy alias + channel + payload type. */
export const SUBSCRIPTION_TABLE = {
	onMemoryChanged: subscription<null, "desktop">("desktop")("MemoryChanged", "memory:changed"),
	onScheduleChanged: subscription<null>()("ScheduleChanged", "schedule:changed"),
	onLoginCallback: subscription<{ loginId: string; url: string }, "desktop">("desktop")(
		"LoginCallback",
		"loginCallback:received",
	),
	onChannelDataChanged: subscription<import("./collaboration-channels").ChannelDataChange>()(
		"ChannelDataChanged",
		"channel:dataChanged",
	),
	onSessionCatalogChanged: subscription<import("./session-catalog").SessionCatalogChange>()(
		"SessionCatalogChanged",
		"session:catalogChanged",
	),
	onTaskNotificationClick: subscription<import("./task-notifications").TaskNotificationClick, "desktop">(
		"desktop",
	)("TaskNotificationClick", "notifications:clicked"),
	onTaskVoiceOutcome: subscription<TaskVoiceOutcome, "desktop">("desktop")(
		"TaskVoiceOutcome",
		"tasks:voiceOutcome",
	),
	onStorageStartup: subscription<StorageStartupState, "desktop">("desktop")(
		"StorageStartup",
		"storageStartup:changed",
	),
	onRemoteCatalog: subscription<RemoteCatalogSnapshot, "desktop">("desktop")(
		"RemoteCatalog",
		"remote:catalogChanged",
	),
	onRemoteConnectionStatus: subscription<RemoteConnectionStatus, "desktop">("desktop")(
		"RemoteConnectionStatus",
		"remote:statusChanged",
	),
	onProviderLoginEvent: subscription<LoginEventPayload>()("SettingsLoginEvent", "settings:loginEvent"),
	onSkillRefresh: subscription<SkillRefreshEvent>()("SkillRefresh", "skills:refresh"),
	onMcpServersChanged: subscription<McpServersChangedPayload>()("McpServersChanged", "mcp:serversChanged"),
	onChannelSubscriptionsChanged: subscription<ChannelSubscriptionsSnapshot>()(
		"ChannelSubscriptionsChanged",
		"channel:subscriptionsChanged",
	),
	onUiPluginsEvent: subscription<UiPluginsEventPayload, "desktop">("desktop")(
		"UiPluginsEvent",
		"uiPlugins:event",
	),
	onUiPluginFeedChanged: subscription<UiPluginFeedEvent, "desktop">("desktop")(
		"UiPluginFeedChanged",
		"uiPlugins:feedChanged",
	),
	onQuitRequested: subscription<{ requestId: string | null }, "desktop">("desktop")(
		"QuitRequested",
		"app:quit-requested",
	),
	onUpdateEvent: subscription<UpdateState, "desktop">("desktop")("UpdateEvent", "update:event"),
	onEvent: subscription<SessionEventEnvelope>()("Event", "pi:event"),
	onPermissionRequest: subscription<PermissionRequest>()("PermissionRequest", "pi:permission-request"),
	onPermissionResolved: subscription<PermissionResolved>()("PermissionResolved", "pi:permission-resolved"),
	onTrustResolved: subscription<TrustResolved>()("TrustResolved", "pi:trustResolved"),
	onTrustRequest: subscription<TrustRequest>()("TrustRequest", "pi:trust-request"),
	onExtensionDialogRequest: subscription<ExtensionDialogRequest>()(
		"ExtensionDialogRequest",
		"pi:extension-dialog-request",
	),
	onExtensionDialogResolved: subscription<ExtensionDialogResolved>()(
		"ExtensionDialogResolved",
		"pi:extension-dialog-resolved",
	),
	onExtensionNotify: subscription<ExtensionNotifyEvent>()("ExtensionNotify", "pi:extension-notify"),
	onExtensionEditorText: subscription<ExtensionEditorTextEvent>()(
		"ExtensionEditorText",
		"pi:extension-editor-text",
	),
} as const;

export type SubscriptionApi<T extends Record<string, { payload: unknown }>> = {
	[K in keyof T]: (
		cb: T[K]["payload"] extends void ? () => void : (payload: T[K]["payload"]) => void,
	) => () => void;
};
export type SubscriptionChannel = (typeof SUBSCRIPTION_TABLE)[keyof typeof SUBSCRIPTION_TABLE]["channel"];
export type SubscriptionPayload<C extends SubscriptionChannel> = {
	[K in keyof typeof SUBSCRIPTION_TABLE as (typeof SUBSCRIPTION_TABLE)[K]["channel"]]: (typeof SUBSCRIPTION_TABLE)[K]["payload"];
}[C];

const EVENT_CHANNELS = Object.fromEntries(
	Object.values(SUBSCRIPTION_TABLE).map((def) => [def.alias, def.channel]),
) as {
	[K in keyof typeof SUBSCRIPTION_TABLE as (typeof SUBSCRIPTION_TABLE)[K]["alias"]]: (typeof SUBSCRIPTION_TABLE)[K]["channel"];
};

/** 全通道字符串常量：main→renderer 事件通道 + 表化 invoke（key = PiApi 方法名） */
export const IpcChannels = Object.freeze({
	...EVENT_CHANNELS,
	...channelsFromTable(CHANNEL_TABLE),
});
