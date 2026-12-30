import { randomUUID } from "node:crypto";
import { existsSync, statSync } from "node:fs";
import { mkdir, mkdtemp, open, readFile, realpath, rm, stat, unlink } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Model, ThinkingLevel } from "@earendil-works/pi-ai";
import { getSupportedThinkingLevels } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type CreateAgentSessionResult,
	createAgentSession,
	type DefaultResourceLoader,
	type ExtensionError,
	getAgentDir,
	hasTrustRequiringProjectResources,
	type InlineExtension,
	loadSkillsFromDir,
	ModelRuntime,
	ProjectTrustStore,
	resizeImage,
	type SessionEntry,
	SessionManager,
	SettingsManager,
	type SettingsManager as SettingsManagerType,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import type {
	AvailableModel,
	ChannelDirectoryPage,
	ChannelDirectoryQuery,
	ChannelHistoryPage,
	ChannelHistoryRequest,
	ChannelHumanPostConfirmation,
	ChannelHumanPostLookup,
	ChannelHumanPostOutcome,
	ChannelHumanPostRequest,
	ChannelSubscriptionsSnapshot,
	ChannelWakePause,
	ContextUsageInfo,
	CreateSessionOptions,
	ExtensionDialogRequest,
	ExtensionDialogResolved,
	ExtensionDialogRespond,
	ExtensionEditorTextEvent,
	ExtensionNotifyEvent,
	ImageInput,
	LanGoalBody,
	LanPromptDisposition,
	LoadedResources,
	LoginEventPayload,
	McpConfigListResult,
	McpMutationResult,
	McpServersChangedPayload,
	McpUpsertInput,
	PendingInteractions,
	PendingMessage,
	PendingMessageAction,
	PendingMessageActionResult,
	PermissionAnswer,
	PermissionMode,
	PermissionRequest,
	PermissionResolved,
	QuotaInfo,
	ReferenceImage,
	ScheduleCommand,
	ScheduledPlan,
	ScheduleRun,
	ScheduleSnapshot,
	SessionCloseIntent,
	SessionEvent,
	SessionGoalInput,
	SessionMediaJob,
	SessionMessage,
	SessionMeta,
	SessionStats,
	SlashCommandInfo,
	SubagentInfo,
	TrustAnswer,
	TrustRequest,
	TrustResolved,
} from "@percho/shared";
import {
	applySubagentSnapshot,
	COLLABORATION_CHANNELS,
	type ComposerDocument,
	composerDocumentFromText,
	composerDocumentText,
	formatSkillCommand,
	isComposerCommand,
	isMcpReconnectable,
	isModelVisible,
	MEMORY_PLAN_ID,
	type MemoryCommand,
	type MemoryTask,
	parseComposerDocument,
	parseExpandedSkillInvocation,
	projectMcpRuntime,
	type QueuedInput,
	type QueuedMessages,
	REMOTE_DAILY_UNAVAILABLE,
	readComposerDocument,
	reduceTaskRun,
	type SkillRefreshEvent,
	SUBAGENT_REPORT_BLOCKED_NOTICE,
	scheduleIssue,
	type TaskRunState,
	type TodoItem,
	todosFromBranch,
} from "@percho/shared";
import { SCHEDULE_SKILL } from "./agent-docs";
import { ChannelSubscriptionRegistry } from "./channel-subscriptions";
import { Emitter } from "./emitter";
import { isGitUnavailableError } from "./git";
import { isLocalNavigationSession } from "./lan/navigation";
import type { LanGoalSourceChange } from "./lan/server";
import { LanSubagentSource } from "./lan/subagent-source";
import { LanWriteDenied } from "./lan/submissions";
import { createLogger } from "./log";
import {
	importMcpServers,
	listMcpServers,
	type McpConfigMutationContext,
	removeMcpServer,
	upsertMcpServer,
} from "./mcp/config-store";
import { McpConnectionHost } from "./mcp/connection-host";
import { McpRuntimeStore } from "./mcp/runtime-store";
import { core, memoryExtension, memoryTools } from "./memory/chat";
import { MemoryService } from "./memory/service";
import { PackageAdmin } from "./packages/admin";
import { loadPermissionConfig } from "./permissions";
import {
	makePermissionGateExtension,
	type PermissionConfirm,
	type PermissionModeRef,
} from "./permissions/extension";
import { PermissionGate } from "./permissions/gate";
import { validateProjectDirectory, validateProjectReference } from "./project/directory";
import { walkProjectFiles } from "./project/files";
import { projectFoldersContext } from "./project/folders-context";
import { resolveProjectTrust, TrustGate } from "./project/trust";
import { ProjectResourceLoader } from "./project/trust-loader";
import { addAllowedPattern, addWorkspaceRoot } from "./project/workspace-store";
import { RUNTIME_MESSAGE_BYTES } from "./runtime/frames";
import { cancelScheduled, scheduledRunId } from "./schedule/admission";
import type { CaptureScheduleDelivery } from "./schedule/engine";
import { scanScheduledSession } from "./schedule/replay";
import { type ScheduledCreation, ScheduledSessions } from "./schedule/sessions";
import { scheduleTools } from "./schedule/tools";
import { ArchiveSourceUnavailableError, readSessionHeaderId, SessionArchiveService } from "./session/archive";
import { audioReadTool } from "./session/audio-read";
import { AutomaticDelivery, type DeliveryContext, type DeliveryResult } from "./session/automatic-delivery";
import { SessionCatalog } from "./session/catalog";
import { catalogFingerprint } from "./session/catalog-summary";
import {
	composerInputBridge,
	composerQueueDocument,
	composerQueueText,
	projectComposerMessage,
} from "./session/composer-input";
import { SessionControlStore } from "./session/control-store";
import { SessionDeletionCleanup, sourceExists } from "./session/delete-cleanup";
import { slimBulkyEvent, slimMessageUpdate } from "./session/event-slim";
import { ExtensionDialogHost } from "./session/extension-dialog-host";
import { SessionFileOperations } from "./session/file-operations";
import { goalExtension, SessionGoals } from "./session/goal";
import { goalSubmission, readGoalRecord, restoredGoalRecord } from "./session/goal-record";
import { type SelectedHistory, SessionHistoryPager } from "./session/history-pager";
import { SessionHydrationGate } from "./session/hydration-gate";
import { LiveTranscript } from "./session/live-transcript";
import { maintenancePaths } from "./session/maintenance-paths";
import { liveMarkdownImages, markdownImages } from "./session/markdown-images";
import { displayImageEntryIds, inlineSessionAssets } from "./session/media-entries";
import { readMediaFile } from "./session/media-file";
import { prepareMediaFork } from "./session/media-fork";
import { SessionMediaMaintenanceJobs } from "./session/media-maintenance-jobs";
import { SessionMediaTransactions } from "./session/media-maintenance-transactions";
import { SessionMediaStore } from "./session/media-store";
import {
	blockImages,
	blockText,
	type RawMessage,
	readSessionBranchFromContent,
	readSessionMessagesFromContent,
	resolveForkEntryId,
	resolveRecallEntryId,
	toBranchSessionMessages,
} from "./session/messages";
import { autoNameSession, nameSessionFromText } from "./session/naming";
import { messageAudio, NativeAudio, readAudio, supportsAudio } from "./session/native-audio";
import { openSessionFile } from "./session/open-session-file";
import { SessionProjectDeletion } from "./session/project-deletion";
import { EventRateTracker } from "./session/rates";
import { exportReadOnlyHtml } from "./session/read-only-html";
import { ReadOnlySessionView } from "./session/read-only-view";
import {
	type EventForwarder,
	type RegisteredSession,
	releaseEntryResources,
	SessionRegistry,
	type WritableRegisteredSession,
} from "./session/registry";
import { renameSessionFile } from "./session/rename";
import { readAppendableSessionHeader, readSessionHeader } from "./session/session-header";
import { emitSessionShutdown } from "./session/shutdown";
import { KeyedSingleFlight } from "./session/single-flight";
import { SessionSourceSnapshots } from "./session/source-snapshot";
import { StreamGuard } from "./session/stream-guard";
import { measureSessionSwitch, recordSessionSwitchPayload } from "./session/switch-diagnostics";
import { SessionTraces } from "./session/traces";
import { makeUiContext } from "./session/ui-context";
import { CacheWarmingSettings } from "./settings/cache-warming";
import {
	codemodeSessionOptions,
	readCodemodeConfig,
	writeCodemodeEnabled,
	writeCodemodeOnly,
} from "./settings/codemode";
import { LoginService } from "./settings/login";
import { modelDiagnosticMessage } from "./settings/model-diagnostics";
import { ModelPrefsService } from "./settings/model-prefs";
import { makeQuotaService } from "./settings/quota";
import { SettingsService } from "./settings/settings";
import { slashCommandsForLoader, slashCommandsForSession } from "./slash-commands";
import { canonicalSubagentFile, inside } from "./storage/path-policy";
import { privateDirectory } from "./storage/private-directory";
import type { LocalSessionPaths } from "./storage/session-paths";
import { makeAskUserTool } from "./tools/ask-user";
import { readChannelWatchEnabled, writeChannelWatchEnabled } from "./tools/channel-watch";
import { ChannelBackendHost } from "./tools/channels/backend-host";
import { type ChannelsExtensionOptions, makeChannelsExtension } from "./tools/channels/extension";
import { ChannelPostRejectedError } from "./tools/channels/post-rejected";
import { resolveChannelProject } from "./tools/channels/project";
import { CHANNEL_POST_RULES } from "./tools/channels/prompt";
import { ChannelDatabaseService, ChannelService } from "./tools/channels/service";
import type { ChannelNotificationSnapshotEntry } from "./tools/channels/types";
import { ChannelWakeCoordinator } from "./tools/channels/wake-coordinator";
import { makeCompactionGuardExtension } from "./tools/compaction-guard";
import { createCompactionRequestPolicy } from "./tools/compaction-guard/request-policy";
import { makeShowChartTool } from "./tools/show-chart";
import {
	discoverAgents,
	isSubagentSessionPath,
	makeSubagentTool,
	subagentSessionsRoot,
} from "./tools/subagent";
import { SubagentGroup } from "./tools/subagent/group";
import { applySubagentMutex, resolveSubagentPreferBuiltin } from "./tools/subagent/mutex";
import { makeSubagentReportsExtension } from "./tools/subagent/reports";
import type { SubagentRunHandle } from "./tools/subagent/runner";
import { makeSubagentControlTools } from "./tools/subagent/tool";
import { makeTodoTool } from "./tools/todo";
import { makeTodoReminderExtension } from "./tools/todo-reminder";
import { makeUiResultsExtension } from "./tools/ui-results";
import { makeWebFetchTool } from "./tools/webfetch";
import { makeWebSearchTool, readWebSearchOverride } from "./tools/websearch";

export type { InlineExtension, LoadSkillsResult } from "@earendil-works/pi-coding-agent";
export type { ResizeMediaImage } from "./session/media-file";

const log = createLogger("backend");

export interface PiBackendOptions {
	/** 可注入隔离媒体仓库，不改变SDK agentDir或正式用户配置。 */
	sessionMediaStore?: SessionMediaStore;
	/** Desktop-only imported session path compatibility, installed before any session opens. */
	localSessionPaths?: LocalSessionPaths;
	/** 远端仅为显式媒体维护批准agent会话根，不重定向普通open路径。 */
	maintenanceSessionRoot?: string;
	/** 默认工作目录（createSession 未指定时使用） */
	defaultCwd?: string;
	/** Independent remote host validates literal directories before new execution. */
	validateWorkspace?: boolean;
	/** Native audio is opt-in for the local workbench only. */
	nativeAudio?: boolean;
	/** Remote hosts prohibit writable sessions in this private agent's daily directory. */
	disabledDailyAgentDir?: string;
	/** SDK 工具选择；缺省继承配置，普通名称为允许清单，纯 +name/-name 在默认集合上增删。 */
	tools?: string[];
	/** 当前宿主随版本分发的 Percho 手册绝对目录。 */
	agentDocsDir?: string;
	/** 当前执行环境的随包技能目录，仅供主会话发现。 */
	builtinSkillsDir?: string;
	/** 额外自定义工具 */
	customTools?: ToolDefinition[];
	/** 是否启用权限确认门控（false 时 confirm 直接通过） */
	permissionGates?: boolean;
	/** 是否注册内置权限门控扩展（false 时逐工具规则不生效；用户换用自己的权限扩展时关闭）。permissionGates=false 时强制不注册 */
	permissionExtension?: boolean;
	/** 是否启用项目信任门控（false 时所有项目自动信任，项目资源直接加载；供无人值守场景用） */
	projectTrust?: boolean;
	/** 是否内置 webfetch 工具（默认 true）；传对象可配置 CIDR 放行 */
	webFetch?: boolean | { allowRanges?: string[] };
	/** 内置 subagent 优先于第三方 subagent 扩展（默认 true） */
	subagentPreferBuiltin?: boolean;
	/**
	 * 桌面端集成（Electron 专用；纯 CLI 环境不传）：
	 * appendSystemPrompt = 追加进每次会话系统提示词的段落（如「你运行在 Percho 桌面端，界面可被 UI 插件定制」）；
	 * additionalSkillPaths = 额外技能目录（如随包分发的 percho-ui-plugin skill，描述原生进可用技能清单）。
	 */
	desktopIntegration?: {
		appendSystemPrompt: string[];
		additionalSkillPaths: string[];
		loadProjectFolders?: (cwd: string) => Promise<readonly string[]>;
	};
	/**
	 * 打开外部链接（官方内置扩展用；桌面端传 `shell.openExternal`）：
	 * 目前是 MCP 的 OAuth 授权页（spec §4.2）。缺省 → 官方内置扩展自行回落到平台默认浏览器。
	 */
	openExternal?: (url: string) => void | Promise<void>;
}

/**
 * PiBackend：pi SDK 的唯一适配层（门面）。不依赖 Electron，
 * 主进程与（未来的）独立 server 均可复用。
 *
 * 领域实现拆在同包模块（各文件单一职责）：
 * - slash-commands.ts     斜杠命令清单（内置/模板/skill/扩展）
 * - session/messages.ts   pi 消息 → SessionMessage 解析与 entryId 配对（fork/recall/回放共用）
 * - packages/admin.ts     社区包安装/卸载/搜索 + 会话热重载
 * - project/trust-loader.ts 两阶段项目资源加载 + 信任决策
 * - session/traces.ts     会话事件 trace 生命周期
 * - emitter.ts            泛型订阅/分发原语（9 套事件管线共用）
 * - settings/quota.ts     opencode-go 套餐额度（TTL 缓存 + 官方 API）
 */
type WakeDirectory = { cwd: string; dev: bigint; ino: bigint };
type LanCreation = { verify: () => Promise<void>; check: () => void; record: (id: string) => void };

type AutomaticChannelRun = {
	state?: TaskRunState;
	outcome?: "completed" | "failed";
	human: boolean;
	priorUserTimestamps: number[];
	humanCandidates: Set<number>;
	notification: { id: string; root: string; entries: ChannelNotificationSnapshotEntry[] };
	notified?: boolean;
};

type SessionReloadReport = {
	reloaded: number;
	skipped: Array<{ sessionId: string; reason: "streaming" | "compacting" | "failed" }>;
};

export class PiBackend {
	private mcpRestartRequired = false;
	private readonly registry = new SessionRegistry();
	private memory?: MemoryService;
	private readonly memoryChanged = new Emitter<null>();
	async startMemory(directory = join(getAgentDir(), "memory")) {
		this.assertRunning();
		if (this.options.validateWorkspace || this.options.disabledDailyAgentDir)
			throw new Error("Memory unavailable on remote hosts");
		if (this.memory) return;
		const memory = new MemoryService({
			directory,
			agentDir: getAgentDir(),
			runtime: () => this.getModelRuntime(),
			changed: () => this.memoryChanged.emit(null),
			list: () => this.listAllSessions(),
			accessible: async (file, id) => {
				await (await this.archives()).assertOpen(file, id);
			},
			finished: (task) => {
				if (task.runId)
					void this.schedules?.engine
						.patchRun(task.runId, this.memoryResult(task))
						.catch((error) => log.warn("Memory schedule result failed", error));
			},
		});
		await memory.start();
		this.memory = memory;
		if (this.schedules) memory.schedulerReady();
	}
	private localMemory() {
		this.assertRunning();
		if (!this.memory) throw new Error("Memory service unavailable");
		return this.memory;
	}
	async getMemoryModel() {
		return this.localMemory().currentModel();
	}
	async previewMemory(range: import("@percho/shared").MemoryRange) {
		return this.localMemory().preview(range);
	}
	async memoryLog(id: string) {
		return this.localMemory().log(id);
	}
	async memorySource(id: string) {
		return this.localMemory().source(id);
	}
	async getMemory() {
		return this.localMemory().snapshot();
	}
	private memoryResult(task: MemoryTask): Partial<ScheduleRun> {
		return {
			status: task.status === "done" ? "done" : task.status === "paused" ? "stopped" : "failed",
			summary: [`${task.completed}/${task.total}`, task.error || task.summary].filter(Boolean).join(" · "),
		};
	}
	async memoryCommand(command: MemoryCommand) {
		const memory = this.localMemory();
		if (command.action === "time") {
			if (!memory.enabled || !this.schedules) throw new Error("Schedule unavailable");
			await this.schedules.engine.syncMemory(memory.host.directory, true, command.time);
			return memory.snapshot();
		}
		const result = await memory.command(command);
		if (command.action === "enable" || command.action === "disable")
			await this.schedules?.engine.syncMemory(memory.host.directory, memory.enabled);
		return result;
	}
	onMemoryChanged(handler: (payload: null) => void) {
		return this.memoryChanged.subscribe(handler);
	}
	private schedules?: ScheduledSessions;
	private readonly scheduleChanged = new Emitter<null>();
	private readonly scheduledResult = new Emitter<{ plan: ScheduledPlan; run: ScheduleRun }>();

	/** Only installed by the local desktop, after notification and interaction handlers are listening. */
	async startSchedules(captureDelivery?: CaptureScheduleDelivery): Promise<void> {
		this.assertRunning();
		if (this.schedules) return;
		if (this.options.validateWorkspace || this.options.disabledDailyAgentDir)
			throw new Error("Scheduling is unavailable on remote hosts");
		// The engine recovers runs serially. Reuse each unchanged transcript during
		// startup only; do not keep the recovery graph for the life of the backend.
		const recovery = new Map<
			string,
			{ fingerprint: string; scan: ReturnType<typeof scanScheduledSession> }
		>();
		const readReplay = async (file: string, sessionId: string, recover: boolean) => {
			const key = `${file}\0${sessionId}`;
			const cached = recovery.get(key);
			if (!cached && !recover) return scanScheduledSession(file, sessionId, false);
			const fingerprint = catalogFingerprint(await stat(file));
			if (cached?.fingerprint === fingerprint) return cached.scan;
			const scan = scanScheduledSession(file, sessionId, recover, fingerprint);
			if (recover) recovery.set(key, { fingerprint, scan });
			return scan;
		};
		const schedules = new ScheduledSessions({
			memoryEnabled: () => !!this.memory?.enabled,
			memoryRun: async (id) => {
				await this.localMemory().submit({ kind: "consolidate", runId: id });
			},
			dir: getAgentDir(),
			registry: this.registry,
			writable: (id) => {
				const entry = this.requireWritable(id);
				if (
					this.archiveFrozen.has(entry) ||
					this.sessionDisposals.has(entry) ||
					this.deletingSessions.has(id)
				)
					throw new Error(scheduleIssue("unavailable"));
				return entry;
			},
			checkProject: (cwd) => {
				this.assertRunning();
				this.options.localSessionPaths?.assertCwd(cwd);
				if (
					this.trustStore.get(cwd) === false ||
					(this.options.projectTrust !== false && !this.isProjectTrusted(cwd))
				)
					throw new Error(scheduleIssue("trustRequired"));
			},
			checkTarget: async (target) => {
				const file = this.options.localSessionPaths?.resolveFile(target.sessionFile) ?? target.sessionFile;
				if (!existsSync(file)) throw new Error(scheduleIssue("missing"));
				const archives = await this.archives();
				try {
					await archives.assertOpen(file, target.sessionId);
				} catch (cause) {
					throw new Error(
						scheduleIssue(archives.peek(target.sessionId, file)?.archived ? "archived" : "unavailable"),
						{ cause },
					);
				}
			},
			readSettings: async ({ sessionId, sessionFile }) => {
				const file = this.options.localSessionPaths?.resolveFile(sessionFile) ?? sessionFile;
				await (await this.archives()).assertOpen(file, sessionId);
				const { model, thinkingLevel } = (await readReplay(file, sessionId, false)).settings;
				if (!model) return;
				const permission = await this.sessionControls.permission(sessionId, file);
				return { ...model, thinkingLevel, permission };
			},
			stopped: (id) => this.wakePauses.get(id)?.reason === "stopped",
			revokePermissions: (files) => this.sessionControls.revokePermissions(files),
			setPermission: async (entry, mode, current) => {
				const file = entry.session.sessionFile;
				if (!file) throw new Error("Session identity is unavailable");
				const saved = await this.sessionControls.permission(entry.session.sessionId, file);
				if (!current()) return;
				if (saved !== mode || entry.modeRef.current !== mode || this.permissionWrites.has(entry))
					await this.writeSessionPermission(entry, mode, current);
			},
			model: async (settings) => {
				if (!settings) throw new Error(scheduleIssue("modelUnavailable"));
				const runtime = await this.getModelRuntime();
				const model = runtime.getModel(settings.provider, settings.modelId);
				if (!model || !(await runtime.checkAuth(settings.provider))) {
					throw new Error(scheduleIssue("modelUnavailable"));
				}
				if (
					settings.thinkingLevel &&
					!getSupportedThinkingLevels(model).includes(settings.thinkingLevel as ThinkingLevel)
				)
					throw new Error(scheduleIssue("unsupportedLevel"));
				return model;
			},
			recover: async (run) => {
				if (run.planId === MEMORY_PLAN_ID) {
					const task = this.memory?.snapshot().tasks.find((t) => t.runId === run.id);
					if (!task) return;
					return task.status === "queued" || task.status === "running"
						? { status: "running" }
						: this.memoryResult(task);
				}
				if (!run.session) return;
				const { sessionFile, sessionId } = run.session;
				const file = this.options.localSessionPaths?.resolveFile(sessionFile) ?? sessionFile;
				return (await readReplay(file, sessionId, true)).recover(run);
			},
			create: (options, creation) => this.createSession(options, creation),
			open: (target, cwd) => this.openSession(target.sessionFile, true, this.checkWakeDirectory(cwd)),
			release: (entry) => this.scheduleBackgroundCleanup(entry),
			changed: () => this.scheduleChanged.emit(null),
			finished: (plan, run) => this.scheduledResult.emit({ plan, run }),
			captureDelivery,
		});
		this.schedules = schedules;
		try {
			await schedules.start();
			if (this.memory) await schedules.engine.syncMemory(this.memory.host.directory, this.memory.enabled);
			this.memory?.schedulerReady();
		} catch (error) {
			this.schedules = undefined;
			await schedules.engine.stop();
			throw error;
		} finally {
			recovery.clear();
		}
		const waiting = (req: { sessionId: string; id: string }) =>
			schedules.turns.interaction(req.sessionId, req.id, true);
		const resolved = (req: { sessionId: string; requestId: string }) =>
			schedules.turns.interaction(req.sessionId, req.requestId, false);
		this.onPermissionRequest(waiting);
		this.onPermissionResolved(resolved);
		this.onExtensionDialogRequest(waiting);
		this.onExtensionDialogResolved(resolved);
	}

	suspendSchedules(): void {
		this.schedules?.engine.suspend();
	}
	async resumeSchedules(): Promise<void> {
		await this.schedules?.engine.resume();
	}
	async getSchedule(): Promise<ScheduleSnapshot> {
		if (!this.schedules) throw new Error("Scheduling is unavailable");
		return this.schedules.snapshot();
	}
	async scheduleCommand(command: ScheduleCommand): Promise<ScheduleSnapshot> {
		this.assertRunning();
		if (!this.schedules) throw new Error("Scheduling is unavailable");
		return this.schedules.command(command);
	}
	onScheduleChanged(handler: (payload: null) => void) {
		return this.scheduleChanged.subscribe(handler);
	}
	onScheduledRunFinished(handler: (result: { plan: ScheduledPlan; run: ScheduleRun }) => void) {
		return this.scheduledResult.subscribe(handler);
	}
	isScheduledSessionRunning(sessionId: string) {
		return this.schedules?.turns.owns(sessionId) ?? false;
	}
	private readonly cacheWarming = new CacheWarmingSettings(getAgentDir, () =>
		this.registry
			.list()
			.filter((entry) => !entry.readOnly)
			.map((entry) => entry.session),
	);
	private stopping = false;
	private shutdownPromise?: Promise<void>;
	private readonly creationFlights = new Set<Promise<unknown>>();
	/** 待发送消息的进程内身份：同一个 SDK 消息对象恒等，供逐条操作与气泡认领定位。 */
	private readonly pendingIds = new WeakMap<object, string>();
	private pendingSeq = 0;
	private readonly constructionGates = new Set<PermissionGate>();
	private readonly constructionDialogs = new Set<ExtensionDialogHost>();
	private readonly shutdownFailures: unknown[] = [];
	private shutdownAborts: Promise<PromiseSettledResult<void>[]> = Promise.resolve([]);
	private shutdownChannels?: Promise<PromiseSettledResult<void>[]>;
	private stopChannels(): Promise<PromiseSettledResult<void>[]> {
		this.deletionCleanup.stop();
		if (!this.shutdownChannels) {
			const closing = [...this.channelServices.values()].map((service) => {
				try {
					return service.close();
				} catch (error) {
					return Promise.reject(error);
				}
			});
			this.channelServices.clear();
			if (this.channelDatabase) closing.push(this.channelDatabase.close());
			this.shutdownChannels = Promise.allSettled(closing);
		}
		return this.shutdownChannels;
	}
	assertRunning(): void {
		if (this.stopping) throw new Error("BACKEND_STOPPING: no new work is accepted");
	}
	private trackCreation<T>(work: () => Promise<T>): Promise<T> {
		this.assertRunning();
		const promise = Promise.resolve().then(() => {
			this.assertRunning();
			return work();
		});
		this.creationFlights.add(promise);
		void promise.then(
			() => this.creationFlights.delete(promise),
			() => this.creationFlights.delete(promise),
		);
		return promise;
	}
	/** Synchronous fence before awaiting any cleanup or in-flight request. */
	beginShutdown(): void {
		if (this.stopping) return;
		this.stopping = true;
		this.suspendSchedules();
		this.automaticDelivery.dispose();
		this.channelWake.dispose();
		for (const { timer } of this.backgroundCleanup.values()) clearTimeout(timer);
		this.backgroundCleanup.clear();
		void this.stopChannels();
		const attempt = (work: () => void) => {
			try {
				work();
			} catch (error) {
				this.shutdownFailures.push(error);
			}
		};
		attempt(() => this.trustGate.dispose());
		attempt(() => this.login.dispose());
		attempt(() => this.historyGate.dispose());
		attempt(() => this.sourceSnapshots.dispose());
		for (const gate of this.constructionGates) attempt(() => gate.dispose());
		this.constructionGates.clear();
		for (const host of this.constructionDialogs) attempt(() => host.dispose());
		for (const entry of this.registry.list()) {
			attempt(() => this.beforeSessionShutdown(entry));
			attempt(() => entry.gate.dispose());
			attempt(() => entry.dialogs.dispose());
			if (!entry.readOnly) attempt(() => entry.session.clearQueue());
		}
		this.shutdownAborts = Promise.allSettled(
			this.registry.list().flatMap((entry) => {
				const group = this.subagentGroups.get(entry.modeRef);
				return [Promise.resolve().then(() => entry.session.abort()), ...(group ? [group.shutdown()] : [])];
			}),
		);
	}
	/** Remote host awaits SDK shutdown before disposing contexts. Failures retain host ownership. */
	shutdown(): Promise<void> {
		this.beginShutdown();
		this.shutdownPromise ??= (async () => {
			await Promise.allSettled([...this.creationFlights]);
			await Promise.allSettled([...this.controlWrites]);
			const entries = this.registry.list();
			const aborted = await this.shutdownAborts;
			const disposed = await Promise.allSettled(entries.map((entry) => this.disposeSession(entry)));
			for (const result of [...aborted, ...disposed])
				if (result.status === "rejected") this.shutdownFailures.push(result.reason);
			await this.memory?.stop();
			await this.schedules?.engine.stop();
			this.schedules = undefined;
			const channels = await this.stopChannels();
			// Callers may remove private storage after shutdown; worker exit must precede that.
			const workers = await Promise.allSettled([
				this.login.shutdown(),
				this.sessionCatalog?.dispose(),
				this.mediaMaintenance?.dispose(),
			]);
			for (const result of [...channels, ...workers])
				if (result.status === "rejected") this.shutdownFailures.push(result.reason);
			await this.traces.disposeAll();
			this.dispose();
			if (this.shutdownFailures.length)
				throw new AggregateError(this.shutdownFailures, "Remote SDK shutdown did not complete cleanly");
		})();
		return this.shutdownPromise;
	}
	private readonly sessionControls = new SessionControlStore(getAgentDir());
	private readonly wakePauses = new Map<string, ChannelWakePause>();
	private readonly controlWrites = new Set<Promise<void>>();
	private readonly pendingControls = new Map<string, Promise<void>>();
	private readonly automaticRuns = new WeakMap<AgentSession, AutomaticChannelRun>();
	private readonly channelContexts = new WeakMap<
		AgentSession,
		{
			root: string;
			entries: ChannelNotificationSnapshotEntry[];
			snapshotId: string;
		}
	>();
	private readonly modelSettingWrites = new WeakMap<WritableRegisteredSession, Promise<unknown>>();
	private readonly permissionWrites = new WeakMap<RegisteredSession, Promise<void>>();
	private readonly permissionRevisions = new WeakMap<RegisteredSession, symbol>();
	private readonly foregroundSessions = new WeakSet<RegisteredSession>();
	private readonly backgroundCleanup = new Map<
		string,
		{ entry: RegisteredSession; timer: ReturnType<typeof setTimeout> }
	>();
	private readonly automaticDelivery = new AutomaticDelivery();
	private readonly channelWake = new ChannelWakeCoordinator(
		this.automaticDelivery,
		(id, root, context) => this.attemptChannelWake(id, root, context),
		(id, error) => log.warn("channel wake unavailable", id, error),
	);
	private readonly sessionDisposals = new WeakMap<RegisteredSession, Promise<void>>();
	private readonly archiveFrozen = new WeakSet<RegisteredSession>();
	private readonly archiveShutdown = new WeakSet<RegisteredSession>();
	private readonly archiveSdkDisposed = new WeakSet<RegisteredSession>();
	private readonly shutdownErrors = new WeakMap<AgentSession, ExtensionError[]>();
	/** open 的 single-flight（key = 规范化绝对路径）：同文件并发 open 共享一次构造（spec D4） */
	private readonly openFlights = new KeyedSingleFlight<SessionMeta>();
	/** 频道订阅的界面快照与版本。 */
	private readonly channelSubs = new ChannelSubscriptionRegistry((id) => this.registry.has(id));
	private readonly channelServices = new Map<string, ChannelService>();
	private readonly channelRoots = new WeakMap<PermissionModeRef, string>();
	private channelHost?: ChannelBackendHost;
	private channelDatabase?: ChannelDatabaseService;
	private readonly channelDataListeners = new Set<
		(change: import("@percho/shared").ChannelDataChange) => void
	>();
	onChannelDataChanged(handler: (change: import("@percho/shared").ChannelDataChange) => void): () => void {
		this.channelDataListeners.add(handler);
		return () => {
			this.channelDataListeners.delete(handler);
		};
	}
	private emitChannelDataChanged(change: import("@percho/shared").ChannelDataChange): void {
		for (const handler of this.channelDataListeners) {
			try {
				handler(change);
			} catch (error) {
				log.warn("channel data listener failed", error);
			}
		}
	}
	private channelRecovery?: Promise<void>;
	private getChannelDatabase(): ChannelDatabaseService {
		this.assertRunning();
		if (!this.channelDatabase) {
			this.channelDatabase = new ChannelDatabaseService({ agentDir: getAgentDir() });
			this.channelDatabase.subscribeChanges((change) => this.emitChannelDataChanged(change));
			this.channelDatabase.subscribePosts((post) => {
				if (this.stopping || !readChannelWatchEnabled(getAgentDir())) return;
				this.channelWake.post(post);
				for (const { sessionId } of post.recipients)
					if (this.registry.has(sessionId))
						void this.getChannelSubscriptions(sessionId).catch((error) =>
							log.warn("channel subscriber snapshot unavailable", sessionId, error),
						);
			});
		}
		return this.channelDatabase;
	}
	private getChannelHost(): ChannelBackendHost {
		this.channelHost ??= new ChannelBackendHost(
			getAgentDir(),
			(root) => this.channelServiceAtRoot(root),
			this.getChannelDatabase(),
		);
		return this.channelHost;
	}
	private channelServiceAtRoot(root: string): ChannelService {
		root = resolve(root);
		let service = this.channelServices.get(root);
		if (!service) {
			this.assertRunning();
			service = new ChannelService({
				projectRoot: root,
				agentDir: getAgentDir(),
				database: this.getChannelDatabase(),
			});
			this.channelServices.set(root, service);
		}
		return service;
	}
	private recoverChannelDeletes(): Promise<void> {
		return this.deletionCleanup.recover();
	}
	private ensureChannelDeleteRecovery(): Promise<void> {
		this.channelRecovery ??= this.recoverChannelDeletes().catch((error) => {
			this.channelRecovery = undefined;
			throw error;
		});
		return this.channelRecovery;
	}
	private async channelService(
		cwd: string,
		rootOverride?: string,
		readOnly = false,
	): Promise<ChannelService> {
		const root = rootOverride ?? (await resolveChannelProject(cwd));
		if (!readOnly) {
			await this.ensureChannelDeleteRecovery();
			await this.getChannelHost().register(root);
		}
		return this.channelServiceAtRoot(root);
	}

	/** Persist a control decision while synchronously fencing any pending background dispatch. */
	private saveAutomaticPause(
		id: string,
		file: string | undefined,
		pause: ChannelWakePause | null,
	): Promise<void> {
		if (pause) this.wakePauses.set(id, pause);
		else this.wakePauses.delete(id);
		this.channelWake.clear(id);
		if (pause) this.automaticDelivery.cancel(id);
		if (this.registry.has(id)) this.emitEvent(id, { type: "channel_wake_pause", pause });
		const write = this.sessionControls.setPause(id, file, pause);
		this.controlWrites.add(write);
		this.pendingControls.set(id, write);
		void write.then(
			() => {
				this.controlWrites.delete(write);
				if (this.pendingControls.get(id) === write) this.pendingControls.delete(id);
				this.automaticDelivery.check(id);
			},
			(error) => {
				this.controlWrites.delete(write);
				if (this.pendingControls.get(id) !== write) return;
				this.pendingControls.delete(id);
				const blocked: ChannelWakePause = {
					reason: "unavailable",
					timestamp: Date.now(),
					message: error instanceof Error ? error.message : String(error),
				};
				this.wakePauses.set(id, blocked);
				if (this.registry.has(id)) this.emitEvent(id, { type: "channel_wake_pause", pause: blocked });
			},
		);
		return write;
	}

	/** Add request-only scheduling instructions and observe channel receipts after all context handlers. */
	private installRequestContext(session: AgentSession, goals?: SessionGoals): void {
		const transform = session.agent.transformContext;
		session.agent.transformContext = async (messages, signal) => {
			this.channelContexts.delete(session);
			try {
				const pending = goals?.pendingTrigger;
				const trigger = pending && messages.includes(pending) ? pending : undefined;
				const history = trigger ? messages.filter((message) => message !== trigger) : messages;
				const transformed = transform ? await transform(history, signal) : history;
				if (signal?.aborted || this.stopping) return transformed;
				const scheduled = this.schedules?.turns.requestContext(session.sessionId, transformed) ?? transformed;
				const result = goals?.active ? await goals.context(scheduled, trigger) : scheduled;
				const candidate = this.channelContexts.get(session);
				const run = this.automaticRuns.get(session);
				if (!candidate && (!run || run.human || (run.notified && !run.humanCandidates.size))) return result;
				let hasSnapshot = false;
				let hasWake = false;
				const humanCounts = new Map<number, number>();
				for (const message of result) {
					if (message.role === "user" && run?.humanCandidates.has(message.timestamp))
						humanCounts.set(message.timestamp, (humanCounts.get(message.timestamp) ?? 0) + 1);
					if (message.role !== "custom") continue;
					const details = message.details as { snapshotId?: unknown; wakeId?: unknown } | undefined;
					if (
						candidate &&
						message.customType === "channels-unread" &&
						details?.snapshotId === candidate.snapshotId
					)
						hasSnapshot = true;
					if (run && message.customType === "channel-wakeup" && details?.wakeId === run.notification.id)
						hasWake = true;
				}
				if (run && humanCounts.size) {
					for (const timestamp of run.priorUserTimestamps)
						if (humanCounts.has(timestamp)) humanCounts.set(timestamp, (humanCounts.get(timestamp) ?? 0) - 1);
					if ([...humanCounts.values()].some((count) => count > 0)) run.human = true;
				}
				if (candidate && hasSnapshot)
					this.channelWake.context(session.sessionId, candidate.root, candidate.entries);
				if (run && !run.human && !run.notified && hasWake) {
					run.notified = true;
					this.channelWake.context(session.sessionId, run.notification.root, run.notification.entries);
				}
				return result;
			} finally {
				this.channelContexts.delete(session);
			}
		};
	}

	private resumeAutomaticDelivery(entry: RegisteredSession): Promise<void> {
		const id = entry.session.sessionId;
		this.subagentGroups.get(entry.modeRef)?.resumeParent();
		if (!this.wakePauses.has(id) && !this.pendingControls.has(id)) return Promise.resolve();
		// Input is already admitted. A metadata write failure must not invite resending executed work.
		return this.saveAutomaticPause(id, entry.session.sessionFile, null).catch((error) => {
			log.warn("input accepted but automatic delivery resume could not be saved", id, error);
		});
	}

	private checkWakeDirectory(cwd: string, expected?: WakeDirectory): WakeDirectory {
		const current = statSync(cwd, { bigint: true });
		if (
			!current.isDirectory() ||
			(expected && (expected.cwd !== cwd || expected.dev !== current.dev || expected.ino !== current.ino))
		)
			throw new Error("Channel project directory identity changed");
		return { cwd, dev: current.dev, ino: current.ino };
	}

	private async verifyWakeProject(
		cwd: string,
		root: string,
		boundRoot?: string,
		expected?: WakeDirectory,
	): Promise<WakeDirectory> {
		const directory = this.checkWakeDirectory(cwd, expected);
		if ((await resolveChannelProject(cwd, boundRoot)) !== root)
			throw new Error("Channel project identity changed");
		return this.checkWakeDirectory(cwd, directory);
	}

	private async attemptChannelWake(
		id: string,
		root: string,
		context: DeliveryContext,
	): Promise<DeliveryResult> {
		const { valid } = context;
		if (this.stopping || !valid()) return "done";
		if (!readChannelWatchEnabled(getAgentDir())) return "paused";
		if (this.pendingControls.has(id)) return "busy";
		if (this.wakePauses.has(id)) return "paused";
		let entry = this.registry.get(id);
		if (entry?.readOnly || this.deletingSessions.has(id)) return "paused";
		if (entry && (this.sessionDisposals.has(entry) || this.archiveFrozen.has(entry))) return "busy";
		if (entry && (!entry.session.isIdle || entry.session.isCompacting)) return "busy";
		let file = entry?.session.sessionFile;
		let cold = false;
		let started = false;
		let directory: WakeDirectory | undefined;
		try {
			if (!entry) {
				const control = await this.sessionControls.read(id);
				if (control.pause) {
					this.wakePauses.set(id, control.pause);
					return "paused";
				}
				const binding = await this.getChannelHost().binding(id);
				if (!binding || binding.root !== root) throw new Error("Channel session binding is unavailable");
				file = control.file ?? SessionManager.findById(binding.cwd, id);
				if (!file) throw new Error("Channel session history is unavailable");
				const [verified] = await this.getSessionCatalog().verify([{ sessionId: id, sessionFile: file }]);
				if (verified?.status !== "present" || verified.meta?.cwd !== binding.cwd)
					throw new Error("Channel session history is unavailable or archived");
				await (await this.archives()).assertOpen(file);
				directory = await this.verifyWakeProject(binding.cwd, root, binding.root);
				for (const cwd of new Set([root, binding.cwd])) {
					const decision = this.trustStore.get(cwd);
					const trusted =
						decision !== false &&
						(decision === true ||
							this.options.projectTrust === false ||
							(await resolveProjectTrust({
								cwd,
								trustStore: this.trustStore,
								defaultProjectTrust: SettingsManager.create(cwd, getAgentDir(), {
									projectTrusted: false,
								}).getDefaultProjectTrust(),
							})));
					if (!trusted) throw new Error("Channel project requires trust before automatic execution");
				}
			}
			if (!entry) {
				const candidates = this.channelWake.pending(id);
				const members = await this.channelServiceAtRoot(root).notificationMembership(id);
				this.channelWake.prune(id, candidates, members);
				if (!valid() || !this.channelWake.pending(id).length) return "done";

				if (!file || !existsSync(file) || (await readSessionHeaderId(file)) !== id)
					throw new Error("Channel session history identity changed");
				if (!directory) throw new Error("Channel project identity is unavailable");
				this.checkWakeDirectory(directory.cwd, directory);
				const meta = await this.openSession(file, true, directory);
				if (meta.sessionId !== id) throw new Error("Channel session identity changed");
				entry = this.registry.get(id);
				cold = true;
			}
			if (!valid() || this.stopping || !entry || entry.readOnly) return "done";
			if (this.wakePauses.has(id)) return "paused";
			if (this.pendingControls.has(id) || this.sessionDisposals.has(entry) || this.archiveFrozen.has(entry))
				return "busy";
			directory = await this.verifyWakeProject(
				entry.cwd,
				root,
				this.channelRoots.get(entry.modeRef),
				directory,
			);
			const candidates = this.channelWake.pending(id);
			const members = await this.channelServiceAtRoot(root).notificationMembership(id);
			this.channelWake.prune(id, candidates, members);
			if (
				!valid() ||
				this.registry.get(id) !== entry ||
				this.wakePauses.has(id) ||
				!this.channelWake.pending(id).length
			)
				return "done";
			if (
				this.deletingSessions.has(id) ||
				this.archiveFrozen.has(entry) ||
				this.projectDeletion?.isDeleting(entry.cwd)
			)
				return "paused";
			if (this.pendingControls.has(id) || (file && this.fileOperations.has(file))) return "busy";
			if (!readChannelWatchEnabled(getAgentDir())) return "paused";
			if (this.trustStore.get(root) === false || this.trustStore.get(entry.cwd) === false)
				throw new Error("Channel project trust was revoked");
			// Membership checks are asynchronous; fence directory removal/replacement at the actual SDK entry.
			this.checkWakeDirectory(entry.cwd, directory);
			const updates = this.channelWake.pending(id);
			const topics = updates.map((update) => update.topic);
			const wakeId = randomUUID();
			const run: AutomaticChannelRun = {
				human: false,
				priorUserTimestamps: entry.session.messages
					.filter((message) => message.role === "user")
					.map((message) => message.timestamp),
				humanCandidates: new Set(),
				notification: { id: wakeId, root, entries: updates.map((update) => ({ ...update, unread: 1 })) },
			};
			const session = entry.session;
			try {
				const work = context.start(session, () => {
					this.automaticRuns.set(session, run);
					started = true;
					return session.sendCustomMessage(
						{
							customType: "channel-wakeup",
							display: true,
							details: { topics, wakeId },
							content: `频道 ${topics.join(", ")} 有新消息。按需使用 channel_read 读取并处理。${CHANNEL_POST_RULES}`,
						},
						{ triggerTurn: true, deliverAs: "followUp" },
					);
				});
				if (!work) return "busy";
				await work;
				if (!run.human && !this.stopping && !this.wakePauses.has(id)) {
					if (run.outcome === "failed")
						await this.saveAutomaticPause(id, file, { reason: "failed", timestamp: Date.now() });
					else if (!run.notified)
						await this.saveAutomaticPause(id, file, {
							reason: "unavailable",
							timestamp: Date.now(),
							message: "The request context did not include the channel notification",
						});
				}
			} finally {
				if (started) this.automaticRuns.delete(session);
			}
			return "done";
		} catch (error) {
			if (this.stopping || !valid() || this.deletingSessions.has(id)) return "done";
			const message = error instanceof Error ? error.message : String(error);
			await this.saveAutomaticPause(id, file, {
				reason: started ? "failed" : "unavailable",
				timestamp: Date.now(),
				message,
			});
			log.warn("channel automatic task paused", id, error);
			return "paused";
		} finally {
			if (cold && entry && !entry.readOnly && !this.foregroundSessions.has(entry))
				this.scheduleBackgroundCleanup(entry);
		}
	}

	private scheduleBackgroundCleanup(entry: RegisteredSession): void {
		const id = entry.session.sessionId;
		if (this.stopping || this.registry.get(id) !== entry || this.foregroundSessions.has(entry)) return;
		const existing = this.backgroundCleanup.get(id);
		if (existing?.entry === entry) return;
		if (existing) clearTimeout(existing.timer);
		const timer = setTimeout(() => {
			if (this.backgroundCleanup.get(id)?.timer !== timer) return;
			this.backgroundCleanup.delete(id);
			if (this.registry.get(id) !== entry || this.foregroundSessions.has(entry)) return;
			if (this.channelWake.pending(id).length) return this.scheduleBackgroundCleanup(entry);
			void this.closeSession(id, "gc").then(
				({ closed }) => {
					if (!closed) this.scheduleBackgroundCleanup(entry);
				},
				(error) => {
					log.warn("background session cleanup failed", id, error);
					this.scheduleBackgroundCleanup(entry);
				},
			);
		}, 30_000);
		timer.unref();
		this.backgroundCleanup.set(id, { entry, timer });
	}

	private async channelServiceForFile(
		file: string,
		fallbackCwd?: string,
		sessionId?: string,
	): Promise<ChannelService> {
		let cwd = fallbackCwd;
		try {
			const handle = await open(file, "r");
			let header: { id?: unknown; cwd?: unknown };
			try {
				const buffer = Buffer.alloc(65536);
				const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
				const end = buffer.subarray(0, bytesRead).indexOf(10);
				if (end < 0) throw new Error("Session header exceeds limit");
				header = JSON.parse(buffer.subarray(0, end).toString("utf8"));
			} finally {
				await handle.close();
			}
			if (sessionId && header.id !== sessionId) throw new Error("Session file identity changed");
			if (typeof header.cwd !== "string") throw new Error("Session header has no cwd");
			cwd = header.cwd;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
			if (!cwd) {
				const match = sessionId ? await this.getChannelHost().find(sessionId, file) : undefined;
				if (match) return match.service;
				throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
			}
		}
		if (!cwd) throw new Error("Session project is unavailable");
		const binding = sessionId ? await this.getChannelHost().binding(sessionId) : undefined;
		if (binding && binding.cwd !== resolve(cwd)) throw new Error("Session binding cwd changed");
		// Historical maintenance uses persisted identity, not a live cwd/Git probe.
		return this.channelServiceAtRoot(binding?.root ?? resolve(cwd));
	}

	private readonly catalogEmitter = new Emitter<import("@percho/shared").SessionCatalogChange>();
	private sessionCatalog?: SessionCatalog;
	private archiveService?: SessionArchiveService;
	private archiveInitialization?: Promise<void>;
	private projectDeletion?: SessionProjectDeletion;
	private readonly projectLeases = new Set<string>();
	private readonly deletingSessions = new Set<string>();
	private getProjectDeletion(): SessionProjectDeletion {
		this.projectDeletion ??= new SessionProjectDeletion({
			catalog: () => this.getSessionCatalog(),
			getLoaded: () => this.getLoadedSessions().map((item) => item.meta),
			loadedIdentity: (id) => this.registry.get(id),
			deleteSession: async (id, file) => {
				await this.deleteSession(id, file || undefined);
			},
			isProtected: (cwd) =>
				[join(getAgentDir(), "daily"), join(homedir(), ".percho", "daily")].some(
					(daily) => resolve(cwd) === resolve(daily),
				),
			isBusy: (id) => {
				if (this.creationFlights.size > 0) return true;
				if (this.projectLeases.has(id)) return false;
				const entry = this.registry.get(id);
				if (!entry || entry.readOnly) return false;
				if (this.hasActiveWork(entry)) return true;
				const lease = entry.session.tryAcquireIdleLease();
				if (!lease) return true;
				lease.release();
				return false;
			},
			freeze: (id) => {
				const entry = this.registry.get(id);
				if (!entry || entry.readOnly) return () => {};
				const lease = entry.session.tryAcquireIdleLease();
				if (!lease) throw new Error("Project contains busy sessions");
				this.projectLeases.add(id);
				return () => {
					this.projectLeases.delete(id);
					lease.release();
				};
			},
		});
		return this.projectDeletion;
	}
	async previewSessionProjectDeletion(
		cwd: string,
	): Promise<import("@percho/shared").SessionProjectDeletionPreview> {
		this.assertRunning();
		await this.archives();
		return this.getProjectDeletion().preview(cwd);
	}
	async deleteSessionProject(
		cwd: string,
		token: string,
	): Promise<import("@percho/shared").SessionProjectDeletionResult> {
		this.assertRunning();
		await this.archives();
		if (this.creationFlights.size > 0) throw new Error("Session initialization is in progress");
		return this.getProjectDeletion().delete(cwd, token);
	}
	getSessionCatalog(): SessionCatalog {
		this.sessionCatalog ??= new SessionCatalog({
			sessionsDir: join(getAgentDir(), "sessions"),
			indexPath: join(getAgentDir(), "session-catalog.sqlite"),
			onChange: (change) => this.catalogEmitter.emit(change),
		});
		return this.sessionCatalog;
	}
	private async archives(): Promise<SessionArchiveService> {
		this.archiveService ??= new SessionArchiveService({
			agentDir: getAgentDir(),
			catalog: () => this.getSessionCatalog(),
			getSession: (id) => {
				const entry = this.registry.get(id);
				return entry && !entry.readOnly ? entry.session : undefined;
			},
			hasPending: (id) => {
				const pending = this.getPendingInteractions();
				const entry = this.registry.get(id);
				return (
					!!(entry && (this.sessionDisposals.has(entry) || this.hasActiveWork(entry))) ||
					this.constructionGates.size > 0 ||
					pending.permissions.some((p) => p.sessionId === id) ||
					pending.dialogs.some((p) => p.sessionId === id)
				);
			},
			disposeSession: async (id) => {
				const entry = this.registry.get(id);
				if (entry) await this.disposeSessionStrict(entry);
			},
			confirmDeleted: async ({ sessionId, sessionFile, operationId }) => {
				const host = this.getChannelHost();
				const match = await host.find(sessionId, sessionFile);
				if (match?.fence.kind !== "delete") return false;
				const fingerprint = await host.deleteFingerprint(match.service.projectRoot, match.fence.opId);
				if (
					!fingerprint ||
					fingerprint.id !== sessionId ||
					fingerprint.archiveOperationId !== operationId ||
					this.registry.has(sessionId)
				)
					return false;
				return this.deletionCleanup.finish(
					match.service,
					sessionId,
					sessionFile,
					match.fence.opId,
					match.fence.state === "deleted-traces-pending",
				);
			},
			prepareChannelMaintenance: async ({ sessionId, sessionFile, operationId }) => {
				if (!(await sourceExists(sessionFile))) {
					const match = await this.getChannelHost().find(sessionId, sessionFile);
					if (!match) throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
					if (match.fence.opId !== operationId) throw new Error("Channel maintenance operation changed");
					await match.service.prepareMaintenance(sessionId, operationId, "archive", sessionFile);
					return;
				}
				const service = await this.channelServiceForFile(
					sessionFile,
					this.registry.get(sessionId)?.cwd,
					sessionId,
				);
				await service.prepareMaintenance(sessionId, operationId, "archive", sessionFile);
			},
			completeChannelMaintenance: async ({ sessionId, sessionFile, operationId, outcome }) => {
				if (!(await sourceExists(sessionFile))) {
					const match = await this.getChannelHost().find(sessionId, sessionFile);
					if (!match && outcome === "active") return;
					if (!match) throw new ArchiveSourceUnavailableError("Channel maintenance source unavailable");
					if (match.fence.opId !== operationId) throw new Error("Channel maintenance operation changed");
					await match.service.completeMaintenance(sessionId, operationId, outcome);
					return;
				}
				const service = await this.channelServiceForFile(
					sessionFile,
					this.registry.get(sessionId)?.cwd,
					sessionId,
				);
				if (outcome === "active") {
					const fence = (await service.pendingMaintenance()).find((item) => item.sessionId === sessionId);
					if (!fence) return;
				}
				await service.completeMaintenance(sessionId, operationId, outcome);
			},
			withFile: (files, operation) => this.fileOperations.run(files, "archive", operation),
			resolveFile: (file) => this.options.localSessionPaths?.resolveFile(file, true) ?? file,
		});
		this.archiveInitialization ??= this.archiveService
			.init()
			.then(async () => {
				const projections = await this.archiveService!.projections();
				try {
					await this.getSessionCatalog().setArchiveOverlay(projections);
				} catch (error) {
					// Queries retry the dirty projection; an index failure cannot invalidate authority.
					log.warn("Archive catalog initialization failed", error);
				}
			})
			.catch((error) => {
				this.archiveInitialization = undefined;
				log.warn("Archive authority initialization failed before catalog query", error);
				throw error;
			});
		await this.archiveInitialization;
		return this.archiveService;
	}
	async querySessionProjects(): Promise<import("@percho/shared").SessionCatalogProjects> {
		this.assertRunning();
		await this.archives();
		return this.getSessionCatalog().projects();
	}
	async querySessionCatalog(
		query: import("@percho/shared").SessionCatalogQuery,
	): Promise<import("@percho/shared").SessionCatalogPage> {
		this.assertRunning();
		await this.archives();
		const page = await this.getSessionCatalog().query(query);
		return {
			...page,
			sessions: page.sessions.map((meta) => ({ ...meta, active: this.registry.has(meta.sessionId) })),
		};
	}
	async verifySessionCatalog(
		references: import("@percho/shared").SessionCatalogReference[],
	): Promise<import("@percho/shared").SessionCatalogVerification[]> {
		this.assertRunning();
		await this.archives();
		return this.getSessionCatalog().verify(
			references.map((r) => ({
				...r,
				sessionFile: r.sessionFile
					? (this.options.localSessionPaths?.resolveFile(r.sessionFile, true) ?? r.sessionFile)
					: undefined,
			})),
			{ includeSubagents: true },
		);
	}
	onSessionCatalogChanged(
		handler: (change: import("@percho/shared").SessionCatalogChange) => void,
	): () => void {
		return this.catalogEmitter.subscribe(handler);
	}
	async archiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		this.assertRunning();
		try {
			const service = this.archiveService ?? (await this.archives());
			const result = await service.archive(input);
			if (result.archived)
				await this.schedules?.engine
					.pauseForSession(result.sessionId, scheduleIssue("archived"))
					.catch((error) => log.warn("Archived chat schedule update failed", error));
			return result;
		} catch (error) {
			this.archiveInitialization = undefined;
			throw error;
		}
	}
	async unarchiveSession(
		input: import("@percho/shared").SessionArchiveInput,
	): Promise<import("@percho/shared").SessionArchiveResult> {
		this.assertRunning();
		return (await this.archives()).unarchive(input);
	}

	/** 用户级模型可见性与子代理模型偏好（独立于 CLI 共用 settings.json）。readonly 直暴露 */
	readonly modelPrefs = new ModelPrefsService(join(getAgentDir(), "model-prefs.json"));
	/** 社区包管理；项目相关操作由门面绑定会话上下文。 */
	readonly packages: PackageAdmin;
	private readonly eventEmitter = new Emitter<{ sessionId: string; event: SessionEvent; sequence: number }>();
	private readonly lanGoalSourceChanged = new Emitter<LanGoalSourceChange>();
	private readonly permissionEmitter = new Emitter<PermissionRequest>();
	private readonly permissionResolvedEmitter = new Emitter<PermissionResolved>();
	private readonly trustEmitter = new Emitter<TrustRequest>();
	private readonly trustResolvedEmitter = new Emitter<TrustResolved>();
	private interactionRevision = 0;
	private publishInteraction<T>(emitter: Emitter<T>, event: T): void {
		emitter.emit({ ...event, revision: ++this.interactionRevision });
	}
	getPendingInteractions(): PendingInteractions {
		return {
			revision: this.interactionRevision,
			permissions: this.getPendingPermissionRequests(),
			dialogs: [
				...new Set([
					...this.registry.list().map((entry) => entry.dialogs),
					...this.constructionDialogs,
					...Array.from(this.runningSubagents.values()).flatMap((run) => (run.dialogs ? [run.dialogs] : [])),
				]),
			].flatMap((host) => host.listPending()),
			trust: this.trustGate.listPending(),
		};
	}
	private readonly loginEmitter = new Emitter<LoginEventPayload>();
	private readonly extensionDialogRequestEmitter = new Emitter<ExtensionDialogRequest>();
	private readonly extensionDialogResolvedEmitter = new Emitter<ExtensionDialogResolved>();
	private readonly extensionNotifyEmitter = new Emitter<ExtensionNotifyEvent>();
	private readonly extensionEditorTextEmitter = new Emitter<ExtensionEditorTextEvent>();
	/** MCP 运行态变化（spec §4.8.1：面板刷新用） */
	private readonly mcpServersChangedEmitter = new Emitter<McpServersChangedPayload>();
	private readonly mcpRuntime = new McpRuntimeStore((snapshot) =>
		this.mcpServersChangedEmitter.emit(snapshot),
	);
	private readonly mcpOwners = new WeakMap<PermissionModeRef, ReturnType<McpRuntimeStore["owner"]>>();

	/** 项目信任决策记录（~/.percho/agent/trust.json，Percho 私有）+ 信任请求门控 */
	private readonly trustStore = new ProjectTrustStore(getAgentDir());
	private readonly trustGate = new TrustGate(
		(req) => this.publishInteraction(this.trustEmitter, req),
		(requestId) => this.publishInteraction(this.trustResolvedEmitter, { requestId }),
	);
	/** 会话事件 trace（JSONL，离线可重放） */
	private readonly traces = new SessionTraces({ agentDir: getAgentDir() });
	private readonly streamGuard = new StreamGuard();
	private readonly historyGate = new SessionHydrationGate();
	private readonly historyTokens = new WeakMap<PermissionModeRef, string>();
	private readonly sourceSnapshots = new SessionSourceSnapshots();
	private readonly historyPager = new SessionHistoryPager();
	getSessionHistoryStats() {
		return this.historyPager.stats();
	}
	private readonly media: SessionMediaStore;
	private readonly fileOperations = new SessionFileOperations(async (files, kind) => {
		if (
			(!this.options.localSessionPaths && !this.options.maintenanceSessionRoot) ||
			kind.startsWith("media-")
		)
			return;
		for (const file of files)
			await this.transactionService().assertOpenAllowed(this.fileOperations.key(file));
	});
	private readonly deletionCleanup = new SessionDeletionCleanup({
		host: () => this.getChannelHost(),
		recoverArchives: () => this.archives(),
		files: this.fileOperations,
		traces: this.traces,
		hasOwner: (id) => this.registry.has(id) || this.runningSubagents.has(id),
		deleteMedia: (id) => {
			this.sourceSnapshots.invalidateOwner(id);
			return this.media.deleteOwner(id);
		},
		deleteControls: (id, file) => this.sessionControls.remove(id, file),
		clearChannelState: (id) => {
			this.channelSubs.delete(id);
			this.channelWake.clear(id);
			this.wakePauses.delete(id);
		},
	});
	private mediaTransactions?: SessionMediaTransactions;
	private maintenancePolicy() {
		if (!this.options.localSessionPaths && !this.options.maintenanceSessionRoot)
			throw new Error("Maintenance requires configured session paths");
		return maintenancePaths(
			this.options.maintenanceSessionRoot ?? getAgentDir(),
			this.options.localSessionPaths,
		);
	}
	private transactionService(): SessionMediaTransactions {
		this.assertRunning();
		const paths = this.maintenancePolicy();
		if (!this.mediaTransactions)
			this.mediaTransactions = new SessionMediaTransactions({
				root: join(this.options.maintenanceSessionRoot ?? getAgentDir(), "session-maintenance"),
				media: this.media,
				resolveFile: (file) => paths.resolveFile(file, true),
				exclusive: (file, work) => this.fileOperations.run([file], "media-transaction", work),
				assertIdle: (file, owner) => {
					const key = this.fileOperations.key(file);
					if (
						this.registry
							.list()
							.some(
								(entry) =>
									entry.session.sessionId === owner ||
									(entry.session.sessionFile && this.fileOperations.key(entry.session.sessionFile) === key),
							)
					)
						throw new Error("Close the session and all read-only views before maintenance");
					for (const [id, run] of this.runningSubagents) {
						const source = run.getSource?.()?.sessionFile;
						if (id === owner || (source && this.fileOperations.key(source) === key))
							throw new Error("Running subagent source cannot be maintained");
					}
					if (owner && this.channelSubs.snapshot(owner).topics.length)
						throw new Error("Channel-resident session cannot be maintained");
				},
			});
		return this.mediaTransactions;
	}
	private mediaMaintenance?: SessionMediaMaintenanceJobs;
	private maintenanceJobs(): SessionMediaMaintenanceJobs {
		this.assertRunning();
		const paths = this.maintenancePolicy();
		if (!this.mediaMaintenance)
			this.mediaMaintenance = new SessionMediaMaintenanceJobs({
				resolveFile: (file) => paths.resolveFile(file, true),
				read: (file, work) => this.fileOperations.run([file], "media-preview", work),
			});
		return this.mediaMaintenance;
	}
	startSessionMediaPreview(sessionFile: string) {
		return this.maintenanceJobs().startPreview(sessionFile);
	}
	async getSessionMediaJob(jobId: string): Promise<SessionMediaJob> {
		const job = this.maintenanceJobs().find(jobId);
		if (job?.kind === "preview") return job;
		const record = job?.requestId
			? await this.transactionService().get(job.requestId)
			: await this.transactionService().byJobId(jobId);
		if (!record) throw new Error("Maintenance job is unavailable");
		if (job) return { ...job, transaction: record };
		return {
			jobId: record.operationId,
			requestId: record.requestId,
			kind: record.kind,
			sessionFile: record.sessionFile,
			status: record.phase === "complete" ? "completed" : record.phase === "aborted" ? "cancelled" : "failed",
			transaction: record,
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
			processedBytes: 0,
			totalBytes: record.preview?.fileBytes ?? 0,
			...(record.phase !== "complete" && record.phase !== "aborted"
				? { error: "Interrupted maintenance requires explicit recovery" }
				: {}),
		};
	}
	async cancelSessionMediaJob(jobId: string) {
		const job = this.maintenanceJobs().find(jobId);
		if (job) {
			const cancelled = this.maintenanceJobs().cancel(jobId);
			if (cancelled.status === "cancelled" && cancelled.requestId)
				await this.transactionService().cancelUnstarted(cancelled.requestId);
		} else {
			const record = await this.transactionService().byJobId(jobId);
			if (!record) throw new Error("Maintenance job is unavailable");
			await this.transactionService().cancelUnstarted(record.requestId);
		}
		return this.getSessionMediaJob(jobId);
	}
	getSessionMediaTransaction(requestId: string) {
		return this.transactionService().get(requestId);
	}
	getSessionMediaMaintenance(sessionFile: string) {
		return this.transactionService().forFile(this.maintenancePolicy().resolveFile(sessionFile, true));
	}
	async startSessionMediaCompaction(input: {
		requestId: string;
		sessionFile: string;
		expectedHash: string;
		confirmed: boolean;
	}) {
		const service = this.transactionService();
		const known = await service.get(input.requestId);
		if (!known) this.maintenanceJobs().assertCapacity();
		const record = await service.create(input);
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async startSessionMediaRestore(requestId: string, compactionRequestId: string, confirmed: boolean) {
		const service = this.transactionService(),
			original = await service.get(compactionRequestId);
		if (!original?.outputHash) throw new Error("Completed compaction is unavailable");
		return this.startRestoreRecord({
			requestId,
			sessionFile: original.sessionFile,
			expectedHash: original.outputHash,
			confirmed,
			restoreFrom: compactionRequestId,
		});
	}
	private async startRestoreRecord(input: {
		requestId: string;
		sessionFile: string;
		expectedHash: string;
		confirmed: boolean;
		restoreFrom: string;
	}) {
		const service = this.transactionService();
		if (!(await service.get(input.requestId))) this.maintenanceJobs().assertCapacity();
		const record = await service.create(input);
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async resumeSessionMediaJob(requestId: string, confirmed: boolean) {
		if (!confirmed) throw new Error("Explicit recovery confirmation required");
		const service = this.transactionService(),
			record = await service.get(requestId);
		if (!record) throw new Error("Maintenance job is unavailable");
		return this.maintenanceJobs().enqueue(record, (options) => service.execute(record.requestId, options));
	}
	async abandonSessionMediaJob(requestId: string, confirmed: boolean) {
		if (!confirmed) throw new Error("Explicit recovery confirmation required");
		const service = this.transactionService(),
			record = await service.get(requestId);
		if (!record) throw new Error("Maintenance job is unavailable");
		return this.maintenanceJobs().enqueue(record, (options) => service.abandon(record.requestId, options));
	}
	private historyToken(modeRef: PermissionModeRef): string {
		let token = this.historyTokens.get(modeRef);
		if (!token) {
			token = randomUUID();
			this.historyTokens.set(modeRef, token);
		}
		return token;
	}
	/**
	 * 频道 watcher 的会话级清理（按 modeRef 键控）。
	 * ❗SDK 的 `dispose()` **不发 `session_shutdown`**（pi 1.0.4），所以 disposeSession 里除了
	 * emit 该事件（见 `session/shutdown.ts`）仍显式调这里 —— 两道都触发时 cleanup 幂等，重复无害。
	 */
	private readonly channelWatchCleanups = new WeakMap<PermissionModeRef, () => void>();
	/** 每会话事件速率（60s 窗口；心跳/临终快照数据源） */
	private readonly eventRates = new EventRateTracker();
	private modelRuntime: ModelRuntime | undefined;
	private modelPromise: Promise<ModelRuntime> | undefined;
	/** 设置页（provider/模型/凭证配置）服务 */
	readonly settings = new SettingsService(() => this.getModelRuntime(), this.modelPrefs);
	/** opencode-go 套餐额度（TTL 缓存；无 key 返回 null） */
	private readonly quota = makeQuotaService(() => this.getModelRuntime());
	/** provider 交互登录服务（OAuth + api_key 交互，如 Google Vertex），事件经 onLoginEvent 分发 */
	readonly login = new LoginService({
		getRuntime: () => this.getModelRuntime(),
		send: (payload) => this.loginEmitter.emit(payload),
		modelPrefs: this.modelPrefs,
	});
	/** 项目资源两阶段加载 + 信任决策 */
	private readonly projectLoader: ProjectResourceLoader;
	private readonly skillRefreshEmitter = new Emitter<SkillRefreshEvent>();
	private readonly pendingSkillRefresh = new WeakSet<AgentSession>();
	private readonly failedSkillRefresh = new WeakSet<AgentSession>();

	constructor(private readonly options: PiBackendOptions = {}) {
		const syncGoalWait = ({ sessionId }: { sessionId: string }) => {
			const entry = this.registry.get(sessionId);
			if (entry)
				this.goals
					.get(entry.modeRef)
					?.interaction(entry.gate.listPending().length > 0, entry.dialogs.listPending().length > 0);
		};
		this.onPermissionRequest(syncGoalWait);
		this.onPermissionResolved(syncGoalWait);
		this.onExtensionDialogRequest(syncGoalWait);
		this.onExtensionDialogResolved(syncGoalWait);
		this.media = options.sessionMediaStore ?? new SessionMediaStore(join(getAgentDir(), "media"));
		this.packages = new PackageAdmin({
			reloadIdleSessions: (cwd) => this.reloadIdleSessions(cwd),
			defaultCwd: options.defaultCwd,
		});
		this.projectLoader = new ProjectResourceLoader({
			trustStore: this.trustStore,
			ask: (dir, opts) => this.trustGate.ask(dir, opts),
			canAsk: () => this.trustEmitter.size > 0,
			buildExtensions: (cwd, confirm, modeRef) => this.buildExtensionFactories(cwd, confirm, modeRef),
			projectTrust: options.projectTrust,
			agentDocsDir: options.agentDocsDir,
			builtinSkillsDir: options.builtinSkillsDir,
			loadScheduleSkill: () =>
				this.schedules && options.builtinSkillsDir
					? loadSkillsFromDir({ dir: join(options.builtinSkillsDir, SCHEDULE_SKILL), source: "percho" })
					: undefined,
			desktopIntegration: options.desktopIntegration,
			openUrl: options.openExternal,
			mcpConnectionHost: new McpConnectionHost(),
		});
	}

	private channelExtensionOptions(
		cwd: string,
		modeRef?: PermissionModeRef,
	): Pick<ChannelsExtensionOptions, "agentDir" | "cwd" | "projectRoot" | "service" | "authorizeRoot"> {
		return {
			agentDir: getAgentDir(),
			cwd,
			projectRoot: modeRef ? this.channelRoots.get(modeRef) : undefined,
			service: async (readOnly) => {
				const bound = modeRef ? this.channelRoots.get(modeRef) : undefined;
				if (bound && (await resolveChannelProject(cwd, bound)) !== bound)
					throw new Error("Channel project root changed");
				return this.channelService(cwd, bound, readOnly);
			},
			authorizeRoot: async (root, ctx) =>
				this.trustStore.get(root) ?? (root === resolve(ctx.cwd) && ctx.isProjectTrusted()),
		};
	}

	/** 自定义工具 = 调用方传入的 + 内置 webfetch（webFetch:false 关闭）+ show_chart + todo + ask_user + subagent + web_search（有 DeepSeek key 才注册） */
	private buildCustomTools(
		gate: PermissionGate,
		preferBuiltin: boolean,
		getPermissionMode: () => PermissionMode,
		modeRef: PermissionModeRef,
		includeSchedules: boolean,
		local: { cwd: string; settingsManager: SettingsManagerType; resourceLoader: DefaultResourceLoader },
	): ToolDefinition[] {
		const tools = [...(this.options.customTools ?? [])];
		if (this.options.nativeAudio && !tools.some((t) => t.name === "read")) {
			const bridge = composerInputBridge(local.resourceLoader);
			if (bridge && !local.resourceLoader.getExtensions().extensions.some((e) => e.tools.has("read")))
				tools.push(audioReadTool(local.cwd, local.settingsManager.getImageAutoResize(), bridge));
		}
		if (this.memory) tools.push(...memoryTools(this.memory));
		if (this.schedules && includeSchedules) {
			const schedules = this.schedules;
			tools.push(
				...scheduleTools(schedules, (id) => {
					const entry = this.requireWritable(id);
					if (
						entry.modeRef !== modeRef ||
						!entry.session.settingsManager.isProjectTrusted() ||
						this.trustStore.get(entry.cwd) === false
					)
						throw new Error("Scheduled tasks require the original trusted local chat");
					return entry;
				}),
			);
		}
		const webFetch = this.options.webFetch;
		if (webFetch !== false) {
			tools.push(makeWebFetchTool(typeof webFetch === "object" ? webFetch : undefined));
		}
		// 联网搜索是独立链路：只有「设置 → 联网搜索」配了 API key 才注册，未配置时模型看不到
		if (readWebSearchOverride(getAgentDir()).apiKey) {
			tools.push(makeWebSearchTool({ agentDir: getAgentDir() }));
		}
		tools.push(
			makeShowChartTool(),
			makeTodoTool(),
			makeAskUserTool((sessionId) => this.registry.get(sessionId)?.dialogs),
		);
		if (preferBuiltin) {
			const parentProblem = (parent: AgentSession): string | undefined => {
				const entry = this.registry.get(parent.sessionId);
				if (
					!entry ||
					entry.session !== parent ||
					entry.modeRef !== modeRef ||
					entry.readOnly ||
					this.stopping ||
					this.sessionDisposals.has(entry) ||
					this.deletingSessions.has(parent.sessionId) ||
					this.archiveFrozen.has(entry) ||
					this.projectDeletion?.isDeleting(entry.cwd)
				)
					return "Subagent parent owner is unavailable";
				if (!parent.settingsManager.isProjectTrusted() || this.trustStore.get(entry.cwd) === false)
					return "Subagent project trust was revoked; explicit authorization is required";
			};
			const deps = {
				memoryContext: () => (this.memory ? core(this.memory, true) : Promise.resolve("")),
				agentDocsDir: this.options.agentDocsDir,
				getModelRuntime: () => this.getModelRuntime(),
				checkParent: (parent: AgentSession) => {
					const problem = parentProblem(parent);
					if (problem) throw new Error(problem);
				},
				getSubagentModel: (agentName) => this.modelPrefs.getSubagentModel(agentName),
				getSubagentThinkingLevel: (agentName) => this.modelPrefs.getSubagentThinking(agentName),
				gate,
				createGate: () => this.createPermissionGate(),
				createExtensions: (sessionId, cwd, names) => {
					let cleanup: (() => void) | undefined;
					const extensions = [
						markdownImages(
							this.media,
							() => {
								if (this.trustStore.get(cwd) === false || !this.isProjectTrusted(cwd)) throw Error("Denied");
								return cwd;
							},
							(id) =>
								!this.stopping &&
								id === sessionId &&
								this.runningSubagents.has(id) &&
								!this.deletingSessions.has(id),
						),
						makeUiResultsExtension({
							isAlive: (id) => id === sessionId && this.runningSubagents.has(id),
							onError: (source, error) => log.warn("subagent UI result append failed", source, error),
						}),
					];
					if (names.length)
						extensions.push(
							makeChannelsExtension({
								...this.channelExtensionOptions(cwd, modeRef),
								isSessionAlive: (id) => !this.stopping && id === sessionId && this.runningSubagents.has(id),
								onSnapshot: (id, entries) => this.channelSubs.reportEntries(id, entries),
								onSessionCleanup: (dispose) => {
									cleanup = dispose;
								},
							}),
						);
					return {
						extensions,
						dispose: () => cleanup?.(),
					};
				},
				getPermissionMode,
				traces: this.traces,
				bindExtensions: (session, cwd, onWaiting) =>
					this.bindSessionExtensions(session, session.sessionId, cwd, onWaiting),
				registerRun: (id, handle) => {
					this.assertRunning();
					if (this.deletingSessions.has(id)) throw new Error("Session deletion is in progress");
					this.runningSubagents.set(id, handle);
				},
				unregisterRun: (id) => {
					this.runningSubagents.delete(id);
					if (!this.registry.has(id)) {
						this.liveTranscripts.delete(id);
						this.streamGuard.cleanup(id);
						this.eventRates.delete(id);
					}
				},
				onEvent: (sessionId, event, abort) => this.emitSubagentEvent(sessionId, event, abort),
			} satisfies import("./tools/subagent/runner").RunSubagentDeps;
			const group = new SubagentGroup({
				...deps,
				delivery: this.automaticDelivery,
				onReturnBlocked: (sessionId) => {
					this.goals.get(modeRef)?.pause("error", "report");
					this.extensionNotifyEmitter.emit({
						sessionId,
						extensionPath: "<inline:subagent-reports>",
						message: SUBAGENT_REPORT_BLOCKED_NOTICE,
						level: "warning",
					});
				},
				availability: (session) => {
					if (parentProblem(session) || this.wakePauses.has(session.sessionId)) return "paused";
					if (
						this.pendingControls.has(session.sessionId) ||
						session.isCompacting ||
						(session.sessionFile && this.fileOperations.has(session.sessionFile))
					)
						return "busy";
					return "ready";
				},
				parent: (id) => {
					// Existing owned delegations may append cleanup facts during the shutdown fence.
					const entry = this.registry.get(id);
					if (!entry || entry.readOnly || entry.modeRef !== modeRef || this.sessionDisposals.has(entry))
						throw new Error("Subagent parent owner is unavailable");
					return entry.session;
				},
				onSnapshot: (id, runs) => this.emitEvent(id, { type: "subagent_update", runs }),
				onReportPending: (id, pending) => this.emitEvent(id, { type: "subagent_report_pending", pending }),
				onError: (error) => log.warn("subagent facts could not be saved", error),
			});
			this.subagentGroups.set(modeRef, group);
			tools.push(
				makeSubagentTool({ group }),
				...makeSubagentControlTools(group, (id) => {
					const child = this.runningSubagents.get(id);
					if (child?.gate?.listPending().length) return "permission";
					if (child?.dialogs?.listPending().length) return "interaction";
					return "unknown";
				}),
			);
		}
		return tools;
	}

	/**
	 * 内置 subagent 执行器是否优先：构造参数（测试/嵌入宿主 override）> model-prefs.json 实时值 > true。
	 * 只影响新会话创建（调用点已 async，故在最早异步点预读一次，避免同步 buildCustomTools 内读盘）。
	 */
	private async subagentPreferBuiltin(): Promise<boolean> {
		return resolveSubagentPreferBuiltin(
			this.options.subagentPreferBuiltin,
			await this.modelPrefs.getSubagentPreferBuiltin(),
		);
	}

	/** 内置宿主扩展随资源加载器注册；请求压缩策略与收尾观测保持独立职责。 */
	private buildExtensionFactories(
		cwd: string,
		confirm: PermissionConfirm | undefined,
		modeRef?: PermissionModeRef,
	): InlineExtension[] {
		const factories: InlineExtension[] = [];
		const loadProjectFolders = this.options.desktopIntegration?.loadProjectFolders;
		if (loadProjectFolders) factories.push(projectFoldersContext(() => loadProjectFolders(cwd)));
		if (this.memory) factories.push(memoryExtension(this.memory));
		factories.push((pi) => {
			pi.on("input", () => (this.stopping ? { action: "handled" } : { action: "continue" }));
		});
		if (this.options.permissionGates !== false && this.options.permissionExtension !== false) {
			// confirm 直接桥到 PermissionGate（携带 kind/suggestDir 元数据，驱动「允许此目录」）；
			// 未提供时扩展自行回退 ctx.ui.confirm（无元数据）；modeRef 同款闭包注入（D1：
			// 按会话内存态，每次 tool_call 实时读，无 modeRef 的调用方如 draft 斜杠命令恒 default）
			factories.push(
				makePermissionGateExtension(getAgentDir(), {
					projectRoot: cwd,
					confirm,
					getMode: () => modeRef?.current ?? "default",
				}),
			);
		}
		// 压缩收尾观测。摘要输入由 SDK 处理，提前触发在 wireSession 绑定的请求策略中。
		// 观测双通道：log（快速 grep）+ trace_custom `compaction_guard` 行（reducer 未知类型 no-op）
		factories.push(
			makeCompactionGuardExtension({
				reporter: (sessionId, observation) => {
					const entry = this.registry.get(sessionId);
					if (entry && entry.modeRef === modeRef)
						this.traces.recordCustom(sessionId, "compaction_guard", observation, entry.session);
				},
			}),
		);
		factories.push(
			makeChannelsExtension({
				...this.channelExtensionOptions(cwd, modeRef),
				onSnapshot: (sessionId, entries) => {
					if (this.registry.get(sessionId)?.modeRef !== modeRef) return;
					this.channelSubs.reportEntries(sessionId, entries);
				},
				onContextSnapshot: (sessionId, root, entries, snapshotId) => {
					const entry = this.registry.get(sessionId);
					if (
						entry &&
						entry.modeRef === modeRef &&
						!entry.readOnly &&
						this.channelWake.pending(sessionId).length
					)
						this.channelContexts.set(entry.session, { root, entries, snapshotId });
				},
				isSessionAlive: (sessionId) =>
					!this.stopping && modeRef !== undefined && this.registry.get(sessionId)?.modeRef === modeRef,
				onSessionCleanup: (cleanup) => {
					if (modeRef) this.channelWatchCleanups.set(modeRef, cleanup);
				},
			}),
		);
		factories.push(
			markdownImages(
				this.media,
				(id) => this.mediaDirectory(id),
				(id) => {
					const entry = this.registry.get(id);
					return (
						!!entry &&
						!!modeRef &&
						entry.modeRef === modeRef &&
						!entry.readOnly &&
						!this.stopping &&
						!this.sessionDisposals.has(entry) &&
						!this.deletingSessions.has(id)
					);
				},
			),
			makeUiResultsExtension({
				onHost: (append) => {
					if (modeRef) this.subagentGroups.get(modeRef)?.bindHost(append);
				},
				onTurnBoundary: () => {
					if (modeRef) this.subagentGroups.get(modeRef)?.clearSources();
				},
				onSubagentCall: (source, _ctx, append) => {
					if (modeRef) this.subagentGroups.get(modeRef)?.noteCall(source, append);
				},
				isAlive: (sessionId) => {
					const entry = this.registry.get(sessionId);
					return modeRef !== undefined && entry?.modeRef === modeRef && !entry.readOnly;
				},
				onError: (source, error) => {
					log.warn("ui result append failed", source, error);
					const entry = this.registry.get(source.sessionId);
					if (entry && entry.modeRef === modeRef)
						this.traces.recordCustom(
							source.sessionId,
							"ui_result_persistence_error",
							{
								toolCallId: source.toolCallId,
								kind: source.kind,
								error: error instanceof Error ? error.message : String(error),
							},
							entry.session,
						);
				},
			}),
		);
		// todo-reminder 最后：compaction 后恢复注入的任务列表不被上游折叠
		factories.push(
			makeSubagentReportsExtension(() => (modeRef ? this.subagentGroups.get(modeRef) : undefined)),
		);
		if (modeRef) factories.push(goalExtension(() => this.goals.get(modeRef)));
		factories.push(makeTodoReminderExtension());
		return factories;
	}

	/**
	 * 扩展绑定（无条件，与权限门逃生舱解耦）：对话框宿主 + mode "rpc"（官方半可用语义，
	 * D9：hasUI=true + 对话框可用 + TUI 专属明确降级）+ onError 接 log/trace。
	 * 子代理复用此桥接，但保持自己的会话身份与对话框生命周期。
	 */
	private async bindSessionExtensions(
		session: AgentSession,
		sessionId: string,
		cwd: string,
		onDialogState?: (waiting: boolean) => void,
	): Promise<ExtensionDialogHost> {
		const dialogs = new ExtensionDialogHost({
			onRequest: (req) => {
				onDialogState?.(true);
				this.publishInteraction(this.extensionDialogRequestEmitter, { ...req, cwd });
			},
			onResolved: (result) => {
				onDialogState?.(dialogs.listPending().length > 0);
				this.publishInteraction(this.extensionDialogResolvedEmitter, result);
			},
		});
		dialogs.bind(sessionId, cwd);
		this.constructionDialogs.add(dialogs);
		const recordExtensionError = (err: ExtensionError): void => {
			if (err.event === "session_shutdown") this.shutdownErrors.get(session)?.push(err);
			log.error("extension error", sessionId, err);
			try {
				this.traces.recordCustom(
					sessionId,
					"extension_error",
					{
						path: err.extensionPath,
						event: err.event,
						error: err.error,
					},
					session,
				);
			} catch {
				// trace 不可用不影响扩展运行
			}
		};
		try {
			await session.bindExtensions({
				uiContext: makeUiContext({
					dialogs,
					onNotify: (message, level, source) => {
						this.extensionNotifyEmitter.emit({ sessionId, extensionPath: source, message, level });
					},
					onEditorText: (text, source) => this.extensionEditorTextEmitter.emit({ sessionId, text, source }),
				}),
				mode: "rpc",
				onError: recordExtensionError,
			});
		} catch (error) {
			dialogs.dispose();
			throw error;
		} finally {
			this.constructionDialogs.delete(dialogs);
		}

		return dialogs;
	}

	private async getModelRuntime(): Promise<ModelRuntime> {
		if (this.modelRuntime) return this.modelRuntime;
		if (!this.modelPromise) {
			this.modelPromise = ModelRuntime.create();
		}
		this.modelRuntime = await this.modelPromise;
		return this.modelRuntime;
	}

	private readonly runningSubagents = new Map<string, SubagentRunHandle>();
	private readonly goals = new WeakMap<PermissionModeRef, SessionGoals>();
	private readonly subagentGroups = new WeakMap<PermissionModeRef, SubagentGroup>();
	private hasActiveWork(entry: RegisteredSession): boolean {
		return !!this.goals.get(entry.modeRef)?.active || !!this.subagentGroups.get(entry.modeRef)?.hasActive();
	}
	/** LAN inspection borrows the running child without registering a desktop view or subscribing to IPC. */
	readonly lanSubagentSource = new LanSubagentSource({
		root: () => subagentSessionsRoot(),
		liveParent: (meta) => {
			const entry = this.registry.get(meta.sessionId);
			if (!entry) return undefined;
			if (
				entry.readOnly ||
				!entry.session.sessionFile ||
				!meta.sessionFile ||
				this.fileOperations.key(entry.session.sessionFile) !== this.fileOperations.key(meta.sessionFile)
			)
				return [];
			return this.subagentGroups.get(entry.modeRef)?.snapshot(entry.session) ?? [];
		},
		liveChild: (id) => {
			const handle = this.runningSubagents.get(id);
			const source = handle?.getSource?.();
			if (!source) return undefined;
			const live = this.liveTranscripts.get(id) ?? new LiveTranscript();
			return {
				parentSessionId: handle?.parentSessionId,
				source,
				sequence: live.sequence,
				snapshot: () =>
					live.snapshot(source.sessionManager.getBranch(), {
						streaming: source.isStreaming,
						compacting: source.isCompacting,
						ownerSessionId: id,
					}),
			};
		},
	});
	private viewedSubagentId: string | undefined;

	setViewedSubagent(sessionId?: string): void {
		this.viewedSubagentId = sessionId;
	}

	private emitSubagentEvent(sessionId: string, event: SessionEvent, abort: () => Promise<void>): void {
		this.emitEvent(sessionId, event, {
			forward: this.viewedSubagentId === sessionId && this.registry.has(sessionId),
			recordTrace: false,
			abort,
		});
	}

	private readonly liveTranscripts = new Map<string, LiveTranscript>();
	private publishEvent(
		sessionId: string,
		event: SessionEvent,
		forward = true,
		rawUser?: object,
		rawToolResult?: object,
	): void {
		if (["entry_appended", "message_end", "session_info_changed", "agent_settled"].includes(event.type)) {
			const owner = this.registry.get(sessionId);
			const source = this.runningSubagents.get(sessionId)?.getSource?.();
			const manager =
				source?.sessionManager ?? (owner && !owner.readOnly ? owner.session.sessionManager : undefined);
			// 逐追加事件同步认证；无论有无检视，都不能将连续追加合并成不可认证的增量。
			if (manager) {
				const viewOwner = owner && this.sourceOwner(owner);
				const hasView = !!viewOwner && this.sourceSnapshots.has(viewOwner);
				if (event.type === "entry_appended" && viewOwner && hasView)
					this.sourceSnapshots.noteAppend(
						viewOwner,
						event.entry,
						manager.getEntryCount(),
						manager.getSessionFile(),
						manager,
					);
				this.sourceSnapshots.notePersisted(
					manager,
					manager.getSessionFile(),
					event.type === "entry_appended" && !hasView ? event.entry : undefined,
				);
			}
			queueMicrotask(() => {
				const delayedManager = manager ?? this.runningSubagents.get(sessionId)?.getSource?.()?.sessionManager;
				if (!delayedManager) return;
				if (!manager) this.sourceSnapshots.notePersisted(delayedManager, delayedManager.getSessionFile());
				if (
					!owner ||
					this.registry.get(sessionId) !== owner ||
					!this.sourceSnapshots.has(this.sourceOwner(owner))
				)
					return;
				this.sourceSnapshots.noteAppend(
					this.sourceOwner(owner),
					delayedManager.getEntry(delayedManager.getLeafId() ?? ""),
					delayedManager.getEntryCount(),
					delayedManager.getSessionFile(),
					delayedManager,
				);
			});
		}
		// The initial composer record and its bubble become observable together via goal_update.
		if (event.type === "entry_appended" && goalSubmission(readGoalRecord(event.entry))) return;
		let live = this.liveTranscripts.get(sessionId);
		if (!live) {
			live = new LiveTranscript();
			this.liveTranscripts.set(sessionId, live);
		}
		// Capturing the branch on every delta would copy long history repeatedly. Only turn_start needs it.
		live.apply(
			event,
			event.type === "turn_start"
				? (this.runningSubagents.get(sessionId)?.getBranch() ??
						this.registry.get(sessionId)?.session.sessionManager.getBranch() ??
						[])
				: [],
			rawUser,
			rawToolResult,
		);
		if (this.sessionCatalog && (event.type === "agent_settled" || event.type === "session_info_changed")) {
			const file = this.registry.get(sessionId)?.session.sessionManager.getSessionFile();
			if (file)
				void this.sessionCatalog.invalidate(file).catch((error) => log.warn("catalog update failed", error));
		}
		if (forward) this.eventEmitter.emit({ sessionId, event, sequence: live.sequence });
		this.schedules?.turns.record(sessionId, event);
	}
	getSessionEventSequence(sessionId: string): number {
		return this.liveTranscripts.get(sessionId)?.sequence ?? 0;
	}
	getLoadedSessions(): import("@percho/shared").LoadedSessionSummary[] {
		return this.registry.list().map((entry) => ({
			subagents: entry.readOnly ? undefined : this.subagentGroups.get(entry.modeRef)?.snapshot(entry.session),
			meta: this.catalogMeta(this.registry.toMeta(entry)),
			sequence: this.getSessionEventSequence(entry.session.sessionId),
			pendingMessages: this.projectPendingMessages(entry),
			permissionMode: entry.modeRef.current,
			streaming: entry.session.isStreaming,
			compacting: entry.session.isCompacting,
			goal: this.goals.get(entry.modeRef)?.current ?? null,
			channelWakePause: this.wakePauses.get(entry.session.sessionId) ?? null,
		}));
	}
	getSessionBaseline(
		sessionId: string,
		options: { imageMode?: "references"; historyTurns?: number } = {},
	): import("@percho/shared").SessionBaseline {
		const entry = this.requireSession(sessionId);
		const source =
			options.imageMode === "references" || options.historyTurns !== undefined
				? this.sourceSnapshot(entry)
				: undefined;
		let window: SelectedHistory | undefined;
		const live = this.liveTranscripts.get(sessionId) ?? new LiveTranscript();
		const endProjection = measureSessionSwitch("historyProjection");
		let transcript = live.snapshot(
			source?.branch ?? this.sessionBranch(entry),
			{
				ownerSessionId: entry.session.sessionId,
				streaming: entry.session.isStreaming,
				compacting: entry.session.isCompacting,
			},
			source
				? (branch) => {
						if (options.historyTurns !== undefined) {
							window = this.historyPager.tail(
								source,
								branch,
								{
									turns: options.historyTurns,
									hydrationToken: this.historyToken(entry.modeRef),
									references: options.imageMode === "references",
								},
								(history, references) =>
									references
										? this.sourceSnapshots.project(source, true, history)
										: toBranchSessionMessages(history, entry.session.sessionId, source.branch),
							);
							return window.messages;
						}
						return this.sourceSnapshots.project(source, true, branch);
					}
				: undefined,
			source && options.imageMode === "references"
				? (sourceId, kind, images, details) =>
						this.sourceSnapshots.projectTransient(source, sourceId, kind, images, details)
				: undefined,
		);
		endProjection();
		const group = this.subagentGroups.get(entry.modeRef);
		if (group && !entry.readOnly)
			transcript = applySubagentSnapshot(transcript, group.snapshot(entry.session));
		if (window) transcript.history = window.history;
		const baseline: import("@percho/shared").SessionBaseline = {
			hydrationToken: this.historyToken(entry.modeRef),
			meta: this.catalogMeta(this.registry.toMeta(entry)),
			sequence: live.sequence,
			transcript: {
				...transcript,
				pendingMessages: this.projectPendingMessages(entry),
				todos: this.readTodos(entry),
			},
			permissionMode: entry.modeRef.current,
			goal: this.goals.get(entry.modeRef)?.current ?? null,
			channelWakePause: this.wakePauses.get(sessionId) ?? null,
		};
		if (window && Buffer.byteLength(JSON.stringify(baseline)) > RUNTIME_MESSAGE_BYTES - 4096)
			throw new Error(
				"HISTORY_PAGE_TOO_LARGE: complete history and active output exceed the logical message budget; nothing was truncated",
			);
		recordSessionSwitchPayload(baseline);
		return baseline;
	}
	getSessionNavigation(sessionId: string): import("@percho/shared").SessionNavigation {
		const entry = this.requireSession(sessionId),
			source = this.sourceSnapshot(entry),
			live = this.liveTranscripts.get(sessionId) ?? new LiveTranscript(),
			prefix = live.persistentPrefix(source.branch);
		return this.historyPager.navigation(source, prefix);
	}
	getSessionHistoryPage(sessionId: string, cursor: string): import("@percho/shared").SessionHistoryPage {
		const entry = this.requireSession(sessionId),
			source = this.sourceSnapshot(entry);
		const live = this.liveTranscripts.get(sessionId) ?? new LiveTranscript();
		const prefix = live.persistentPrefix(source.branch);
		const selected = this.historyPager.older(
			source,
			prefix,
			cursor,
			{ hydrationToken: this.historyToken(entry.modeRef) },
			(history, references) =>
				references
					? this.sourceSnapshots.project(source, true, history)
					: toBranchSessionMessages(history, entry.session.sessionId, source.branch),
		);
		return { messages: selected.uiMessages, history: selected.history };
	}
	private emitEvent(
		sessionId: string,
		event: SessionEvent,
		options: {
			forward?: boolean;
			recordTrace?: boolean;
			abort?: () => Promise<void>;
			traceOwner?: object;
		} = {},
	): void {
		const rawUser =
			event.type === "message_start" && event.message.role === "user" ? event.message : undefined;
		const rawToolResult =
			event.type === "message_end" && event.message.role === "toolResult" ? event.message : undefined;
		if (event.type === "message_start" || event.type === "message_end")
			event = { ...event, message: projectComposerMessage(event.message) };
		if (event.type === "agent_end")
			event = { ...event, messages: event.messages.map(projectComposerMessage) };
		if (event.type === "queue_update")
			event = {
				...event,
				steering: event.steering.map(composerQueueText),
				followUp: event.followUp.map(composerQueueText),
			};
		this.eventRates.tick(sessionId);
		if (event.type === "turn_end" && event.message.role === "assistant") {
			const snapshots = liveMarkdownImages(event.message);
			if (snapshots) event = { ...event, markdownImages: snapshots };
		}
		if (
			event.type === "turn_end" &&
			event.message.role === "assistant" &&
			event.message.stopReason === "error"
		) {
			// message_end 已持久化；只给转发副本加定位，不改 SDK 消息或磁盘内容。
			const terminal = this.registry
				.get(sessionId)
				?.session.sessionManager.getBranch()
				.findLast((entry) => entry.type === "message");
			if (
				terminal?.type === "message" &&
				terminal.message.role === "assistant" &&
				terminal.message.timestamp === event.message.timestamp
			)
				event = { ...event, retryEntryId: terminal.id };
		}
		// 会话标题全量落一行日志（决策 7：不截断）：用户拿 UI 里看到的标题（含自动命名的 …）
		// 能直接 grep 主日志定位会话，不再只靠 prompt 行的 120 字符截断
		if (event.type === "session_info_changed") log.info("session renamed", sessionId, { name: event.name });
		// message_update 携带全量快照（partial + message），平方放大事故源头，先瘦身再分发
		if (event.type === "message_update") event = slimMessageUpdate(event);
		// toolResult 大结果四份快照重复携带（0.5.2 白屏事故降压层）：image base64 剥除 + 超长 text 截断
		event = slimBulkyEvent(event);
		// 流式熔断：病态输出（空白洪流/超量）trip 后 abort 会话，并丢弃后续增量（trace 与转发同步止血）
		const verdict = this.streamGuard.inspect(sessionId, event);
		if (verdict !== "pass") {
			if (verdict !== "suppress") {
				log.error("stream guard tripped, aborting session", sessionId, { verdict });
				const entry = this.registry.get(sessionId);
				void (options.abort ? options.abort() : entry?.session.abort())?.catch(() => {});
				// 熔断显形：合成 stream_guard_tripped UI 事件（subagent_mutex 同款：union + IPC 转发 +
				// 不进 trace），reducer 产 warning 条——否则「回复戛然而止」零 UI 信号。
				// 合成事件直接 emit，不喂回 streamGuard.inspect（防线不能自触发）。
				this.publishEvent(sessionId, { type: "stream_guard_tripped", verdict }, options.forward);
			}
			return;
		}
		if (
			options.recordTrace !== false &&
			event.type !== "subagent_mutex" &&
			event.type !== "stream_guard_tripped" &&
			event.type !== "subagent_update" &&
			event.type !== "subagent_report_pending" &&
			event.type !== "pending_messages" &&
			event.type !== "channel_wake_pause"
		)
			this.traces.record(
				sessionId,
				event as import("@earendil-works/pi-coding-agent").AgentSessionEvent,
				options.traceOwner,
			);
		this.publishEvent(sessionId, event, options.forward, rawUser, rawToolResult);
		if (event.type === "queue_update") this.publishPendingMessages(sessionId, options.forward);
	}

	/** 待发送列表的独立投影事件：SDK 的 queue_update 保持原样，UI 只读这一份带身份与附件的数据。 */
	private publishPendingMessages(sessionId: string, forward = true): void {
		const entry = this.registry.get(sessionId);
		const pendingMessages = entry ? this.projectPendingMessages(entry) : [];
		this.publishEvent(sessionId, { type: "pending_messages", pendingMessages }, forward);
	}

	async init(): Promise<void> {
		this.traces.initialize();
		void this.ensureChannelDeleteRecovery().catch((error) => this.deletionCleanup.defer(error));
		await this.getModelRuntime();
	}

	/** 项目文件列表（@ 补全数据源，相对路径、目录带尾 /，TTL 缓存） */
	async listProjectFiles(cwd?: string): Promise<string[]> {
		return walkProjectFiles(cwd || this.options.defaultCwd || process.cwd());
	}

	async getDailyDir(): Promise<string | null> {
		if (this.options.disabledDailyAgentDir) return null;
		const directory = join(getAgentDir(), "daily");
		await mkdir(directory, { recursive: true });
		return directory;
	}

	private async assertDailyAllowed(cwd: string): Promise<void> {
		const agent = this.options.disabledDailyAgentDir;
		if (!agent) return;
		const daily = resolve(agent, "daily");
		const isWithin = (root: string, path: string) => {
			const rel = relative(root, resolve(path));
			return rel === "" || (rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel));
		};
		if (isWithin(daily, cwd))
			throw new Error(`${REMOTE_DAILY_UNAVAILABLE}: Remote daily sessions are unavailable`);
		try {
			const [canonicalDaily, canonicalCwd] = await Promise.all([realpath(daily), realpath(cwd)]);
			if (isWithin(canonicalDaily, canonicalCwd))
				throw new Error(`${REMOTE_DAILY_UNAVAILABLE}: Remote daily sessions are unavailable`);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}

	private async assertSessionDailyAllowed(file: string, subagent = false): Promise<void> {
		if (!this.options.disabledDailyAgentDir) return;
		const header = await (subagent ? readAppendableSessionHeader(file) : readSessionHeader(file));
		if (header.status !== "valid") throw new Error(`Session header unavailable: ${header.reason}`);
		await this.assertDailyAllowed(header.meta.cwd);
	}

	createSession(options: CreateSessionOptions, creation?: ScheduledCreation): Promise<SessionMeta> {
		if (this.projectDeletion?.isDeleting(options.cwd || this.options.defaultCwd || process.cwd()))
			throw new Error("Project deletion is in progress");
		return this.trackCreation(() => this.createSessionOnce(options, creation));
	}
	private async createSessionOnce(
		options: CreateSessionOptions,
		creation?: ScheduledCreation,
		lanCreation?: LanCreation,
	): Promise<SessionMeta> {
		const requested = options.cwd || this.options.defaultCwd || process.cwd();
		await this.assertDailyAllowed(requested);
		const runtime = await this.getModelRuntime();
		this.assertRunning();
		this.options.localSessionPaths?.assertCwd(requested);
		const cwd = this.options.validateWorkspace ? await validateProjectDirectory(requested) : requested;
		await this.assertDailyAllowed(cwd);
		if (this.projectDeletion?.isDeleting(cwd)) throw new Error("Project deletion is in progress");
		this.assertRunning();
		let channelRoot: string | undefined;
		let current: string | undefined;
		try {
			current = await realpath(cwd);
		} catch (error) {
			if (
				options.channelProjectRoot ||
				this.options.validateWorkspace ||
				(error as NodeJS.ErrnoException).code !== "ENOENT"
			)
				throw error;
			// Legacy embedders can construct in-memory sessions before their cwd exists.
		}
		if (current) {
			// A separately selected nested directory is its own project unless the host explicitly binds it.
			const bound = options.channelProjectRoot ? await realpath(options.channelProjectRoot) : undefined;
			if (bound) {
				const rel = relative(bound, current);
				if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
					throw new Error("Channel project root does not contain cwd");
			}
			try {
				channelRoot = await resolveChannelProject(current, bound);
			} catch (error) {
				if (options.channelProjectRoot || !isGitUnavailableError(error)) throw error;
			}
		}
		const model =
			options.provider && options.modelId ? runtime.getModel(options.provider, options.modelId) : undefined;
		const session = await this.wireSession(
			cwd,
			undefined,
			async (deps) => {
				const { settingsManager, resourceLoader } = await deps.load();
				await lanCreation?.verify();
				return createAgentSession({
					cwd,
					modelRuntime: runtime,
					model,
					thinkingLevel: options.thinkingLevel as ThinkingLevel | undefined,
					tools: this.options.tools,
					customTools: this.buildCustomTools(
						deps.gate,
						deps.preferBuiltin,
						deps.getPermissionMode,
						deps.modeRef,
						settingsManager.isProjectTrusted(),
						{ cwd, settingsManager, resourceLoader },
					),
					sessionManager: SessionManager.create(cwd),
					settingsManager,
					resourceLoader,
					...codemodeSessionOptions(settingsManager, getAgentDir()),
				});
			},
			channelRoot,
			undefined,
			creation,
			lanCreation,
		);
		if (channelRoot) {
			try {
				await this.getChannelHost().bind(session.sessionId, channelRoot, resolve(cwd));
			} catch (error) {
				const entry = this.registry.get(session.sessionId);
				if (entry) await this.disposeSession(entry);
				throw error;
			}
		}
		log.info("session created", session.sessionId, { cwd });
		return this.toMetaOrThrow(session.sessionId);
	}

	/**
	 * 打开会话（幂等 + single-flight，spec D4）：
	 * - key = 规范化绝对路径 → 同一文件并发 open 共享一次构造；
	 * - 已在 registry 的 sessionId 直接返回现有 entry 的最新 meta，**不构造第二实例**
	 *   （短路在资源加载/扩展构造之前，重复 open 不再重复 subscribe/trace）；
	 * - 失败（含构造失败）必清 in-flight key → 可重试。
	 */
	async openSession(
		filePath: string,
		background = false,
		directory?: WakeDirectory,
		checkAdmission?: () => void,
	): Promise<SessionMeta> {
		const target = this.options.localSessionPaths?.resolveFile(filePath) ?? resolve(filePath);
		const source = this.fileOperations.key(target);
		// Child ownership follows the source, but a spelled child path must never escape its root.
		const agentDir = getAgentDir();
		const childRoot = subagentSessionsRoot(agentDir);
		const subagent =
			inside(childRoot, target) || inside(subagentSessionsRoot(this.fileOperations.key(agentDir)), source);
		const key = subagent ? await canonicalSubagentFile(childRoot, target) : target;
		if (subagent && key !== source) throw new Error("Subagent session source changed during open");
		const meta = await this.trackCreation(() =>
			this.openFlights.run(source, () =>
				this.fileOperations.run([key], "open", async () => {
					await this.assertSessionDailyAllowed(key, subagent);
					await (await this.archives()).assertOpen(key);
					checkAdmission?.();
					return this.openSessionOnce(key, source, background, directory, subagent, checkAdmission);
				}),
			),
		).catch(async (error: unknown) => {
			const pause = await this.sessionControls.pauseForFile(key);
			if (pause)
				throw new Error(
					`CHANNEL_WAKE_PAUSED: ${pause.message ?? pause.reason}; ${error instanceof Error ? error.message : String(error)}`,
				);
			throw error;
		});
		const entry = this.registry.get(meta.sessionId);
		if (!background && entry) {
			this.foregroundSessions.add(entry);
			if (!entry.readOnly && this.schedules) {
				await this.schedules.syncOpened(entry);
				Object.assign(meta, this.catalogMeta(this.registry.toMeta(entry)));
			}
			const cleanup = this.backgroundCleanup.get(meta.sessionId);
			if (cleanup) clearTimeout(cleanup.timer);
			this.backgroundCleanup.delete(meta.sessionId);
		}
		return meta;
	}

	private async openSessionOnce(
		filePath: string,
		source: string,
		background: boolean,
		directory: WakeDirectory | undefined,
		subagent: boolean,
		checkAdmission?: () => void,
	): Promise<SessionMeta> {
		// 先按规范路径复用在册实例，不能为了查header再次完整解析图片文件。
		if (this.fileOperations.key(filePath) !== source) throw new Error("Session source changed during open");
		const registered = this.registry.list().find((entry) => {
			if (!entry.session.sessionFile) return false;
			try {
				return this.fileOperations.key(entry.session.sessionFile) === source;
			} catch {
				return false;
			} // 无关的损坏来源不能阻止本次打开。
		});
		if (registered) {
			if (subagent && !registered.readOnly) throw new Error("Subagent session is loaded as writable");
			await this.assertDailyAllowed(registered.cwd);
			if (this.projectDeletion?.isDeleting(registered.cwd))
				throw new Error("Project deletion is in progress");
			if (existsSync(filePath) && (await readSessionHeaderId(filePath)) !== registered.session.sessionId)
				throw new Error("Session file identity changed");
			const disposing = this.sessionDisposals.get(registered);
			if (disposing) {
				await disposing;
				checkAdmission?.();
				return this.openSessionOnce(filePath, source, background, directory, subagent, checkAdmission);
			}
			return this.catalogMeta(this.registry.toMeta(registered));
		}
		if (subagent) return this.openReadOnlySession(filePath);
		await this.assertSessionDailyAllowed(filePath);
		if (this.fileOperations.key(filePath) !== source) throw new Error("Session source changed during open");
		const sourceVersion = this.sourceSnapshots.fileVersion(filePath);
		const endParse = measureSessionSwitch("sdkParse");
		const sessionManager = await openSessionFile(filePath, sourceVersion);
		await this.assertDailyAllowed(sessionManager.getCwd() || process.cwd());
		if (this.deletingSessions.has(sessionManager.getSessionId()))
			throw new Error("Session deletion is in progress");
		if (this.projectDeletion?.isDeleting(sessionManager.getCwd()))
			throw new Error("Project deletion is in progress");
		this.sourceSnapshots.noteLoaded(sessionManager, filePath, sourceVersion);
		endParse();
		const existing = this.registry.get(sessionManager.getSessionId());
		if (existing) {
			const owned = existing.session.sessionManager.getSessionFile();
			if (!owned || this.fileOperations.key(owned) !== this.fileOperations.key(filePath))
				throw new Error("Session identity is ambiguous");
			log.info("session open short-circuited", sessionManager.getSessionId(), { file: filePath });
			return this.catalogMeta(this.registry.toMeta(existing));
		}
		const endRuntime = measureSessionSwitch("runtime");
		const runtime = await this.getModelRuntime();
		endRuntime();
		this.assertRunning();
		const cwd = sessionManager.getCwd() || process.cwd();
		if (this.projectDeletion?.isDeleting(cwd)) throw new Error("Project deletion is in progress");
		this.options.localSessionPaths?.assertCwd(cwd);
		const readOnly = false;
		const initialEntryCount = sessionManager.getEntryCount();
		const binding = await this.getChannelHost().binding(sessionManager.getSessionId());
		if (binding && binding.cwd !== resolve(cwd)) throw new Error("Session binding cwd changed");
		let channelRoot = binding?.root;
		if (!channelRoot) {
			try {
				channelRoot = await resolveChannelProject(cwd);
			} catch (error) {
				// Historical browsing must not require a vanished working directory or a local Git binary.
				if ((error as NodeJS.ErrnoException).code !== "ENOENT" && !isGitUnavailableError(error)) throw error;
			}
		}
		const session = await this.wireSession(
			cwd,
			readOnly,
			async (deps) => {
				const { settingsManager, resourceLoader } = await deps.load();
				return createAgentSession({
					sessionManager,
					modelRuntime: runtime,
					// 与 create 使用相同工具选择；SDK 恢复历史工具声明后仍会叠加 +name/-name。
					tools: this.options.tools,
					settingsManager,
					resourceLoader,
					...codemodeSessionOptions(settingsManager, getAgentDir()),
					customTools: this.buildCustomTools(
						deps.gate,
						deps.preferBuiltin,
						deps.getPermissionMode,
						deps.modeRef,
						!readOnly && settingsManager.isProjectTrusted(),
						{ cwd, settingsManager, resourceLoader },
					),
				});
			},
			channelRoot,
			{ id: sessionManager.getSessionId(), file: filePath, background, directory, checkAdmission },
		);
		if (channelRoot) {
			try {
				await this.getChannelHost().bind(session.sessionId, channelRoot, resolve(cwd));
			} catch (error) {
				const entry = this.registry.get(session.sessionId);
				if (entry) await this.disposeSession(entry);
				throw error;
			}
		}
		// SDK 构造可在宿主订阅前补写模型/思考设置；只认证这些新条目的精确落盘增量。
		this.sourceSnapshots.notePersisted(
			sessionManager,
			filePath,
			sessionManager.getEntries().slice(initialEntryCount),
		);
		log.info("session opened", session.sessionId, { file: filePath });
		return this.toMetaOrThrow(session.sessionId);
	}

	/**
	 * create/open 共有接线：权限三件套（gate/confirmBridge/modeRef）→ 资源加载 → 会话构造
	 * （差异项由 makeSession 提供：create 传 model/tools/thinkingLevel 与新 manager；open 传
	 * 既有 manager + tools，model/thinkingLevel 有意不传——SDK 缺省时从会话文件恢复，
	 * 传了反而覆盖用户原选择，见 sdk.js 恢复分支）→
	 * subagent mutex 通知 → 扩展绑定 → 订阅/注册（gate/dialogs/modeRef 随 entry 单记录）→ trace。
	 */
	private async openReadOnlySession(file: string): Promise<SessionMeta> {
		const sourceOwner = {},
			target = this.fileOperations.key(file);
		const running = [...this.runningSubagents.values()].find((handle) => {
			const source = handle.getSource?.();
			return source?.sessionFile && this.fileOperations.key(source.sessionFile) === target;
		});
		const live = running?.getSource?.();
		const { owner: sessionId, header } = live
			? this.sourceSnapshots.capture(sourceOwner, {
					sessionId: live.sessionId,
					file: live.sessionFile && existsSync(live.sessionFile) ? live.sessionFile : undefined,
					branch: () => live.sessionManager.getBranch(),
					entries: () => live.sessionManager.getEntries(),
					header: () => live.sessionManager.getHeader(),
					loadedFrom: live.sessionManager,
				})
			: this.sourceSnapshots.openReadOnly(sourceOwner, file);
		// 回调只保留小header，不捕获完整初始快照，否则换版本后旧原图仍会被闭包持有。
		const fallbackHeader = header && {
			type: header.type,
			id: header.id,
			version: header.version,
			cwd: header.cwd,
			timestamp: header.timestamp,
			parentSession: header.parentSession,
		};
		try {
			if (this.registry.has(sessionId))
				throw new Error("Session identity is already loaded from a different file");
			const cwd = header?.cwd || process.cwd();
			this.options.localSessionPaths?.assertCwd(cwd);
			const modeRef: PermissionModeRef = { current: "default" },
				gate = new PermissionGate(() => modeRef.current);
			const dialogs = new ExtensionDialogHost({ onRequest: () => {}, onResolved: () => {} });
			gate.bindSession(sessionId);
			dialogs.bind(sessionId, cwd);
			const view = new ReadOnlySessionView(sessionId, file, sourceOwner, {
				running: () => this.runningSubagents.get(sessionId)?.getSource?.(),
				snapshot: () => {
					const active = this.runningSubagents.get(sessionId),
						manager = active?.getSource?.()?.sessionManager;
					if (!active && !existsSync(file)) throw new Error("Read-only source file is missing");
					return this.sourceSnapshots.capture(sourceOwner, {
						sessionId,
						file: existsSync(file) ? file : undefined,
						readOnly: !active,
						branch: () => manager?.getBranch() ?? active?.getBranch() ?? [],
						entries: () => manager?.getEntries() ?? active?.getBranch() ?? [],
						header: () => manager?.getHeader() ?? fallbackHeader,
						loadedFrom: manager,
					});
				},
				exportHtml: exportReadOnlyHtml,
			});
			const entry = {
				session: view,
				cwd,
				unsubscribe: () => {},
				modeRef,
				gate,
				dialogs,
				readOnly: true as const,
			};
			const meta = this.catalogMeta(this.registry.toMeta(entry));
			this.registry.add(entry);
			this.historyToken(modeRef);
			return meta;
		} catch (error) {
			this.sourceSnapshots.release(sourceOwner);
			throw error;
		}
	}

	private async wireSession(
		cwd: string,
		readOnly: false | undefined,
		makeSession: (deps: {
			gate: PermissionGate;
			getPermissionMode: () => PermissionMode;
			modeRef: PermissionModeRef;
			preferBuiltin: boolean;
			/** 两阶段资源加载（信任决策走 projectLoader 既有链路）；懒执行：makeSession 决定时机 */
			load: () => Promise<{ settingsManager: SettingsManagerType; resourceLoader: DefaultResourceLoader }>;
		}) => Promise<CreateAgentSessionResult>,
		channelRoot?: string,
		identity?: {
			id: string;
			file: string;
			background?: boolean;
			directory?: WakeDirectory;
			checkAdmission?: () => void;
		},
		creation?: ScheduledCreation,
		lanCreation?: LanCreation,
	): Promise<AgentSession> {
		this.assertRunning();
		const directory = identity?.background ? this.checkWakeDirectory(cwd, identity.directory) : undefined;
		const checkBackgroundProject = () => {
			creation?.checkProject();
			lanCreation?.check();
			identity?.checkAdmission?.();
			if (!directory) return;
			this.checkWakeDirectory(cwd, directory);
			if (this.trustStore.get(cwd) === false || this.trustStore.get(channelRoot ?? cwd) === false)
				throw new Error("Channel project trust was revoked");
		};
		const control = identity ? await this.sessionControls.read(identity.id, identity.file) : undefined;
		const initialPermission =
			identity && this.schedules?.blockStoredGrant(identity.id)
				? "default"
				: (control?.permissionMode ?? "default");
		if (identity) {
			if (control?.pause) this.wakePauses.set(identity.id, control.pause);
			else this.wakePauses.delete(identity.id);
		}
		this.assertRunning();
		const gate = this.createPermissionGate();
		this.constructionGates.add(gate);
		const modeRef: PermissionModeRef = { current: initialPermission };
		if (channelRoot) this.channelRoots.set(modeRef, channelRoot);
		const mcpOwner = this.mcpRuntime.owner(cwd);
		this.mcpOwners.set(modeRef, mcpOwner);
		let candidate: AgentSession | undefined;
		let candidateDialogs: ExtensionDialogHost | undefined;
		let registered = false,
			released = false;
		try {
			// 权限扩展的确认通道直接桥到 gate（携带 kind/suggestDir 元数据，驱动「允许此目录」/持久化）
			const confirmBridge: PermissionConfirm = (title, message, meta) => gate.confirm(title, message, meta);
			// 已有会话的权限在资源加载和扩展执行前恢复；新会话使用默认权限。
			let loaded: { settingsManager: SettingsManagerType; resourceLoader: DefaultResourceLoader } | undefined;
			const load = async () => {
				this.assertRunning();
				const endResources = measureSessionSwitch("resourceLoad");
				checkBackgroundProject();
				loaded ??= await this.projectLoader.load(cwd, {
					askTrust: identity?.background || creation || lanCreation ? false : undefined,
					confirm: confirmBridge,
					modeRef,
					mcpObserver: mcpOwner.observer,
				});
				checkBackgroundProject();
				endResources();
				this.assertRunning();
				return loaded;
			};
			const preferBuiltin = await this.subagentPreferBuiltin();
			this.assertRunning();
			const endCreate = measureSessionSwitch("createSession");
			const { session, extensionsResult, modelFallbackMessage } = await makeSession({
				gate,
				preferBuiltin,
				load,
				getPermissionMode: () => modeRef.current,
				modeRef,
			});
			endCreate();
			candidate = session;
			checkBackgroundProject();
			if (!readOnly)
				this.goals.set(
					modeRef,
					new SessionGoals(
						session,
						(goal, submission) => {
							if (this.registry.get(session.sessionId)?.modeRef === modeRef)
								this.emitEvent(session.sessionId, {
									type: "goal_update",
									goal,
									...(submission && { submission }),
								});
						},
						() => this.subagentGroups.get(modeRef)?.awaitingReports() ?? false,
					),
				);
			const goals = this.goals.get(modeRef);
			this.installRequestContext(session, goals);
			const bridge = session.resourceLoader && composerInputBridge(session.resourceLoader);
			if (bridge && !readOnly && this.options.nativeAudio) {
				bridge.audio = new NativeAudio(
					session,
					this.media,
					() => this.registry.get(session.sessionId)?.session === session,
				);
				bridge.audio.install(bridge.audioReadDescription);
			}
			if (!readOnly) await this.subagentGroups.get(modeRef)?.bindSession(session);
			mcpOwner.bind(session.sessionId);
			if (!readOnly) session.setCompactionPolicy(createCompactionRequestPolicy(getAgentDir()));
			this.applyQueueModes(session);
			this.assertRunning();
			const mutex = applySubagentMutex(session, extensionsResult, preferBuiltin);
			if (mutex.shadowed.length > 0) {
				log.info("third-party subagent tools shadowed", session.sessionId, mutex);
				for (const shadowed of mutex.shadowed) {
					this.emitEvent(session.sessionId, {
						type: "subagent_mutex",
						extensionPath: shadowed.extensionPath,
						tools: shadowed.tools,
					});
				}
			}
			gate.bindSession(session.sessionId);
			const endBind = measureSessionSwitch("bindExtensions");
			checkBackgroundProject();
			if (creation && session.sessionFile)
				creation.beforeBind({ sessionId: session.sessionId, sessionFile: session.sessionFile });
			const dialogs = await this.bindSessionExtensions(session, session.sessionId, cwd);
			endBind();
			candidateDialogs = dialogs;
			this.assertRunning();
			const unsubscribeEvents = session.subscribe((event) => {
				goals?.observe(event);
				autoNameSession(
					session,
					event.type === "message_start" || event.type === "message_end"
						? { ...event, message: projectComposerMessage(event.message) }
						: event,
				);
				const run = this.automaticRuns.get(session);
				if (run) {
					// Publication may precede consumption. Confirm candidates only in the final request context.
					if (
						event.type === "message_start" &&
						event.message.role === "user" &&
						!scheduledRunId(event.message)
					)
						run.humanCandidates.add(event.message.timestamp);
					const reduced = reduceTaskRun(run.state, event);
					run.state = reduced.state;
					if (reduced.outcome) run.outcome = reduced.outcome;
				}
				if (event.type === "agent_settled") this.subagentGroups.get(modeRef)?.reconcileReportPending();
				this.emitEvent(session.sessionId, event, { traceOwner: session });
				if (event.type === "agent_settled") this.automaticDelivery.check(session.sessionId);
			});
			const manager = session.sessionManager;
			const unsubscribeSettings = manager.observeModelSettingsAppend((file) => {
				const entry = this.registry.get(session.sessionId);
				if (entry?.session === session)
					return this.sourceSnapshots.prepareModelSettingsAppend(entry, manager, file);
			});
			const unsubscribe = () => {
				unsubscribeSettings();
				unsubscribeEvents();
			};
			this.constructionGates.delete(gate);
			try {
				if (this.registry.has(session.sessionId))
					throw new Error(`Session already registered: ${session.sessionId}`);
				const register = () => {
					this.assertRunning();
					checkBackgroundProject();
					// A toggle may have committed while the session was binding extensions.
					if (!readOnly && this.projectLoader.sessionSkills(session.resourceLoader)?.needsSkillRefresh())
						this.applySkillRefresh(session);
					this.registry.add({
						session,
						modelFallbackMessage,
						unsubscribe,
						cwd,
						gate,
						dialogs,
						modeRef,
						readOnly: readOnly || undefined,
					});
					registered = true;
					lanCreation?.record(session.sessionId);
					this.media.openOwner(session.sessionId, modeRef);
				};
				if (readOnly) register();
				else await this.cacheWarming.register(session, register);
				// 这一代开始了：领取新代次（早报过的会话也在这里拿到最终代次；dispose 后重开会是新的一代）
				this.channelSubs.noteSessionOpened(session.sessionId);
				if (goals?.current) this.lanGoalSourceChanged.emit({ kind: "loaded", sessionId: session.sessionId });
			} catch (error) {
				this.historyGate.cancel(session.sessionId, this.historyToken(modeRef));
				try {
					this.channelWatchCleanups.get(modeRef)?.();
				} catch (cleanupError) {
					log.warn("conflicting watcher cleanup failed", session.sessionId, cleanupError);
				} finally {
					this.channelWatchCleanups.delete(modeRef);
				}
				released = true;
				// Release only the new instance: no holder-id cleanup or shutdown emission.
				try {
					releaseEntryResources({ unsubscribe, gate, dialogs });
				} catch (cleanupError) {
					log.warn("conflicting entry cleanup failed", session.sessionId, cleanupError);
				}
				try {
					session.dispose();
				} catch (cleanupError) {
					log.warn("conflicting SDK dispose failed", session.sessionId, cleanupError);
				}
				log.error("session register conflicted; constructed instance disposed", {
					sessionId: session.sessionId,
				});
				throw error;
			}
			if (!readOnly)
				await this.traces.start(session.sessionId, session.sessionManager.getSessionDir(), session);
			this.assertRunning();
			return session;
		} catch (error) {
			mcpOwner.close();
			if (this.constructionGates.delete(gate)) gate.dispose();
			if (candidate && !registered && !released) {
				const unregistered = candidate;
				const attempt = async (cleanup: () => unknown) => {
					try {
						await cleanup();
					} catch (failure) {
						if (this.stopping) this.shutdownFailures.push(failure);
						log.warn("unregistered session cleanup failed", failure);
					}
				};
				await attempt(() => this.historyGate.cancel(unregistered.sessionId, this.historyToken(modeRef)));
				await attempt(() => this.channelWatchCleanups.get(modeRef)?.());
				this.channelWatchCleanups.delete(modeRef);
				await attempt(() => candidateDialogs?.dispose());
				await attempt(() => emitSessionShutdown(unregistered));
				await attempt(() => unregistered.dispose());
			}
			throw error;
		} finally {
			this.constructionGates.delete(gate);
		}
	}

	async listSessions(cwd?: string): Promise<SessionMeta[]> {
		const target = cwd || this.options.defaultCwd || process.cwd();
		const activeIds = this.activeSessionIds();
		return (await this.catalogSessions(target)).filter((item) => !activeIds.has(item.sessionId));
	}

	/** Compatibility snapshot from the catalog, without reading session bodies. */
	async listAllSessions(): Promise<SessionMeta[]> {
		const activeIds = this.activeSessionIds();
		return (await this.catalogSessions()).map((item) => ({ ...item, active: activeIds.has(item.sessionId) }));
	}

	private async catalogSessions(cwd?: string): Promise<SessionMeta[]> {
		await this.archives();
		await this.getSessionCatalog().refresh();
		const items: SessionMeta[] = [];
		let cursor: string | undefined;
		let revision: string | undefined;
		do {
			const page = await this.getSessionCatalog().query({ cwd, limit: 100, cursor });
			if (!page.complete || page.errors || (revision && page.revision !== revision))
				throw new Error("Session catalog snapshot is incomplete or changed");
			revision = page.revision;
			items.push(...page.sessions);
			cursor = page.nextCursor;
		} while (cursor);
		return items;
	}

	private activeSessionIds(): Set<string> {
		return new Set(this.registry.list().map((e) => e.session.sessionId));
	}

	/**
	 * 兼容旧宿主的订阅投影入口；新频道上报包含未读数的 reportEntries。
	 * 只存 topic 名（不存消息内容）；空集表示没有可展示的订阅。
	 */
	reportChannelSubscriptions(sessionId: string, topics: ReadonlySet<string>): void {
		this.channelSubs.report(sessionId, topics);
	}

	/** 单会话订阅快照（renderer 一次性查询 / reload 恢复用）：带 (generation, revision) 供 renderer 判新旧 */
	getChannelDirectory(query: ChannelDirectoryQuery = {}): Promise<ChannelDirectoryPage> {
		return this.getChannelDatabase().directory(query);
	}

	getChannelHistory(request: ChannelHistoryRequest): Promise<ChannelHistoryPage> {
		return this.getChannelDatabase().history(request);
	}

	async confirmChannelPost(request: ChannelHumanPostLookup): Promise<ChannelHumanPostConfirmation> {
		this.assertRunning();
		COLLABORATION_CHANNELS.confirmChannelPost.validate(request);
		return this.getChannelDatabase().lookupHumanPost(request);
	}

	async postChannelMessage(request: ChannelHumanPostRequest): Promise<ChannelHumanPostOutcome> {
		this.assertRunning();
		COLLABORATION_CHANNELS.postChannelMessage.validate(request);
		// Capture identity before the worker lookup, without preventing replay if the directory is gone.
		let initial: ReturnType<typeof statSync> | undefined;
		let initialError: unknown;
		try {
			initial = statSync(request.projectRoot);
		} catch (error) {
			initialError = error;
		}
		const database = this.getChannelDatabase();
		const prior = await database.lookupHumanPost(request);
		if (prior.message) return { ...prior, message: prior.message };
		try {
			this.assertRunning();
			if (
				initialError &&
				!(
					initialError instanceof Error &&
					"code" in initialError &&
					["ENOENT", "ENOTDIR", "EACCES"].includes(String(initialError.code))
				)
			)
				throw initialError;
			if (initial && !initial.isDirectory())
				throw new ChannelPostRejectedError("not_directory", "Channel project path is not a directory");
			if (!readChannelWatchEnabled(getAgentDir()))
				throw new ChannelPostRejectedError("watch_disabled", "Channel watch is disabled");
			const checkDirectory = async () => {
				try {
					const path = await validateProjectDirectory(request.projectRoot);
					return { path, info: await stat(path) };
				} catch (error) {
					if (
						error instanceof Error &&
						"code" in error &&
						["ENOENT", "ENOTDIR", "EACCES"].includes(String(error.code))
					)
						throw new ChannelPostRejectedError(
							"directory_unavailable",
							"Channel project directory unavailable",
						);
					throw error;
				}
			};
			const before = await checkDirectory();
			const cwd = before.path;
			if (
				cwd !== request.projectRoot ||
				!initial ||
				initial.dev !== before.info.dev ||
				initial.ino !== before.info.ino
			)
				throw new ChannelPostRejectedError("directory_changed", "Channel project directory changed");
			if (!(await this.projectLoader.ensureTrust(cwd)))
				throw new ChannelPostRejectedError("trust_required", "Channel project requires trust");
			this.assertRunning();
			const current = await checkDirectory();
			if (current.path !== cwd || current.info.dev !== initial.dev || current.info.ino !== initial.ino)
				throw new ChannelPostRejectedError("directory_changed", "Channel project directory changed");
			const trusted = await resolveProjectTrust({
				cwd,
				trustStore: this.trustStore,
				defaultProjectTrust: SettingsManager.create(cwd, getAgentDir(), {
					projectTrusted: false,
				}).getDefaultProjectTrust(),
			});
			this.assertRunning();
			if (!trusted || this.trustStore.get(cwd) === false)
				throw new ChannelPostRejectedError("trust_revoked", "Channel project trust was revoked");
			if (!readChannelWatchEnabled(getAgentDir()))
				throw new ChannelPostRejectedError("watch_disabled", "Channel watch is disabled");
			return await database.postHuman(request);
		} catch (error) {
			if (!(error instanceof ChannelPostRejectedError)) throw error;
			const { databaseId, projectRoot, topic, requestId } = request;
			return { databaseId, projectRoot, topic, requestId, rejected: true, reason: error.code };
		}
	}

	async getChannelSubscriptions(sessionId: string): Promise<ChannelSubscriptionsSnapshot> {
		const entry = this.registry.get(sessionId);
		const before = this.channelSubs.snapshot(sessionId);
		if (!entry) return before;
		if (!readChannelWatchEnabled(getAgentDir())) {
			this.channelSubs.reportEntries(sessionId, []);
			return this.channelSubs.snapshot(sessionId);
		}
		if (entry.readOnly) return before;
		const bound = this.channelRoots.get(entry.modeRef);
		let root: string;
		try {
			root = await resolveChannelProject(entry.cwd, bound);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT" || isGitUnavailableError(error)) return before;
			throw error;
		}
		if (bound && root !== bound) throw new Error("Channel project root changed");
		if (
			!(
				this.trustStore.get(root) ??
				(root === resolve(entry.cwd) && entry.session.settingsManager?.isProjectTrusted?.())
			)
		)
			return before;
		let entries: Awaited<ReturnType<ChannelService["snapshot"]>>;
		try {
			entries = await (await this.channelService(entry.cwd, root, true)).snapshot(sessionId);
		} catch (error) {
			if (!(error instanceof Error) || error.message !== "Session is fenced") throw error;
			entries = [];
		}
		if (!readChannelWatchEnabled(getAgentDir())) {
			if (this.registry.get(sessionId) === entry) this.channelSubs.reportEntries(sessionId, []);
			return this.channelSubs.snapshot(sessionId);
		}
		const after = this.channelSubs.snapshot(sessionId);
		if (
			this.registry.get(sessionId) === entry &&
			before.generation === after.generation &&
			before.revision === after.revision
		)
			this.channelSubs.reportEntries(sessionId, entries);
		return this.channelSubs.snapshot(sessionId);
	}

	/**
	 * 订阅快照变化事件（spec D1）：载荷是完整快照。renderer 先建立订阅再取快照，两条路径互相乱序时
	 * 用 (generation, revision) 判新旧（见 `stores/channel-subscriptions.ts`）。
	 */
	onChannelSubscriptionsChanged(handler: (snapshot: ChannelSubscriptionsSnapshot) => void): () => void {
		return this.channelSubs.subscribe(handler);
	}

	/**
	 * 频道订阅不再阻止自动卸载，保留兼容查询并始终返回空集。
	 */
	getChannelSubscriptionSessionIds(): string[] {
		return [];
	}

	/**
	 * 关会话（默认**用户主动关**）：agent 还在跑（含等审批）时拒绝——run 中途把后端会话 dispose 会直接掐断本轮，
	 * 内存策略（自动卸载）靠这道兵底兼固（策略层已保护，这里是最后一道门）。
	 * 自动卸载走同一个方法（renderer 侧 `unloadSession`，intent="gc"）；频道订阅不阻止卸载。
	 */
	async closeSession(sessionId: string, intent: SessionCloseIntent = "user"): Promise<{ closed: boolean }> {
		const entry = this.registry.get(sessionId);
		if (entry && this.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		// 没有该会话 = 它本来就没在跑（幂等成功）：调用方该照常清掉自己的会话条目
		if (!entry) return { closed: true };
		const sourceFile = entry.session.sessionManager.getSessionFile();
		if (sourceFile && this.archiveService?.peek(sessionId, sourceFile)?.blocked) return { closed: false };
		if (sourceFile && this.fileOperations.has(sourceFile) && !this.sessionDisposals.has(entry))
			return { closed: false };
		if (entry.readOnly) {
			await this.disposeSession(entry);
			return { closed: true };
		}
		if (intent === "gc" && entry.session.pendingMessageCount > 0) {
			return { closed: false };
		}
		if (entry.session.isStreaming || this.hasActiveWork(entry)) {
			// 等审批也在此列（实测 isStreaming 两态都为 true）：用户切走/自动卸载都不能把这一轮掐掉
			log.warn("closeSession ignored: streaming", sessionId);
			return { closed: false };
		}
		if (intent === "gc") {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) return { closed: false };
			try {
				await this.disposeSession(entry);
			} finally {
				lease.release();
			}
		} else {
			await this.disposeSession(entry);
		}
		return { closed: true };
	}

	/** Registered-session-only auxiliary groups; conflict cleanup must not touch holder ids. */
	private beforeSessionShutdown(entry: RegisteredSession, strict = false): void {
		this.goals.get(entry.modeRef)?.pause("restart");
		this.subagentGroups.get(entry.modeRef)?.dispose();
		this.mcpOwners.get(entry.modeRef)?.close();
		this.sourceSnapshots.release(this.sourceOwner(entry));
		if (!entry.readOnly) this.media.closeOwner(entry.session.sessionId, entry.modeRef);
		const failures: unknown[] = [];
		try {
			this.channelWatchCleanups.get(entry.modeRef)?.();
		} catch (error) {
			failures.push(error);
		} finally {
			if (!strict || failures.length === 0) this.channelWatchCleanups.delete(entry.modeRef);
		}
		if (failures.length) throw failures[0];
	}

	private afterSessionDispose(entry: RegisteredSession): void {
		if (!entry.readOnly || !this.runningSubagents.has(entry.session.sessionId))
			this.liveTranscripts.delete(entry.session.sessionId);
		const id = entry.session.sessionId;
		const failures: unknown[] = [];
		try {
			if (!entry.readOnly) this.channelSubs.dispose(id);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.streamGuard.cleanup(id);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.eventRates.delete(id);
		} catch (error) {
			failures.push(error);
		}
		if (failures.length) throw failures[0];
	}

	/** Archive keeps ownership after failure; the service retries the same entry. */
	private async disposeSessionStrict(entry: RegisteredSession): Promise<void> {
		this.archiveFrozen.add(entry);
		const pending = this.sessionDisposals.get(entry);
		if (pending) await pending;
		if (this.registry.get(entry.session.sessionId) !== entry)
			throw new Error("Archive session owner changed");
		const disposal = (async () => {
			this.beforeSessionShutdown(entry, true);
			if (!this.archiveShutdown.has(entry)) {
				const errors: ExtensionError[] = [];
				if (!(entry.session instanceof ReadOnlySessionView)) this.shutdownErrors.set(entry.session, errors);
				try {
					await emitSessionShutdown(entry.session);
				} finally {
					if (!(entry.session instanceof ReadOnlySessionView)) this.shutdownErrors.delete(entry.session);
				}
				if (errors.length) throw new Error(`session_shutdown failed: ${errors[0]?.error}`);
				this.archiveShutdown.add(entry);
			}
			if (!this.archiveSdkDisposed.has(entry)) {
				entry.session.dispose();
				this.archiveSdkDisposed.add(entry);
			}
			this.historyGate.cancel(entry.session.sessionId, this.historyToken(entry.modeRef));
			this.afterSessionDispose(entry);
			if (!entry.readOnly) await this.traces.stop(entry.session.sessionId, entry.session);
			this.registry.deleteStrict(entry.session.sessionId);
			this.notifyLanGoalUnloaded(entry, false);
		})();
		this.sessionDisposals.set(entry, disposal);
		try {
			await disposal;
		} finally {
			this.sessionDisposals.delete(entry);
		}
	}

	/** 真正的处置：dispose + registry/全局键控子系统清理（closeSession 与 deleteSession 共用） */
	private disposeSession(entry: RegisteredSession): Promise<void> {
		const pending = this.sessionDisposals.get(entry);
		if (pending) return pending;
		// Publish the identity-keyed Promise before running cleanup, including reentrant callers.
		const disposal = Promise.resolve().then(() => this.disposeRegisteredSession(entry));
		this.sessionDisposals.set(entry, disposal);
		void disposal.catch(() => {
			if (this.sessionDisposals.get(entry) === disposal) this.sessionDisposals.delete(entry);
		});
		return disposal;
	}

	private async disposeRegisteredSession(entry: RegisteredSession): Promise<void> {
		const sessionId = entry.session.sessionId;
		if (this.registry.get(sessionId) !== entry) return;
		const failures: unknown[] = [];
		try {
			this.beforeSessionShutdown(entry);
		} catch (error) {
			failures.push(error);
		}
		// 先把 session_shutdown 送给扩展，再 dispose（详见 emitSessionShutdown 注释）：
		// SDK 的 dispose() 不发这个事件，而官方 mcp 扩展只在它里面关 MCP stdio 子进程 ——
		// 顺序反了就漏子进程，也会让扩展拿到的 ctx 已失效。
		// 派发失败只记日志、不阻断处置（否则下面的 registry/gate/traces 清理全会漏掉）。
		await emitSessionShutdown(entry.session).catch((error: unknown) => {
			if (this.stopping) failures.push(error);
			log.warn("session_shutdown 派发失败，继续处置会话", {
				sessionId,
				error: error instanceof Error ? error.message : String(error),
			});
		});
		// Synchronous quit may have disposed this entry (or a new incarnation now owns the id).
		if (this.registry.get(sessionId) !== entry) {
			if (failures.length) throw failures[0];
			return;
		}
		try {
			entry.session.dispose();
		} catch (error) {
			failures.push(error);
		}
		// Normal close keeps history cancellation after SDK dispose and before entry release.
		try {
			this.historyGate.cancel(sessionId, this.historyToken(entry.modeRef));
		} catch (error) {
			failures.push(error);
		}
		// entry 级清理：unsubscribe + gate/dialogs dispose（pending 对话框按 sessionClosed 结算，
		// 广播 resolved 让 renderer 撤卡；扩展 Promise 落取消值）
		try {
			this.registry.delete(sessionId);
			this.notifyLanGoalUnloaded(entry, true);
		} catch (error) {
			failures.push(error);
		}
		try {
			this.afterSessionDispose(entry);
		} catch (error) {
			failures.push(error);
		}
		try {
			if (!entry.readOnly) await this.traces.stop(sessionId, entry.session);
		} catch (error) {
			failures.push(error);
		}
		if (failures.length) throw failures[0];
		log.info("session closed", sessionId);
	}

	/** 删除历史会话（pi 无删除 API，会话即磁盘 jsonl，直接删文件） */
	async deleteSession(sessionId: string, sessionFile?: string): Promise<void> {
		const cleanup = this.registry.get(sessionId);
		// Capture a concurrent close's result before its failed promise is evicted from the owner cache.
		const closing = cleanup && this.sessionDisposals.get(cleanup);
		if (closing) await closing;
		if (cleanup && this.archiveFrozen.has(cleanup)) {
			const source = cleanup.session.sessionManager.getSessionFile();
			if (!source) throw new Error("Archive cleanup is pending");
			await (await this.archives()).retryCleanup(sessionId, source);
		}
		let file = sessionFile
			? (this.options.localSessionPaths?.resolveFile(sessionFile, true) ?? sessionFile)
			: this.registry.get(sessionId)?.session.sessionFile;
		if (!file) {
			const catalog = this.getSessionCatalog();
			await this.archives();
			await catalog.refresh();
			const [verified] = await catalog.verify([{ sessionId }]);
			if (!verified?.meta?.sessionFile || (verified.status !== "present" && verified.status !== "archived"))
				throw new Error("Session identity is unavailable");
			file = verified.meta.sessionFile;
		}
		const archiveState = await (await this.archives()).state(sessionId, file);
		if (archiveState.phase === "prepared" || archiveState.cleanupPending)
			throw new Error("Archive operation is unresolved");
		if (this.deletingSessions.has(sessionId)) throw new Error("Session deletion is in progress");
		this.deletingSessions.add(sessionId);
		try {
			const removedFile = await this.fileOperations.run(file ? [file] : [], "delete", () =>
				this.deleteSessionUnlocked(
					sessionId,
					file,
					cleanup && !this.archiveFrozen.has(cleanup) ? cleanup : undefined,
					archiveState.operationId,
				),
			);
			// Archive records acquire their own file lease; never re-enter it while holding delete's lease.
			await (await this.archives()).removeRecord(sessionId, removedFile);
			await this.schedules?.engine
				.pauseForSession(sessionId, scheduleIssue("missing"))
				.catch((error) => log.warn("Deleted chat schedule update failed", error));
			this.channelWake.clear(sessionId);
			this.wakePauses.delete(sessionId);
			await this.sessionCatalog
				?.remove(removedFile)
				.catch((error) => log.warn("catalog deletion update failed", error));
		} finally {
			this.deletingSessions.delete(sessionId);
		}
	}
	private async deleteSessionUnlocked(
		sessionId: string,
		sessionFile?: string,
		expectedEntry?: RegisteredSession,
		archiveOperationId?: string,
	): Promise<string> {
		const requested = sessionFile ?? this.registry.get(sessionId)?.session.sessionFile;
		let controlledSource: string | undefined;
		for (const [id, handle] of this.runningSubagents) {
			const file = handle.getSource?.()?.sessionFile;
			if (id !== sessionId && (!requested || !file || resolve(file) !== resolve(requested))) continue;
			if (id !== sessionId || (requested && file && resolve(requested) !== resolve(file)))
				throw new Error("Session owner does not match the running source");
			controlledSource = file ?? requested;
			if (!handle.completion)
				throw new Error("Cannot safely delete a running subagent without completion tracking");
			await handle.abort();
			await handle.completion;
			const current = this.runningSubagents.get(id);
			if (current && current !== handle) throw new Error("Session runner changed during deletion");
		}
		const currentEntry = this.registry.get(sessionId);
		if (expectedEntry && currentEntry && currentEntry !== expectedEntry)
			throw new Error("Session owner changed");
		const entry = currentEntry ?? expectedEntry;
		if (entry) await this.subagentGroups.get(entry.modeRef)?.stopAll();
		if (entry && this.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		const disposal = entry && this.sessionDisposals.get(entry);
		if (disposal) await disposal;
		const replacement = this.registry.get(sessionId);
		if (entry && replacement && replacement !== entry) throw new Error("Session owner changed");
		const loadedFile = entry?.session.sessionManager.getSessionFile();
		if (
			loadedFile &&
			sessionFile &&
			this.fileOperations.key(loadedFile) !== this.fileOperations.key(sessionFile)
		)
			throw new Error("Session identity mismatch");
		if (loadedFile && existsSync(loadedFile) && (await readSessionHeaderId(loadedFile)) !== sessionId)
			throw new Error("Session file identity changed");
		if (entry && !entry.readOnly && loadedFile) {
			if (existsSync(loadedFile) && (await readSessionHeaderId(loadedFile)) !== sessionId)
				throw new Error("Session file identity changed");
			const catalog = this.getSessionCatalog();
			// Bulk deletion already established a complete, frozen project scope.
			if (!this.projectDeletion?.isDeleting(entry.cwd)) await catalog.refresh();
			const [verified] = await catalog.verify([{ sessionId }]);
			if (
				!verified ||
				(verified.status !== "missing" &&
					!(
						["present", "archived"].includes(verified.status) &&
						verified.meta?.sessionFile &&
						this.fileOperations.key(verified.meta.sessionFile) === this.fileOperations.key(loadedFile)
					))
			)
				throw new Error("Session identity unavailable or ambiguous");
		}
		const childFile =
			controlledSource ?? (sessionFile && isSubagentSessionPath(sessionFile) ? sessionFile : undefined);
		if (!entry && childFile) {
			if (
				(!existsSync(childFile) && !controlledSource) ||
				(existsSync(childFile) && (await readSessionHeaderId(childFile)) !== sessionId)
			)
				throw new Error("Session owner does not match the source header");
			sessionFile = childFile;
		}
		if (!entry && !childFile) {
			await this.archives();
			const catalog = this.getSessionCatalog();
			let [checked] = await catalog.verify([{ sessionId, sessionFile }]);
			if (checked?.status === "unknown") {
				await catalog.refresh();
				[checked] = await catalog.verify([{ sessionId, sessionFile }]);
			}
			if (!checked || !["present", "archived", "missing"].includes(checked.status))
				throw new Error("Session identity unavailable or ambiguous");
			if (checked.meta?.sessionFile) {
				if (
					checked.meta.sessionId !== sessionId ||
					(sessionFile &&
						this.fileOperations.key(sessionFile) !== this.fileOperations.key(checked.meta.sessionFile))
				)
					throw new Error("Session source changed; confirm again");
				sessionFile = checked.meta.sessionFile;
			} else if (checked.status !== "missing" || !sessionFile)
				throw new Error("Session identity unavailable or ambiguous");
		}
		const requestedFile = sessionFile ?? loadedFile;
		const file = requestedFile
			? (this.options.localSessionPaths?.resolveFile(requestedFile, true) ?? requestedFile)
			: undefined;
		if (!file) throw new Error(`Session file not found: ${sessionId}`);
		const existing = await this.getChannelHost().find(sessionId, file);
		if (existsSync(file) && (await readSessionHeaderId(file)) !== sessionId)
			throw new Error("Session file identity changed");
		const channelService =
			existing?.service ?? (await this.channelServiceForFile(file, entry?.cwd, sessionId));
		const operationId = existing?.fence.kind === "delete" ? existing.fence.opId : randomUUID();
		const fingerprint = async () => {
			try {
				const before = await stat(file);
				const id = await readSessionHeaderId(file);
				const after = await stat(file);
				if (
					id !== sessionId ||
					before.dev !== after.dev ||
					before.ino !== after.ino ||
					before.ctimeMs !== after.ctimeMs ||
					before.mtimeMs !== after.mtimeMs
				)
					throw new Error("Session file identity changed");
				return {
					dev: after.dev,
					ino: after.ino,
					ctimeMs: after.ctimeMs,
					mtimeMs: after.mtimeMs,
					id,
					archiveOperationId: archiveOperationId ?? null,
				};
			} catch (error) {
				if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
				throw error;
			}
		};
		const currentFingerprint = await fingerprint();
		const host = this.getChannelHost();
		if (existing?.fence.kind === "delete") {
			const original = await host.deleteFingerprint(channelService.projectRoot, operationId);
			if (
				currentFingerprint &&
				(existing.fence.state !== "delete" ||
					!original ||
					JSON.stringify(original) !== JSON.stringify(currentFingerprint))
			)
				throw new Error("Session file identity changed; confirm a new deletion");
		} else {
			await host.recordDeleteFingerprint(channelService.projectRoot, operationId, currentFingerprint);
		}
		await channelService.prepareMaintenance(sessionId, operationId, "delete", file);
		// 显式删除是用户的明确意图（既有行为：即便正跑着也删），**绕开 closeSession 的 isStreaming 拒绝**，
		// 否则会变成「拒绝 dispose 但磁盘文件照删」的跛脚状态（阶段 0 实测确认这条路径不先 abort）
		if (entry) await this.disposeSession(entry);
		if (!file) throw new Error(`Session file not found: ${sessionId}`);
		// 文件可能还不存在：0 消息会话（首条 prompt 没过 preflight）只有**计划路径**，SDK 要等
		// 追加第一条 entry 才落盘。这类会话在左栏有行（目录也记着它，见 renderer stores/projects.ts
		// 的写穿），删掉它应当照常成功——幂等：本来就没有文件 = 已经是「不存在」状态。
		const finalFingerprint = await fingerprint();
		if (
			finalFingerprint &&
			(!currentFingerprint || JSON.stringify(finalFingerprint) !== JSON.stringify(currentFingerprint))
		)
			throw new Error("Session file identity changed; delete can be retried");
		// Delete authorization is durable and the source is verified; fail before unlink if controls cannot be cleared.
		await this.sessionControls.remove(sessionId, file);
		const deletionFingerprint = await fingerprint();
		if (deletionFingerprint && JSON.stringify(deletionFingerprint) !== JSON.stringify(finalFingerprint))
			throw new Error("Session file identity changed; delete can be retried");
		await unlink(file).catch((error: NodeJS.ErrnoException) => {
			if (error.code !== "ENOENT") throw error;
		});
		if (existing?.fence.state !== "deleted") {
			const finished = await this.deletionCleanup.finish(
				channelService,
				sessionId,
				file,
				operationId,
				existing?.fence.state === "deleted-traces-pending",
			);
			if (!finished) throw new Error("Session source changed during deletion cleanup");
		}
		log.info("session deleted", sessionId);
		return file;
	}

	async prompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		document?: ComposerDocument,
		audio?: import("@percho/shared").AudioInput[],
	): Promise<void> {
		if (document?.audio !== undefined) throw Error("Cannot submit stored audio references");
		if (!audio?.length) {
			await this.dispatchPrompt(sessionId, text, images, document);
			return;
		}
		const entry = this.requireWritable(sessionId);
		const native = composerInputBridge(entry.session.resourceLoader)?.audio;
		if (!native || isComposerCommand(text)) throw Error("audio_unsupported");
		const doc = { ...(document ?? composerDocumentFromText(text)), audio: await native.stage(audio) };
		try {
			if (this.requireWritable(sessionId) !== entry) throw Error("Session changed");
			const disposition = await this.dispatchPrompt(sessionId, text, images, doc);
			if (disposition === "handled") native.take(doc);
		} catch (error) {
			native.take(doc);
			throw error;
		}
	}

	submitLanPrompt(sessionId: string, text: string, assertAllowed: () => void): Promise<LanPromptDisposition> {
		return this.dispatchPrompt(sessionId, text, undefined, undefined, { check: assertAllowed });
	}

	private async assertLanProjectTrust(cwd: string): Promise<void> {
		const decision = this.trustStore.get(cwd);
		if (
			decision === false ||
			(decision !== true &&
				this.options.projectTrust !== false &&
				!(await resolveProjectTrust({
					cwd,
					trustStore: this.trustStore,
					defaultProjectTrust: SettingsManager.create(cwd, getAgentDir(), {
						projectTrusted: false,
					}).getDefaultProjectTrust(),
				})))
		)
			throw new LanWriteDenied(403, "project trust required");
	}

	async firstLanPrompt(
		options: CreateSessionOptions,
		text: string,
		allocated: string | undefined,
		record: (id: string) => void,
		checkTarget: () => Promise<void>,
		assertAllowed: () => void,
		seed: (id: string) => Promise<void>,
	): Promise<{ sessionId: string; disposition: LanPromptDisposition }> {
		const cwd = await validateProjectDirectory(options.cwd);
		if (cwd !== options.cwd) throw new LanWriteDenied(403, "project directory changed");
		const dir = this.checkWakeDirectory(cwd);
		const check = () => {
			assertAllowed();
			this.checkWakeDirectory(cwd, dir);
			if (this.projectDeletion?.isDeleting(cwd)) throw new LanWriteDenied(404, "project not found");
			if (this.trustStore.get(cwd) === false) throw new LanWriteDenied(403, "project trust required");
		};
		const verify = async () => {
			await this.assertLanProjectTrust(cwd);
			await checkTarget();
			check();
		};
		await verify();
		const sessionId =
			allocated ??
			(await this.trackCreation(() => this.createSessionOnce(options, undefined, { verify, check, record })))
				.sessionId;
		const entry = this.requireWritable(sessionId);
		if (entry.cwd !== cwd) throw new LanWriteDenied(409, "project directory changed");
		const file = entry.session.sessionFile;
		if (file) await (await this.archives()).assertOpen(file, sessionId);
		await seed(sessionId);
		const disposition = await this.dispatchPrompt(sessionId, text, undefined, undefined, { check, verify });
		return { sessionId, disposition };
	}

	/** Background history continuation binds admission to the same catalog record and physical directory. */
	async resumeLanPrompt(
		meta: SessionMeta,
		text: string,
		assertAllowed: () => void,
		seed: (id: string) => Promise<void>,
	): Promise<LanPromptDisposition> {
		if (!meta.sessionFile || meta.readOnly || meta.archivedAt)
			throw new LanWriteDenied(404, "session not found");
		const cwd = await validateProjectDirectory(meta.cwd);
		if (cwd !== meta.cwd) throw new LanWriteDenied(403, "project directory changed");
		const dir = this.checkWakeDirectory(cwd);
		const file = this.options.localSessionPaths?.resolveFile(meta.sessionFile) ?? meta.sessionFile;
		const source = this.fileOperations.key(file);
		const initial = statSync(source, { bigint: true });
		const checkAdmission = () => {
			assertAllowed();
			this.checkWakeDirectory(cwd, dir);
			if (this.trustStore.get(cwd) === false) throw new LanWriteDenied(403, "project trust required");
			if (this.fileOperations.key(file) !== source) throw new LanWriteDenied(409, "session source changed");
			const current = statSync(source, { bigint: true });
			if (!current.isFile() || current.dev !== initial.dev || current.ino !== initial.ino)
				throw new LanWriteDenied(409, "session source changed");
		};
		const confirmSource = async () => {
			const [verified] = await this.getSessionCatalog().verify([
				{ sessionId: meta.sessionId, sessionFile: file },
			]);
			if (verified?.status !== "present" || verified.meta?.cwd !== cwd || verified.meta.readOnly)
				throw new LanWriteDenied(404, "session not found");
			await (await this.archives()).assertOpen(file);
			await this.assertLanProjectTrust(cwd);
			checkAdmission();
		};
		await confirmSource();
		const opened = await this.openSession(file, true, dir, checkAdmission);
		if (opened.sessionId !== meta.sessionId) throw new LanWriteDenied(409, "session source changed");
		await seed(meta.sessionId);
		return this.dispatchPrompt(meta.sessionId, text, undefined, undefined, {
			check: checkAdmission,
			verify: confirmSource,
		});
	}

	private async dispatchPrompt(
		sessionId: string,
		text: string,
		images?: ImageInput[],
		document?: ComposerDocument,
		guard?: { check: () => void; verify?: () => Promise<void> },
	): Promise<LanPromptDisposition> {
		const entry = this.requireWritable(sessionId);
		this.options.localSessionPaths?.assertCwd(entry.cwd);
		if (this.options.validateWorkspace) {
			await validateProjectDirectory(entry.cwd);
			if (document)
				for (const part of parseComposerDocument(document).parts)
					if (part.type === "file") await validateProjectReference(part.path, entry.cwd);
			if (this.requireWritable(sessionId) !== entry)
				throw new Error("Session changed while validating the project");
		}
		log.info("prompt", sessionId, { text: text.slice(0, 120), images: images?.length ?? 0 });
		// session.prompt() 非流式路径会 await 整个 run（直到 agent_settled）；渲染端只需要
		// “已受理/已入队”回执——用 preflightResult 提前返回，否则 IPC 挂一整轮，渲染端
		// sending 状态被占住，运行中的 followUp 排队发送被防重发守卫静默拦截。
		// preflight 前抛错（无模型/无 key/compaction 中）照常 reject 传给渲染端；
		// ack 之后 run 期错误不再回传（走事件流呈现），then 的 reject 在已 resolve 后为 no-op。
		// 1.0.4 契约：disposition ∈ "handled" | "queued" | "started"，三者都是「已受理」→ 全部 resolve；
		// **被拒时 SDK 不再回调**（0.84.3 的 preflightResult(false) 已删），真实错误只经下面的 reject 回传。
		const loader = entry.session.resourceLoader;
		const checkSkill = this.projectLoader.sessionSkills(loader)?.invocationGuard(text, document);
		checkSkill?.();
		const checkAdmission = () => {
			checkSkill?.();
			guard?.check();
			if (this.requireWritable(sessionId) !== entry) throw new Error("Session changed before sending");
			if (guard && this.trustStore.get(entry.cwd) === false)
				throw new LanWriteDenied(403, "project trust required");
		};
		const dispatch = async (acceptedText = text) => {
			if (guard?.verify) await guard.verify();
			checkAdmission();
			return new Promise<LanPromptDisposition>((resolve, reject) => {
				let accepted = false;
				entry.session
					.prompt(acceptedText, {
						source: document ? "rpc" : undefined,
						expandPromptTemplates: document ? false : undefined,
						// 运行中发送走 followUp 排队（agent 完成后自动投递；steer 打断暂不支持）
						// SDK 要求 streaming 时必传 streamingBehavior，否则抛错
						streamingBehavior: "followUp",
						assertHostAdmission: guard || checkSkill ? checkAdmission : undefined,
						images: images?.map((image) => ({
							type: "image" as const,
							data: image.data,
							mimeType: image.mimeType,
						})),
						preflightResult: (disposition) => {
							switch (disposition) {
								case "handled": // 命令完成，不是恢复自动协作的新任务
									accepted = true;
									resolve(disposition);
									break;
								case "queued": // steer/followUp 已入队
								case "started": // 正常开跑
									bridge?.audio?.admitPrompt(disposition, !guard);
									accepted = true;
									void this.resumeAutomaticDelivery(entry).then(() => resolve(disposition), reject);
							}
						},
					})
					.then(
						() => {
							if (!accepted) {
								if (guard) reject(new LanWriteDenied(409, "prompt not admitted"));
								else resolve("handled");
							}
						},
						(err) => {
							if (!accepted) reject(err);
						},
					);
			});
		};
		const bridge = entry.session.resourceLoader && composerInputBridge(entry.session.resourceLoader);
		if (document && !bridge) throw new Error("Composer input adapter unavailable");
		return bridge ? bridge.accept(entry.session.resourceLoader, document, dispatch) : dispatch();
	}

	/** SDK 补丁公开入口：目标核验/同步占位/持久化排除失败响应均由会话层完成。 */
	async retryLastFailedTurn(sessionId: string, ref: { timestamp: number; entryId: string }): Promise<void> {
		const entry = this.requireWritable(sessionId);
		this.options.localSessionPaths?.assertCwd(entry.cwd);
		if (this.options.validateWorkspace) {
			await validateProjectDirectory(entry.cwd);
			if (this.requireWritable(sessionId) !== entry)
				throw new Error("Session changed while validating the project");
		}
		log.info("retry failed turn", sessionId, ref);
		// 与 prompt 一样只等待受理；不把一整轮执行挂在 IPC 上，也不吞掉 preflight 拒绝。
		await new Promise<void>((resolve, reject) => {
			let accepted = false;
			entry.session
				.retryLastFailedTurn(ref, {
					preflightResult: () => {
						let live = this.liveTranscripts.get(sessionId);
						if (!live) {
							live = new LiveTranscript();
							this.liveTranscripts.set(sessionId, live);
						}
						live.startManualRecovery();
						accepted = true;
						void this.resumeAutomaticDelivery(entry).then(resolve, reject);
					},
				})
				.then(
					() => {
						if (!accepted) resolve();
					},
					(error) => {
						if (!accepted) reject(error);
					},
				);
		});
	}

	onLanGoalSourceChanged(handler: (change: LanGoalSourceChange) => void): () => void {
		return this.lanGoalSourceChanged.subscribe(handler);
	}

	private notifyLanGoalUnloaded(entry: RegisteredSession, keepGoal: boolean): void {
		const { sessionId, sessionFile } = entry.session;
		const goals = this.goals.get(entry.modeRef);
		if (!goals?.current || this.schedules?.ownsSession(sessionId)) return;
		const goal = keepGoal && sessionFile && goals.writable ? goals.current : null;
		this.lanGoalSourceChanged.emit({ kind: "unloaded", sessionId, cwd: entry.cwd, sessionFile, goal });
	}

	private loadedLanGoal(meta: SessionMeta) {
		if (!isLocalNavigationSession(meta) || this.schedules?.ownsSession(meta.sessionId)) return;
		const entry = this.registry.get(meta.sessionId);
		if (!entry || entry.readOnly || entry.cwd !== meta.cwd || entry.session.sessionFile !== meta.sessionFile)
			return;
		const goals = this.goals.get(entry.modeRef);
		if (!goals) return;
		return { entry, goals };
	}

	readLanSessionGoal(meta: SessionMeta) {
		const target = this.loadedLanGoal(meta);
		if (!target) return;
		const { entry, goals } = target;
		const archive = meta.sessionFile
			? this.archiveService?.peek(meta.sessionId, meta.sessionFile)
			: undefined;
		if (this.archiveFrozen.has(entry) || archive?.archived) return;
		return {
			goal: goals.current,
			canControl:
				goals.writable &&
				!this.stopping &&
				!this.sessionDisposals.has(entry) &&
				!this.projectDeletion?.isDeleting(entry.cwd) &&
				!archive?.blocked &&
				this.trustStore.get(entry.cwd) !== false,
		};
	}

	async setLanSessionGoal(meta: SessionMeta, body: LanGoalBody, assertAdmission: () => void): Promise<void> {
		assertAdmission();
		const target = this.loadedLanGoal(meta);
		if (!target) throw new LanWriteDenied(404, "session not found");
		const file = meta.sessionFile;
		const identity = () => (file ? statSync(file, { bigint: true, throwIfNoEntry: false }) : undefined);
		const initial = identity();
		const check = () => {
			assertAdmission();
			if (this.loadedLanGoal(meta)?.entry !== target.entry) throw new LanWriteDenied(409, "session changed");
			if (file && this.fileOperations.has(file)) throw new LanWriteDenied(409, "session busy");
			const current = identity();
			if (initial && (!current?.isFile() || current.dev !== initial.dev || current.ino !== initial.ino))
				throw new LanWriteDenied(409, "session source changed");
		};
		if (file && (!initial?.isFile() || (await readSessionHeaderId(file)) !== meta.sessionId))
			throw new LanWriteDenied(409, "session source changed");
		check();
		try {
			await this.applySessionGoal({ sessionId: meta.sessionId, ...body }, check);
		} catch (error) {
			if (error instanceof LanWriteDenied) throw error;
			// A persisted pause or resume can precede a failure while settling SDK work.
			throw new LanWriteDenied(503, "goal state could not be confirmed");
		}
		if (!target.goals.writable) throw new LanWriteDenied(503, "goal state could not be confirmed");
	}

	setSessionGoal(input: SessionGoalInput): Promise<void> {
		return this.applySessionGoal(input);
	}

	private async applySessionGoal(input: SessionGoalInput, assertAdmission?: () => void): Promise<void> {
		const { sessionId, action } = input;
		const entry = this.requireWritable(sessionId);
		const goals = this.goals.get(entry.modeRef);
		if (!goals || this.schedules?.ownsSession(sessionId))
			throw new Error("Goals require a regular main session");
		const starting = action !== "pause" && action !== "clear";
		if (starting) {
			this.options.localSessionPaths?.assertCwd(entry.cwd);
			if (this.options.validateWorkspace) await validateProjectDirectory(entry.cwd);
		}
		const check = () => {
			assertAdmission?.();
			if (this.requireWritable(sessionId) !== entry || this.sessionDisposals.has(entry))
				throw new Error("Session changed before goal submission");
		};
		check();
		await goals.apply(input, check, () => this.abort(sessionId));
		if (input.action === "start") {
			try {
				nameSessionFromText(entry.session, input.text);
			} catch (error) {
				log.warn("Could not name goal session", sessionId, error);
			}
		}
		if (starting) await this.resumeAutomaticDelivery(entry);
	}

	async abort(sessionId: string): Promise<void> {
		const child = this.runningSubagents.get(sessionId);
		if (child) {
			await child.abort("user");
			return;
		}
		const entry = this.registry.get(sessionId);
		if (!entry) return;
		log.info("abort", sessionId);
		this.goals.get(entry.modeRef)?.pause("user");
		const saved = this.saveAutomaticPause(sessionId, entry.session.sessionFile, {
			reason: "stopped",
			timestamp: Date.now(),
		});
		entry.gate.cancelPending();
		entry.dialogs.cancelPending();
		const stopped = await Promise.allSettled([
			entry.session.abort(),
			this.subagentGroups.get(entry.modeRef)?.stopAll(),
			saved,
		]);
		const failures = stopped.flatMap((result) => (result.status === "rejected" ? [result.reason] : []));
		if (failures.length) throw new AggregateError(failures, "Session stop did not complete cleanly");
	}

	/** LAN 远程写端点前置检查（registry 直查，无磁盘 IO）。 */
	checkSessionWritable(sessionId: string): "ok" | "not_found" | "read_only" {
		const entry = this.registry.get(sessionId);
		if (!entry) return "not_found";
		if (entry.readOnly) return "read_only";
		return "ok";
	}

	/** 给 SDK 队列里的原始消息分配进程内身份（同一个消息对象恒等）。 */
	private pendingId(raw: object): string {
		let id = this.pendingIds.get(raw);
		if (!id) {
			id = `p${++this.pendingSeq}`;
			this.pendingIds.set(raw, id);
		}
		return id;
	}

	/** 把两条 SDK 队列投影成带身份与附件的待发送列表（引导在前、排队在后，各自保持入队顺序）。 */
	private projectPendingMessages(entry: RegisteredSession): PendingMessage[] {
		// 只读检视没有原始消息：只能按文本投影，也不提供逐条操作（身份仅用于渲染 key）。
		if (entry.readOnly)
			return entry.session.getFollowUpMessages().map((text, index) => ({
				id: `readonly:${index}`,
				kind: "queue",
				text,
				images: [],
			}));
		const agent = entry.session.agent;
		const project = (kind: PendingMessage["kind"], raws: readonly unknown[]): PendingMessage[] =>
			raws
				.filter((message): message is RawMessage => (message as RawMessage)?.role === "user")
				.map((raw) => {
					const id = this.pendingId(raw);
					const text = blockText(raw.content);
					if (scheduledRunId(raw)) return { id, kind, source: "scheduled", text, images: [] };
					return {
						id,
						kind,
						text: composerQueueText(text),
						document: composerQueueDocument(text),
						images: blockImages(raw.content),
					};
				});
		return [
			...project("steer", agent.getQueuedMessages("steer")),
			...project("queue", agent.getQueuedMessages("followUp")),
		];
	}

	/** 队列被逐条操作改动后主动广播：SDK 只在自己的入队/投递路径上发 queue_update。 */
	private publishQueueUpdate(sessionId: string, entry: RegisteredSession): void {
		this.publishEvent(sessionId, {
			type: "pending_messages",
			pendingMessages: this.projectPendingMessages(entry),
		} as SessionEvent);
	}

	/** 对一条待发送消息做动作：引导 / 撤回 / 取回 / 删除，返回最新列表与被取回的内容。 */
	async queueAction(input: {
		sessionId: string;
		itemId: string;
		action: PendingMessageAction;
	}): Promise<PendingMessageActionResult> {
		const entry = this.requireWritable(input.sessionId);
		if (entry.readOnly) throw new Error("Cannot change the queue of a read-only view");
		const agent = entry.session.agent;
		// 逐条操作必须是同步的一片：中间出现 await 就可能撞上边界投递，造成半投半排。
		const queued = [
			...agent.getQueuedMessages("steer").map((raw) => raw as RawMessage),
			...agent.getQueuedMessages("followUp").map((raw) => raw as RawMessage),
		].filter((raw) => raw.role === "user");
		const target = queued.find((raw) => this.pendingId(raw) === input.itemId);
		if (!target) throw new Error("Pending message not found");
		const scheduled = scheduledRunId(target);
		if (scheduled && input.action !== "delete") throw new Error(scheduleIssue("queueDeleteOnly"));
		let restored: QueuedInput | undefined;
		const adapter = composerInputBridge(entry.session.resourceLoader)?.audio;
		if (input.action === "delete") adapter?.take(composerQueueDocument(blockText(target.content)));
		if (input.action === "restore") {
			const text = blockText(target.content);
			const document = composerQueueDocument(text);
			restored = {
				document: document ?? composerDocumentFromText(text),
				images: blockImages(target.content),
				audio: adapter?.take(document),
			};
		}
		// SDK 队列里的对象本来就是 AgentMessage；RawMessage 只是更松的读写视图。
		const message = target as unknown as Parameters<typeof agent.steer>[0];
		if (scheduled) {
			if (!cancelScheduled(entry.session, scheduled)) throw new Error(scheduleIssue("alreadyStarted"));
		} else agent.commitPendingMessages([message]);
		// 引导 / 撤回要回到“入队时的相对顺序”：SDK 按数组顺序投递，
		// 而 followUp()/steer() 只会追加到队尾，所以按 orderPendingMessages 重排一次。
		if (input.action === "steer") this.requeueByPendingOrder(agent, "steer", message);
		else if (input.action === "unsteer") this.requeueByPendingOrder(agent, "followUp", message);
		this.publishQueueUpdate(input.sessionId, entry);
		log.info("queue action", input.sessionId, { action: input.action });
		return { pendingMessages: this.projectPendingMessages(entry), restored };
	}

	/** 按入队先后重排一条队列：先取出该队列全部消息，排序后重新入队（SDK 只按数组顺序投递）。 */
	private requeueByPendingOrder(
		agent: AgentSession["agent"],
		kind: "steer" | "followUp",
		added: Parameters<AgentSession["agent"]["steer"]>[0],
	): void {
		const queued = [...agent.getQueuedMessages(kind)] as Parameters<AgentSession["agent"]["steer"]>[0][];
		agent.commitPendingMessages(queued);
		const enqueue =
			kind === "steer" ? (m: typeof added) => agent.steer(m) : (m: typeof added) => agent.followUp(m);
		for (const message of agent.orderPendingMessages([...queued, added])) enqueue(message);
	}

	/** 待发送内容按“同一批一起投递”处理：不改用户设置文件，reload 后由调用点重新应用。 */
	private applyQueueModes(session: AgentSession): void {
		session.agent.steeringMode = "all";
		session.agent.followUpMode = "all";
	}

	/** 清空运行中排队消息（steer+followUp 都清），返回被清内容；无会话返回空 */
	async clearQueue(sessionId: string): Promise<QueuedMessages> {
		const entry = this.registry.get(sessionId);
		if (!entry) return { steering: [], followUp: [] };
		if (entry.readOnly) throw new Error("Cannot clear the queue of a read-only view");
		log.info("clearQueue", sessionId);
		// Public previews honor drain modes and prefer steering. During this synchronous clear-all,
		// preview all steering, clear that queue, then preview all follow-ups. No second queue is kept.
		const agent = entry.session.agent;
		const steeringMode = agent.steeringMode,
			followUpMode = agent.followUpMode;
		let steering: readonly unknown[] = [],
			followUp: readonly unknown[] = [];
		try {
			agent.steeringMode = "all";
			agent.followUpMode = "all";
			if (entry.session.getSteeringMessages().length) {
				steering = agent.peekQueuedMessages();
				agent.clearSteeringQueue();
			}
			followUp = agent.peekQueuedMessages();
		} finally {
			agent.steeringMode = steeringMode;
			agent.followUpMode = followUpMode;
		}
		const inputs = (messages: readonly unknown[]) =>
			messages
				.filter((m) => (m as RawMessage).role === "user" && !scheduledRunId(m))
				.map((m) => {
					const raw = m as RawMessage;
					const text = blockText(raw.content);
					const document = composerQueueDocument(text);
					return {
						document: document ?? composerDocumentFromText(text),
						audio: composerInputBridge(entry.session.resourceLoader)?.audio?.take(document),
						images: blockImages(raw.content),
					};
				});
		const cleared = entry.session.clearQueue();
		// 清空后主动广播：引导气泡与排队区都以这份列表为准（停止走这条路）
		this.publishPendingMessages(sessionId);
		return {
			steering: cleared.steering.map(composerQueueText),
			followUp: cleared.followUp.map(composerQueueText),
			steeringInputs: inputs(steering),
			followUpInputs: inputs(followUp),
		};
	}

	/** 当前排队的 followUp 消息文本；无会话返回空 */
	async getFollowUpMessages(sessionId: string): Promise<string[]> {
		const entry = this.registry.get(sessionId);
		if (!entry) return [];
		return entry.session.getFollowUpMessages().map(composerQueueText);
	}

	/** 鉴权可能异步等待，调档必须用先前模型切换完成后的能力。 */
	private async writeModelSetting(
		sessionId: string,
		apply: (entry: WritableRegisteredSession) => Promise<void>,
	): Promise<{ thinkingLevel: string }> {
		const entry = this.requireWritable(sessionId);
		const pending = this.modelSettingWrites.get(entry);
		const write = (pending ? pending.catch(() => {}) : Promise.resolve()).then(async () => {
			if (this.requireWritable(sessionId) !== entry) throw new Error("Session changed");
			await apply(entry);
			return { thinkingLevel: entry.session.thinkingLevel };
		});
		this.modelSettingWrites.set(entry, write);
		try {
			return await write;
		} finally {
			if (this.modelSettingWrites.get(entry) === write) this.modelSettingWrites.delete(entry);
		}
	}

	async setModel(
		sessionId: string,
		provider: string,
		modelId: string,
		confirmAudio = false,
	): Promise<{ thinkingLevel: string }> {
		return this.writeModelSetting(sessionId, async (entry) => {
			const runtime = await this.getModelRuntime();
			this.assertRunning();
			const model = runtime.getModel(provider, modelId);
			if (!model) throw new Error(`Model not found: ${provider}/${modelId}`);
			const audio = composerInputBridge(entry.session.resourceLoader)?.audio;
			if (audio?.hasAudio) {
				if (!supportsAudio(model)) throw Error("audio_unsupported");
				if (audio.requiresConsent(provider) && !confirmAudio) throw Error("audio_confirmation_required");
			}
			await entry.session.setModel(model, { preserveThinkingLevel: true });
			if (confirmAudio) audio?.approve(provider);
			entry.modelFallbackMessage = undefined;
			await this.schedules?.settingsChanged(entry, {
				provider,
				modelId,
				thinkingLevel: entry.session.thinkingLevel,
			});
		});
	}

	async setThinkingLevel(sessionId: string, level: string): Promise<{ thinkingLevel: string }> {
		return this.writeModelSetting(sessionId, async (entry) => {
			entry.session.setThinkingLevel(level as ThinkingLevel);
			await this.schedules?.settingsChanged(entry, { thinkingLevel: entry.session.thinkingLevel });
		});
	}

	async compact(sessionId: string, customInstructions?: string): Promise<void> {
		const entry = this.requireWritable(sessionId);
		log.info("compact", sessionId);
		await entry.session.compact(customInstructions);
	}

	async getStats(sessionId: string): Promise<SessionStats> {
		const entry = this.requireSession(sessionId);
		const stats = entry.session.getSessionStats();
		return {
			inputTokens: stats.tokens.input,
			outputTokens: stats.tokens.output,
			cacheReadTokens: stats.tokens.cacheRead,
			cacheWriteTokens: stats.tokens.cacheWrite,
			cost: stats.cost,
		};
	}

	/** 每会话事件速率快照（心跳/临终快照数据源）：最近 60s 每秒事件数 + 最近事件时刻。
	 * 顺带回收已结束会话（subagent 子会话不走 closeSession）的残留条目。 */
	getEventRates(): Map<string, { window60s: number[]; lastEventAt: number }> {
		this.eventRates.prune((id) => this.registry.has(id));
		return this.eventRates.snapshot();
	}

	/** 全部活跃会话的运行态快照（只读观察者用）。 */
	listActiveSessionRuntime(): { sessionId: string; streaming: boolean; compacting: boolean }[] {
		return this.registry.list().map(({ session }) => ({
			sessionId: session.sessionId,
			streaming: session.isStreaming,
			compacting: session.isCompacting,
		}));
	}

	private createPermissionGate(): PermissionGate {
		return new PermissionGate(
			(req) => this.publishInteraction(this.permissionEmitter, req),
			(result) => this.publishInteraction(this.permissionResolvedEmitter, result),
		);
	}
	private activePermissionGates(): PermissionGate[] {
		return [
			...this.registry.list().map((entry) => entry.gate),
			...Array.from(this.runningSubagents.values()).flatMap((run) => (run.gate ? [run.gate] : [])),
		];
	}

	/** 全部未决权限请求快照（含 requestId；LAN 观察/远程应答与桌面共用） */
	getPendingPermissionRequests(): PermissionRequest[] {
		return this.activePermissionGates().flatMap((gate) => gate.listPending());
	}

	/** 当前模型上下文使用情况；刚压缩后 tokens 未知（null），会话无模型时 percent 为 null */
	async getContextUsage(sessionId: string): Promise<ContextUsageInfo | null> {
		const entry = this.requireSession(sessionId);
		const usage = entry.session.getContextUsage();
		if (!usage) return null;
		return { tokens: usage.tokens, contextWindow: usage.contextWindow, percent: usage.percent };
	}

	/** opencode-go 套餐额度（实现在 settings/quota.ts：TTL 缓存 + 官方 API） */
	async getQuota(): Promise<QuotaInfo | null> {
		return this.quota.get();
	}

	/** 列出斜杠命令：内置（标记 supported）+ prompt 模板 + skill + 扩展命令 */
	async listSlashCommands(sessionId: string): Promise<SlashCommandInfo[]> {
		const entry = this.requireSession(sessionId);
		return entry.readOnly
			? []
			: slashCommandsForSession(
					entry.session,
					this.projectLoader.sessionSkills(entry.session.resourceLoader)?.availableSkills(),
				);
	}

	/**
	 * 无会话列出斜杠命令（draft 新会话的补全数据源）：三类命令都只依赖
	 * DefaultResourceLoader（扩展命令在加载期注册进 ext.commands），无需建会话。
	 * 信任未决的项目不弹窗、按不信任只加载用户级资源（弹窗已在选目录时前置）。
	 */
	async listSlashCommandsForCwd(cwd?: string): Promise<SlashCommandInfo[]> {
		const target = cwd || this.options.defaultCwd || process.cwd();
		const { resourceLoader } = await this.projectLoader.load(target, { askTrust: false });
		return slashCommandsForLoader(resourceLoader);
	}

	/** 项目信任前置决策（添加项目/切换 draft cwd 时由 renderer 调用） */
	async ensureProjectTrust(cwd: string): Promise<boolean> {
		this.assertRunning();
		return this.projectLoader.ensureTrust(cwd);
	}

	/** 扩展显示名：`<inline:N>` 原样，目录式扩展取最后一段（剥 index.ts 后缀） */
	private extensionDisplayName(path: string): string {
		const cleaned = path.replace(/\/index\.(ts|js)$/, "");
		const base = cleaned.split("/").filter(Boolean).pop();
		return base ?? path;
	}

	private async explicitPackageContext(projectPath: string) {
		const cwd = await validateProjectDirectory(projectPath);
		const identity = await stat(cwd);
		const validate = async () => {
			this.assertRunning();
			const current = await validateProjectDirectory(projectPath);
			const info = await stat(current);
			// Linux 上删掉再建目录常复用同一个 inode，birthtime 才能区分「同一目录」与「同路径的新目录」。
			if (
				current !== cwd ||
				info.dev !== identity.dev ||
				info.ino !== identity.ino ||
				info.birthtimeMs !== identity.birthtimeMs
			)
				throw new Error("Project directory changed");
			const trusted = await resolveProjectTrust({
				cwd,
				trustStore: this.trustStore,
				defaultProjectTrust: SettingsManager.create(cwd, getAgentDir(), {
					projectTrusted: false,
				}).getDefaultProjectTrust(),
			});
			if (!trusted) throw new Error("Project trust required");
		};
		await validate();
		return { cwd, projectTrusted: true, validate };
	}

	async getPackageInventory(projectPath?: string) {
		if (!projectPath) return this.packages.getPackageInventory();
		try {
			const context = await this.explicitPackageContext(projectPath);
			return await this.packages.getPackageInventory(context);
		} catch (err) {
			const inventory = await this.packages.getPackageInventory();
			return {
				...inventory,
				project: { path: projectPath, error: err instanceof Error ? err.message : String(err) },
			};
		}
	}

	async removePackage(source: string, scope: "user" | "project", projectPath?: string) {
		if (scope === "user") return this.packages.removePackage(source, scope);
		if (!projectPath) throw new Error("Project package removal requires a project path");
		return this.packages.removePackage(source, scope, await this.explicitPackageContext(projectPath));
	}

	async updatePackage(
		source: string,
		scope: "user" | "project",
		targetVersion: string,
		projectPath?: string,
	) {
		if (scope === "user") return this.packages.updatePackage(source, scope, targetVersion);
		try {
			if (!projectPath) throw new Error("Project package update requires a project path");
			const context = await this.explicitPackageContext(projectPath);
			return await this.packages.updatePackage(source, scope, targetVersion, context);
		} catch (err) {
			return {
				status: "failed" as const,
				stage: "context" as const,
				error: err instanceof Error ? err.message : String(err),
			};
		}
	}

	onSkillRefresh(handler: (event: SkillRefreshEvent) => void) {
		return this.skillRefreshEmitter.subscribe(handler);
	}

	private applySkillRefresh(session: AgentSession): void {
		const changed = this.projectLoader.sessionSkills(session.resourceLoader)?.refreshSkills();
		if (!changed && !this.failedSkillRefresh.has(session)) return;
		// Reapplying the same tools still runs extension loadout hooks. Update only the Skill section.
		session.refreshSkillPrompt();
		this.failedSkillRefresh.delete(session);
	}

	private refreshSessionSkills(entry: WritableRegisteredSession): "applied" | "pending" | "failed" {
		const { session } = entry;
		try {
			if (
				!this.projectLoader.sessionSkills(session.resourceLoader)?.needsSkillRefresh() &&
				!this.failedSkillRefresh.has(session)
			)
				return "applied";
			if (session.isIdle) {
				this.applySkillRefresh(session);
				return "applied";
			}
			if (!this.pendingSkillRefresh.has(session)) {
				this.pendingSkillRefresh.add(session);
				void session.waitForIdle().then(() => {
					this.pendingSkillRefresh.delete(session);
					if (
						this.stopping ||
						this.registry.get(session.sessionId) !== entry ||
						this.sessionDisposals.has(entry)
					)
						return;
					const result = this.refreshSessionSkills(entry);
					if (result !== "pending")
						this.skillRefreshEmitter.emit({ sessionId: session.sessionId, failed: result === "failed" });
				});
			}
			return "pending";
		} catch (error) {
			this.failedSkillRefresh.add(session);
			log.warn("Skill settings saved but session refresh failed", session.sessionId, error);
			return "failed";
		}
	}

	async setSkillEnabled({
		sessionId,
		skillId,
		enabled,
	}: {
		sessionId: string;
		skillId: string;
		enabled: boolean;
	}) {
		const target = this.requireWritable(sessionId);
		const selection = this.projectLoader.sessionSkills(target.session.resourceLoader);
		if (!selection) throw new Error("Skills cannot be managed for this session.");
		await selection.setSkillEnabled(skillId, enabled, (skill) => {
			if (this.requireWritable(sessionId) !== target) throw new Error("Session changed before saving");
			if (
				skill.sourceInfo.scope === "project" &&
				this.options.projectTrust !== false &&
				(this.trustStore.get(target.cwd) === false || !this.isProjectTrusted(target.cwd))
			)
				throw new Error("Project trust required to manage this Skill");
		});
		const pending: string[] = [];
		const failed: string[] = [];
		for (const entry of this.registry.list()) {
			if (entry.readOnly || this.sessionDisposals.has(entry)) continue;
			const result = this.refreshSessionSkills(entry);
			if (result === "pending") pending.push(entry.session.sessionId);
			if (result === "failed") failed.push(entry.session.sessionId);
		}
		return { skills: selection.managedSkills(), pending, failed };
	}

	/** 读取会话已加载的资源（skills/扩展；设置页展示用） */
	async getLoadedResources(sessionId: string): Promise<LoadedResources> {
		const entry = this.requireSession(sessionId);
		const session = entry.readOnly ? this.runningSubagents.get(sessionId)?.getSource?.() : entry.session;
		if (!session) return { skills: [], skillDiagnostics: [], extensions: [], extensionErrors: [] };
		const skillResult = session.resourceLoader.getSkills();
		const extResult = session.resourceLoader.getExtensions();
		return {
			skills: this.projectLoader.sessionSkills(session.resourceLoader)?.managedSkills() ?? [],
			skillDiagnostics: skillResult.diagnostics.map((d) => ({
				type: d.type,
				message: d.message,
				path: d.path,
			})),
			extensions: extResult.extensions.map((ext) => ({
				name: this.extensionDisplayName(ext.path),
				path: ext.path,
				scope: ext.sourceInfo.scope,
				source: ext.sourceInfo.source,
				hidden: ext.hidden === true,
				toolsCount: ext.tools.size,
				tools: [...ext.tools.keys()],
				commands: [...ext.commands.keys()],
				flagsCount: ext.flags.size,
				shortcutsCount: ext.shortcuts.size,
			})),
			// 未接的官方内置扩展（如 llama.cpp 没有从包根导出）只降级为 info：不弹红、不阻塞会话。
			// 官方一旦导出 builtInExtensions，把对应工厂补进 project/builtin-extensions.ts 即可消掉这条。
			extensionErrors: extResult.errors.map((item) => ({
				...item,
				level: item.error.startsWith("Unknown built-in extension: builtin:")
					? ("info" as const)
					: ("error" as const),
			})),
		};
	}

	/**
	 * 设置会话显示名：活跃会话走 SDK（自动发 session_info_changed）；历史会话离线写会话文件（无事件，渲染端本地更新标题）。
	 * 历史会话优先 `SessionManager.findById(cwd, id)` 精确查表（1.0.4 新增：只扫该项目的会话目录、
	 * 不加载正文），替掉原来的 `listAllSessions()` 全量枚举（会话多时读全部 header，数百毫秒）。
	 */
	async setSessionName(sessionId: string, name: string, cwd?: string): Promise<void> {
		const entry = this.registry.get(sessionId);
		if (entry) {
			this.requireWritable(sessionId);
			// 新建未发消息的会话改名**是合法操作**：sessionFile（路径）建会话时就有，SDK 把 session_info
			// 追加进内存 fileEntries，首条 user 消息落盘时一起写入（不丢名）。所以这里不加 !sessionFile 拦。
			await this.fileOperations.run(
				entry.session.sessionFile ? [entry.session.sessionFile] : [],
				"rename",
				async () => {
					if (this.requireWritable(sessionId) !== entry) throw new Error("Session changed");
					if (entry.session.sessionFile)
						await (await this.archives()).assertOpen(entry.session.sessionFile, sessionId);
					if (this.requireWritable(sessionId) !== entry) throw new Error("Session changed");
					entry.session.setSessionName(name);
				},
			);
			return;
		}
		// 历史会话（顶栏没打开的）：离线追加 session_info（与 CLI /name 同源）
		const file = await this.findUnloadedSessionFile(sessionId, cwd);
		if (!file) throw new Error(`Session not found: ${sessionId}`);
		// subagent 产物会话只读（与 listAllSessions 的 readOnly 判定同一谓词）
		if (isSubagentSessionPath(file)) throw new Error("Session is read-only (subagent transcript)");
		await this.fileOperations.run([file], "rename", async () => {
			await (await this.archives()).assertOpen(file);
			const [verified] = await this.getSessionCatalog().verify([{ sessionId, sessionFile: file }]);
			if (
				verified?.status !== "present" ||
				!verified.meta ||
				this.fileOperations.key(verified.meta.sessionFile ?? "") !== this.fileOperations.key(file)
			)
				throw new Error("Session identity unavailable or changed");
			if (this.projectDeletion?.isDeleting(verified.meta.cwd))
				throw new Error("Project deletion is in progress");
			renameSessionFile(file, name);
		});
	}

	/**
	 * 未加载会话的文件路径：给了 cwd 就 `SessionManager.findById` 精确查表（只扫该项目的会话目录），
	 * 否则回退全量枚举。
	 *
	 * 为何保留枚举兜底：LAN 历史透视（`/api/sessions/:id/transcript` → `peekSessionMessages`）只有
	 * sessionId —— 路由是纯 id 形式，服务端拿不到会话的 cwd；要让 LAN 也走精确查表得给路由加
	 * `?cwd=`（LAN 网页端手上确实有 brief.cwd）并改客户端，为这点延迟收益改 LAN 协议不划算
	 * （已与 review 确认保留兜底）。UI 热路径（改名）永远带 cwd，不会走到枚举。
	 */
	private async findUnloadedSessionFile(sessionId: string, cwd?: string): Promise<string | undefined> {
		await this.archives();
		const [result] = await this.getSessionCatalog().verify([{ sessionId }]);
		if (!result || result.status === "missing") return undefined;
		if (result.status !== "present" || !result.meta?.sessionFile)
			throw new Error("Session unavailable or archived");
		if (cwd && result.meta.cwd !== cwd) return undefined;
		await (await this.archives()).assertOpen(result.meta.sessionFile);
		return this.options.localSessionPaths?.resolveFile(result.meta.sessionFile) ?? result.meta.sessionFile;
	}

	/** 导出会话内容（HTML/JSONL）；返回文件内容，由调用方保存 */
	async exportSession(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		const file = this.requireSession(sessionId).session.sessionFile;
		return this.fileOperations.run(file ? [file] : [], "export", () =>
			this.exportSessionUnlocked(sessionId, format),
		);
	}
	private async exportSessionUnlocked(sessionId: string, format: "html" | "jsonl"): Promise<string> {
		const entry = this.requireSession(sessionId),
			manager = entry.session.sessionManager;
		if (entry.session.sessionFile) await (await this.archives()).assertOpen(entry.session.sessionFile);
		if (format === "jsonl") {
			const branch = await inlineSessionAssets(
				manager.getBranch(),
				manager.getSessionId(),
				this.media,
				RUNTIME_MESSAGE_BYTES - 4096,
			);
			return this.checkedExport(
				`${[manager.getHeader(), ...branch].map((node) => JSON.stringify(node)).join("\n")}\n`,
			);
		}
		// A reopened fork may have no SDK project directory. Keep export scratch files inside this agent.
		const directory = await mkdtemp(join(getAgentDir(), ".percho-export-"));
		try {
			await privateDirectory(directory, true);
			const path = await entry.session.exportToHtml(join(directory, "session.html"));
			const html = await readFile(path, "utf8");
			const embedded =
				/(<script id="session-data" type="application\/json">)([A-Za-z0-9+/=]+)(<\/script>)/.exec(html);
			if (!embedded) throw new Error("Unsupported SDK HTML export format");
			const data = JSON.parse(Buffer.from(embedded[2] ?? "", "base64").toString("utf8"));
			if (!Array.isArray(data.entries)) throw new Error("SDK HTML session entries are unavailable");
			const entries = await inlineSessionAssets(
				data.entries as unknown[],
				manager.getSessionId(),
				this.media,
				Math.floor(RUNTIME_MESSAGE_BYTES * 0.7),
			);
			data.perchoImageEntries = displayImageEntryIds(entries);
			data.entries = entries.map((item) => {
				const node = item as { type?: string; message?: unknown };
				if (node.type !== "message") return item;
				const projected = projectComposerMessage(node.message) as Record<string, unknown>;
				const { perchoInput: _input, ...message } = projected;
				return { ...node, message };
			});
			// 先await回填，再替换；绝不能向String.replace传async回调。
			const body = `${embedded[1]}${Buffer.from(JSON.stringify(data)).toString("base64")}${embedded[3]}`;
			const result = html.slice(0, embedded.index) + body + html.slice(embedded.index + embedded[0].length);
			return this.checkedExport(result);
		} finally {
			await rm(directory, { recursive: true, force: true });
		}
	}
	private checkedExport(content: string): string {
		if (Buffer.byteLength(JSON.stringify(content), "utf8") + 4096 > RUNTIME_MESSAGE_BYTES)
			throw new Error(
				"Self-contained export exceeds the 64MiB transport budget; back up the full agent directory instead",
			);
		return content;
	}

	/** renderer 已落下首份完整历史；放行启动期频道 watcher + 离线对账。 */
	markSessionHistoryReady(sessionId: string, hydrationToken?: string): void {
		const entry = this.registry.get(sessionId);
		if (entry && hydrationToken === this.historyToken(entry.modeRef))
			this.historyGate.ack(sessionId, hydrationToken);
	}

	/** 读取会话树当前分支的完整历史（compaction 只裁模型上下文，不裁 UI 历史） */
	async getSessionMessages(
		sessionId: string,
		options: { imageMode?: "references" } = {},
	): Promise<SessionMessage[]> {
		const entry = this.requireSession(sessionId);
		const endProjection = measureSessionSwitch("historyProjection");
		const result =
			options.imageMode === "references"
				? this.sourceSnapshots.project(this.sourceSnapshot(entry))
				: toBranchSessionMessages(this.sessionBranch(entry), entry.session.sessionId);
		endProjection();
		recordSessionSwitchPayload(result);
		return result;
	}

	getSessionSourceStats() {
		return this.sourceSnapshots.stats();
	}

	mediaDirectory(sessionId: string, selected = false) {
		const entry = this.requireSession(sessionId);
		if (
			this.sessionDisposals.has(entry) ||
			!entry.cwd ||
			(!selected && (this.trustStore.get(entry.cwd) === false || !this.isProjectTrusted(entry.cwd)))
		)
			throw Error("Denied");
		return entry.cwd;
	}
	async readSessionMedia(sessionId: string, request: import("@percho/shared").MediaRequest) {
		const cwd = this.mediaDirectory(sessionId);
		const entry = this.requireSession(sessionId);
		return readMediaFile(
			cwd,
			request,
			async (digest) => {
				const original = await this.media.readForDisplay(sessionId, digest);
				if (
					original.mimeType.startsWith("audio/") &&
					(!this.options.nativeAudio ||
						entry.readOnly ||
						this.registry.get(sessionId) !== entry ||
						!entry.session.sessionManager
							.getBranch()
							.some(
								(e) =>
									e.type === "message" &&
									messageAudio(e.message).some((r) => r.digest === digest && r.name === request.target),
							))
				)
					throw Error("Denied");
				return original;
			},
			resizeImage,
		);
	}
	async getSessionImage(
		sessionId: string,
		imageId: string,
		revision: string,
	): Promise<ImageInput & { byteLength: number }> {
		const entry = this.requireSession(sessionId);
		if (this.sessionDisposals.has(entry)) throw new Error("Image owner is closing");
		if (imageId.startsWith("asset:")) return this.media.read(sessionId, imageId, revision);
		return this.sourceSnapshots.resolve(this.sourceOwner(entry), sessionId, imageId, revision);
	}

	private sourceOwner(entry: RegisteredSession): object {
		return entry.session instanceof ReadOnlySessionView ? entry.session.sourceOwner : entry;
	}

	private sourceSnapshot(entry: RegisteredSession) {
		if (entry.session instanceof ReadOnlySessionView) return entry.session.snapshot;
		const running = this.runningSubagents.get(entry.session.sessionId);
		const manager = running ?? entry.session.sessionManager;
		const file = entry.session.sessionFile;
		return this.sourceSnapshots.capture(entry, {
			sessionId: entry.session.sessionId,
			file: file && existsSync(file) ? file : undefined,
			branch: () => manager.getBranch(),
			entries: () => (running ? running.getBranch() : entry.session.sessionManager.getEntries()),
			readOnly: !!entry.readOnly && !running,
			loadedFrom: entry.session.sessionManager,
		});
	}

	/** 检视副本不会随运行实例更新；结束后的只读源按指纹复用一次纯解析。 */
	private sessionBranch(entry: RegisteredSession): Readonly<ReturnType<SessionManager["getBranch"]>> {
		if (!entry.readOnly || !entry.session.sessionFile) return entry.session.sessionManager.getBranch();
		return this.sourceSnapshot(entry).branch;
	}

	/** The HTTP layer selects the reference from this exact source's projected branch before calling. */
	async readLanImageAsset(meta: SessionMeta, image: ReferenceImage) {
		if (!meta.sessionFile || image.ownerSessionId !== meta.sessionId || !this.canReadLanHistory(meta)) return;
		const [verified] = await this.verifySessionCatalog([
			{ sessionId: meta.sessionId, sessionFile: meta.sessionFile },
		]);
		const current = verified?.meta;
		if (
			verified?.status !== "present" ||
			!current ||
			current.sessionId !== meta.sessionId ||
			current.cwd !== meta.cwd ||
			current.sessionFile !== meta.sessionFile ||
			!this.canReadLanHistory(current)
		)
			return;
		return this.media.readLanAsset(meta.sessionId, image);
	}

	private canReadLanHistory(meta: SessionMeta): boolean {
		return (
			isLocalNavigationSession(meta) &&
			!this.deletingSessions.has(meta.sessionId) &&
			(!meta.sessionFile || !isSubagentSessionPath(meta.sessionFile))
		);
	}

	/** The HTTP layer verifies this exact source before and after reading; never open or restore a session here. */
	async peekLanSessionHistory(meta: SessionMeta) {
		if (!this.canReadLanHistory(meta)) return null;
		const entry = this.registry.get(meta.sessionId);
		if (entry) {
			if (
				entry.readOnly ||
				this.sessionDisposals.has(entry) ||
				entry.cwd !== meta.cwd ||
				entry.session.sessionFile !== meta.sessionFile
			)
				return null;
			return { messages: await this.getSessionMessages(meta.sessionId) };
		}
		if (!meta.sessionFile) return null;
		try {
			const file = this.options.localSessionPaths?.resolveFile(meta.sessionFile) ?? meta.sessionFile;
			const content = await readFile(file, "utf8");
			const branch = readSessionBranchFromContent(content, meta.sessionId);
			const goal = this.schedules?.ownsSession(meta.sessionId)
				? null
				: restoredGoalRecord(branch, meta.sessionId)?.goal;
			return { messages: toBranchSessionMessages(branch, meta.sessionId), goal };
		} catch {
			return null;
		}
	}

	/**
	 * LAN 历史会话只读透视：活跃会话走 registry（同 getSessionMessages）；
	 * 未打开的会话纯解析文件（不开 SessionManager，零副作用零写盘）。不存在返回 null。
	 */
	async peekSessionMessages(sessionId: string, cwd?: string): Promise<SessionMessage[] | null> {
		if (this.registry.get(sessionId)) return this.getSessionMessages(sessionId);
		const file = await this.findUnloadedSessionFile(sessionId, cwd);
		if (!file) return null;
		try {
			const content = await readFile(file, "utf8");
			return readSessionMessagesFromContent(content);
		} catch {
			return null;
		}
	}

	/**
	 * 读取会话当前 todo 列表：扫**会话分支**（`getBranch()` = 权威历史，含被压缩掉的部分）
	 * 读取最新成功清单（含嵌套调用快照和显式清空），兼容旧直接结果。没有返回 []。
	 * 1.0.4 起**不能**再扫 `session.messages`：那是 `agent.state.messages` = 压缩后的请求投影，
	 * 压缩一发生 todo 工具结果就没了（旧实现靠 todo-reminder 注入的 custom message 兜底，
	 * 但那条只在 wire 上、不落 entry；现在 reminder 只服务模型上下文）。
	 */
	async getTodos(sessionId: string): Promise<TodoItem[]> {
		const entry = this.requireSession(sessionId);
		return this.readTodos(entry);
	}
	private readTodos(entry: RegisteredSession): TodoItem[] {
		return todosFromBranch(this.sessionBranch(entry));
	}

	/**
	 * 在指定 assistant 消息处分叉：新会话文件以其为结尾（原文件与原会话都保留），
	 * 打开新会话并返回其 meta（调用方决定新开会话标签还是原位切换）。
	 * ref.entryId 精确定位；缺省时按 ref.text 从分支尾部向前匹配最近一条同文 assistant 消息
	 * （刚完成的流式消息还没有 entryId，走文本兜底）。
	 */
	async forkSession(sessionId: string, ref: { entryId?: string; text?: string }): Promise<SessionMeta> {
		const entry = this.requireWritable(sessionId);
		await this.assertDailyAllowed(entry.cwd);
		if (entry.session.isStreaming || entry.session.isCompacting || this.hasActiveWork(entry)) {
			throw new Error("Cannot fork while the agent is running or context is compacting");
		}
		const sourceManager = entry.session.sessionManager;
		const targetId = resolveForkEntryId(sourceManager, ref);
		const file = sourceManager.getSessionFile();
		if (!file || !existsSync(file)) {
			throw new Error("This session has not been saved yet. Send a message first.");
		}
		const approved = this.options.localSessionPaths?.resolveFile(file) ?? file;
		return this.fileOperations.run([approved], "fork", async () => {
			await (await this.archives()).assertOpen(approved);
			if (this.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
			const newPath = await prepareMediaFork(
				sourceManager,
				approved,
				targetId,
				this.media,
				join(dirname(this.media.rootDirectory), "session-media-forks"),
				() => !this.stopping,
			);
			const binding = await this.getChannelHost().binding(sessionId);
			if (binding) {
				const forkId = await readSessionHeaderId(newPath);
				await this.getChannelHost().bind(forkId, binding.root, binding.cwd);
			}
			log.info("fork session", sessionId, { targetId, newPath });
			return this.openSession(newPath);
		});
	}

	/** 撤回的 custom entry 标记类型：追加在回退点后使 leaf 移动落盘持久（重启后撤回仍生效） */
	static readonly RECALLED_MARKER_TYPE = "message-recalled";

	/**
	 * 撤回一条用户消息：navigateTree 把会话 leaf 回退到该消息之前（被撤回内容在文件中
	 * 保留为侧枝，不删除），同时重建内存 LLM 上下文；随后追加 message-recalled custom entry
	 * （不进上下文、不进消息列表）把 leaf 移动持久化，避免重启后旧分支回来。
	 * 文本与图片从目标 entry 提取后返回，调用方放回输入框继续编辑。
	 *
	 * ❗ 纪律（1.0.4）：**任何直接改 SessionManager leaf 的路径**（branch/resetLeaf/navigateTree 之外的
	 * 手写回退）都必须在改完 leaf 后自己调 `session.refreshContext()`——navigateTree 内部末尾会刷，
	 * 绕过它就没别人刷，`session.messages`（= agent.state.messages，UI messageCount 与 compaction 判定都读它）
	 * 会停在旧值 = 幽灵消息。本文件只有下面的「悬挂用户消息」分支属于这类，新增请照此办理。
	 */
	async recallMessage(
		sessionId: string,
		ref: { entryId?: string; text?: string; timestamp?: number },
	): Promise<{
		text: string;
		images: ImageInput[];
		document?: ComposerDocument;
		audio?: import("@percho/shared").AudioInput[];
	}> {
		const entry = this.requireWritable(sessionId);
		if (entry.session.isStreaming || entry.session.isCompacting || this.hasActiveWork(entry)) {
			throw new Error("Cannot recall while the agent is running or context is compacting");
		}
		const sm = entry.session.sessionManager;
		const targetId = resolveRecallEntryId(sm, ref);
		const target = sm.getEntry(targetId) as Extract<SessionEntry, { type: "message" }>;
		const message = target.message as RawMessage;
		// 文本/图片从目标 entry 提取（navigateTree 只返回 editorText，图片会丢）
		const sourceText = blockText(message.content);
		const document = readComposerDocument(message);
		const invocation = parseExpandedSkillInvocation(sourceText);
		const text = document
			? composerDocumentText(document)
			: invocation
				? formatSkillCommand(invocation)
				: sourceText;
		const images = blockImages(message.content);
		const leaf = sm.getLeafId();
		if (document?.audio?.length && !this.options.nativeAudio) throw Error("Denied");
		const audio = document?.audio
			? await Promise.all(document.audio.map((ref) => readAudio(this.media, sessionId, ref)))
			: undefined;
		if (
			audio &&
			(this.requireWritable(sessionId) !== entry ||
				leaf !== sm.getLeafId() ||
				entry.session.isStreaming ||
				entry.session.isCompacting ||
				this.hasActiveWork(entry))
		)
			throw Error("Session changed during recall");
		if (sm.getLeafId() === targetId) {
			// 悬挂的用户消息（发出后无任何回复，entry 即当前 leaf）：navigateTree 视为 no-op，
			// 手动回退 leaf。
			// 1.0.4 起不要再手写 `agent.state.messages = sm.buildSessionContext().messages`：
			// 请求上下文由 SessionManager 投影在 prepareRequest 里逐次重建（SDK 内部 _refreshFinalizedContext 收尾）。
			if (target.parentId) sm.branch(target.parentId);
			else sm.resetLeaf();
			// 但这条分支绕过了 navigateTree 的收尾（navigateTree 末尾会 _refreshFinalizedContext），
			// 不刷新会让 session.messages（= agent.state.messages）停在撤回前：下一轮 prompt 的
			// compaction 判定（_findLastAssistantMessage）与 UI 的 messageCount 会读到幽灵消息。
			// 用官方公开原语刷新（与 navigateTree 内部同一件事）。
			entry.session.refreshContext();
		} else {
			const result = await entry.session.navigateTree(targetId);
			if (result.cancelled) throw new Error("Recall was cancelled by an extension");
		}
		// 持久化回退点：custom entry 不参与 LLM 上下文，只把 leaf 移动写进文件
		// （否则撤回只存在内存，重启后旧分支回来）
		sm.appendCustomEntry(PiBackend.RECALLED_MARKER_TYPE, { recalledEntryId: targetId });
		const goals = this.goals.get(entry.modeRef);
		if (goals) {
			const previous = goals.current;
			goals.restore();
			if (previous !== goals.current) this.lanGoalSourceChanged.emit({ kind: "restored", sessionId });
		}
		log.info("recall message", sessionId, { targetId });
		return { text, images, ...(audio ? { audio } : {}), ...(document ? { document } : {}) };
	}

	async listModels(): Promise<AvailableModel[]> {
		const [providers, prefs, runtime] = await Promise.all([
			this.settings.listProviders(),
			this.modelPrefs.getPrefs(),
			this.getModelRuntime(),
		]);
		return providers.flatMap((provider) =>
			provider.configured
				? provider.models
						.filter((model) => isModelVisible(prefs, provider.id, model.id))
						.map((model) => {
							// 该模型实际支持的思考深度（SDK 按 reasoning/thinkingLevelMap 判定；不推理的模型只有 off）
							// + 图片输入能力（input 含 image；查不到则缺省，UI fail-open）
							let thinkingLevels: string[] | undefined;
							let audioInput = false;
							let imageInput: boolean | undefined;
							try {
								const m = runtime.getModel(provider.id, model.id);
								if (m) {
									thinkingLevels = getSupportedThinkingLevels(m);
									imageInput = m.input.includes("image");
									audioInput = !!this.options.nativeAudio && supportsAudio(m);
								}
							} catch {
								thinkingLevels = undefined;
								imageInput = undefined;
							}
							return {
								provider: provider.id,
								providerName: provider.name,
								id: model.id,
								label: model.name,
								authed: true,
								thinkingLevels,
								audioInput,
								imageInput,
							};
						})
				: [],
		);
	}

	async listSubagents(): Promise<SubagentInfo[]> {
		const agents = await discoverAgents(this.options.defaultCwd ?? process.cwd(), { projectTrusted: false });
		return agents
			.filter((agent) => agent.source !== "project")
			.map(({ name, description, source, thinking, thinkingWarning, denyWarnings }) => ({
				name,
				description,
				source: source === "builtin" ? "builtin" : "user",
				...(thinking ? { thinking } : {}),
				...(thinkingWarning ? { thinkingWarning } : {}),
				...(denyWarnings ? { denyWarnings } : {}),
			}));
	}

	onEvent(handler: (sessionId: string, event: SessionEvent, sequence?: number) => void): () => void {
		return this.eventEmitter.subscribe(({ sessionId, event, sequence }) =>
			handler(sessionId, event, sequence),
		);
	}

	onPermissionRequest(handler: (req: PermissionRequest) => void): () => void {
		return this.permissionEmitter.subscribe(handler);
	}

	/** 权限请求被桌面端实际应答后通知被动观察者。 */
	onPermissionResolved(handler: (result: PermissionResolved) => void): () => void {
		return this.permissionResolvedEmitter.subscribe(handler);
	}

	onTrustResolved(handler: (event: TrustResolved) => void): () => void {
		return this.trustResolvedEmitter.subscribe(handler);
	}
	onTrustRequest(handler: (req: TrustRequest) => void): () => void {
		return this.trustEmitter.subscribe(handler);
	}

	/** MCP 完整运行实例快照订阅。 */
	onMcpServersChanged(handler: (payload: McpServersChangedPayload) => void): () => void {
		return this.mcpServersChangedEmitter.subscribe(handler);
	}

	onLoginEvent(handler: (payload: LoginEventPayload) => void): () => void {
		return this.loginEmitter.subscribe(handler);
	}

	/**
	 * MCP 配置列表（spec §5：全局 + 项目级；项目级仅受信时读）。
	 * 只做 JSON 读写 + 形状校验，连接与 `${VAR}` 展开都交给官方 mcp 扩展。
	 */
	async getMcpConfig(
		options: { cwd?: string; instanceId?: string | null } = {},
	): Promise<McpConfigListResult> {
		const cwd = options.cwd;
		const config = await listMcpServers({ cwd, projectTrusted: this.isProjectTrusted(cwd) });
		return this.projectMcpConfig(config, cwd, options.instanceId);
	}

	private projectMcpConfig(config: McpConfigListResult, cwd?: string, instanceId?: string | null) {
		return projectMcpRuntime(
			{ ...config, contextCwd: cwd, restartRequired: this.mcpRestartRequired },
			this.mcpRuntime.snapshot(),
			instanceId,
		);
	}

	private mcpMutationContext(cwd?: string, scope?: "user" | "project"): McpConfigMutationContext {
		const canReadProject = () => this.isProjectTrusted(cwd);
		if (scope !== "project") return { projectTrusted: canReadProject(), canReadProject };
		if (!cwd) throw new Error("项目级 MCP 配置需要项目目录");
		const requireTrust = () => {
			if (this.trustStore.get(cwd) === false || !canReadProject()) throw new Error("Project trust required");
		};
		requireTrust();
		const directory = this.checkWakeDirectory(cwd);
		return {
			projectTrusted: true,
			canReadProject,
			checkProject: () => {
				this.checkWakeDirectory(cwd, directory);
				requireTrust();
			},
		};
	}

	private mcpMutationResult(config: McpConfigListResult, cwd?: string): McpMutationResult {
		this.mcpRestartRequired = true;
		return { config: this.projectMcpConfig(config, cwd) };
	}

	async importMcpServers(input: { json: string; cwd?: string }): Promise<McpMutationResult> {
		const config = await importMcpServers(input, this.mcpMutationContext(input.cwd));
		return this.mcpMutationResult(config, input.cwd);
	}

	/** 新增或编辑配置，只在重启后生效。 */
	async upsertMcpServer(input: McpUpsertInput): Promise<McpMutationResult> {
		const config = await upsertMcpServer(input, this.mcpMutationContext(input.cwd, input.scope));
		return this.mcpMutationResult(config, input.cwd);
	}

	/** 删除配置，不改变现有连接。 */
	async removeMcpServer(input: {
		scope: "user" | "project";
		cwd?: string;
		name: string;
	}): Promise<McpMutationResult> {
		const config = await removeMcpServer(input, this.mcpMutationContext(input.cwd, input.scope));
		return this.mcpMutationResult(config, input.cwd);
	}

	/** Reconnect exactly the observed server using the official extension command. */
	async reconnectMcpServer(input: { instanceId: string; name: string }): Promise<void> {
		const instance = this.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId);
		const entry = instance && this.registry.get(instance.sessionId);
		if (!instance || !entry || entry.readOnly || this.stopping || this.sessionDisposals.has(entry))
			throw new Error("MCP 实例已失效，请重新选择会话");
		const server = instance.servers.find((item) => item.name === input.name);
		if (!instance.available || !server || !isMcpReconnectable(server.state))
			throw new Error("MCP 服务器当前无法重连，请等待连接完成或检查服务器状态");
		if (!entry.session.extensionRunner.getCommand("mcp")) throw new Error("MCP 重连命令不可用");
		if (!entry.session.isStreaming && !entry.session.isCompacting) {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) throw new Error("会话正在切换，请稍后重试 MCP 重连");
			lease.release();
		}
		await entry.session.prompt(`/mcp reconnect ${input.name}`);
		const result = this.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId)
			?.servers.find((item) => item.name === input.name);
		if (!result || this.stopping || this.sessionDisposals.has(entry))
			throw new Error("MCP 实例已失效，请重新选择会话");
		if (["failed", "needs-auth", "disconnected", "closed", "disabled"].includes(result.state ?? ""))
			throw new Error(result.error || "MCP 服务器重连失败");
	}

	/** Use the SDK command only for the currently observed owner and server. */
	async mcpLogin(input: { instanceId: string; name: string }): Promise<void> {
		const instance = this.mcpRuntime
			.snapshot()
			.instances.find((item) => item.instanceId === input.instanceId);
		const entry = instance && this.registry.get(instance.sessionId);
		if (!instance || !entry || entry.readOnly || this.stopping || this.sessionDisposals.has(entry))
			throw new Error("MCP 实例已失效，请重新选择会话");
		if (
			!instance.available ||
			!instance.servers.some((server) => server.name === input.name && server.state === "needs-auth")
		)
			throw new Error("MCP 服务器当前不需要登录或状态不可用");
		if (!this.options.openExternal) throw new Error("此环境无法打开授权页面，请在服务器侧使用维护入口登录");
		// The observed original name has already passed the official SDK loader's validation.
		if (!entry.session.extensionRunner.getCommand("mcp")) throw new Error("MCP 登录命令不可用");
		// During agent_settled the SDK defers prompt; a later reload could remove the command.
		// The public lease excludes that window, and is released before prompt synchronously.
		if (!entry.session.isStreaming) {
			const lease = entry.session.tryAcquireIdleLease();
			if (!lease) throw new Error("会话正在切换，请稍后重试 MCP 登录");
			lease.release();
		}
		await entry.session.prompt(`/mcp login ${input.name}`);
	}

	/**
	 * 项目是否受信（项目级 mcp.json 只在受信项目读，与官方 trust-manager 同款）。
	 * **同步且无副作用**：列表型 API 不能在这里弹信任窗（那是 session 打开时的行为）——
	 * 已存决策为准；未决且项目确有需信任资源时，只有 default `always` 才算受信（否则面板显示「未受信」）。
	 */
	private isProjectTrusted(cwd: string | undefined): boolean {
		if (!cwd) return false;
		if (!hasTrustRequiringProjectResources(cwd)) return true; // 没有项目级资源 = 无需信任
		const decision = this.trustStore.get(cwd);
		if (decision !== null) return decision;
		const settingsManager = SettingsManager.create(cwd, getAgentDir(), { projectTrusted: false });
		return settingsManager.getDefaultProjectTrust() === "always";
	}

	/**
	 * 包安装/卸载使用的空闲会话重载实现。
	 * `cwd` 给定 = 只重载该项目下的会话（项目级配置只影响它们）；缺省 = 全局配置，重载全部。
	 *
	 * 预检运行状态并将跳过的会话回报 UI；SDK 的 reload 也会在 shutdown 前拒绝忙碌会话，
	 * 因此预检之后状态变化不会静默中断在途任务。
	 */
	private async reloadIdleSessions(cwd: string | undefined): Promise<SessionReloadReport> {
		this.assertRunning();
		const skipped: SessionReloadReport["skipped"] = [];
		let reloaded = 0;
		for (const entry of this.registry.list()) {
			if (entry.readOnly || (cwd && entry.cwd !== cwd)) continue;
			const { isStreaming, isCompacting } = entry.session;
			if (isStreaming || isCompacting) {
				skipped.push({
					sessionId: entry.session.sessionId,
					reason: isStreaming ? "streaming" : "compacting",
				});
				continue;
			}
			try {
				this.assertRunning();
				await entry.session.reload();
				// reload 会让 SDK 用设置值回写队列模式，这里再按 Percho 口径拿回来
				this.applyQueueModes(entry.session);
				this.mcpOwners.get(entry.modeRef)?.ensurePresent();
				reloaded++;
			} catch (err) {
				log.warn("session reload failed", entry.session.sessionId, err);
				skipped.push({
					sessionId: entry.session.sessionId,
					reason: entry.session.isStreaming
						? "streaming"
						: entry.session.isCompacting
							? "compacting"
							: "failed",
				});
			}
		}
		return { reloaded, skipped };
	}

	/** 扩展对话框请求/结算/通知/草稿预填订阅（main 进程转发 renderer 用） */
	onExtensionDialogRequest(handler: (req: ExtensionDialogRequest) => void): () => void {
		return this.extensionDialogRequestEmitter.subscribe(handler);
	}

	onExtensionDialogResolved(handler: (result: ExtensionDialogResolved) => void): () => void {
		return this.extensionDialogResolvedEmitter.subscribe(handler);
	}

	onExtensionNotify(handler: (event: ExtensionNotifyEvent) => void): () => void {
		return this.extensionNotifyEmitter.subscribe(handler);
	}

	onExtensionEditorText(handler: (event: ExtensionEditorTextEvent) => void): () => void {
		return this.extensionEditorTextEmitter.subscribe(handler);
	}

	/** renderer 应答扩展对话框（requestId 含 sessionId 全局唯一；非本宿主实例静默忽略，仿 respondPermission 遍历） */
	respondExtensionDialog(requestId: string, answer: ExtensionDialogRespond): void {
		for (const dialogs of this.constructionDialogs) dialogs.respond(requestId, answer);
		for (const run of this.runningSubagents.values()) run.dialogs?.respond(requestId, answer);
		for (const { dialogs } of this.registry.list()) {
			dialogs.respond(requestId, answer);
		}
	}

	respondPermission(requestId: string, answer: PermissionAnswer): void {
		if (answer === "allowDir" || answer === "allowAlways") {
			// 持久化决策（仅内置权限扩展的请求带 meta）：
			// allowDir → 根加入 workspaces.json（本次与后续均按界内处置）；
			// allowAlways → 模式键记入当前项目的 allowed[]（跨会话生效）
			for (const gate of this.activePermissionGates()) {
				const req = gate.getRequest(requestId);
				if (!req) continue;
				// 先放行 agent 再持久化（D3）：持久化失败（如 workspaces.json 损坏拒写）只丢记忆不挂会话，
				// log.error 留痕——fail-open 与 enabled=false 整体放行的既有语义一致
				gate.respond(requestId, answer);
				const owner = gate.getSessionId();
				const cwd =
					this.registry.get(owner)?.cwd ??
					this.runningSubagents.get(owner)?.getSource?.().sessionManager.getCwd();
				if (cwd) {
					try {
						const agentDir = getAgentDir();
						if (answer === "allowDir" && req.meta?.suggestDir) {
							addWorkspaceRoot(agentDir, cwd, req.meta.suggestDir);
						} else if (answer === "allowAlways" && req.meta) {
							addAllowedPattern(agentDir, cwd, req.title);
						}
					} catch (err) {
						log.error("权限决策持久化失败（agent 已放行，本次决策不记忆）", requestId, err);
					}
				}
				return;
			}
			return;
		}
		for (const gate of this.activePermissionGates()) {
			if (!gate.getRequest(requestId)) continue;
			gate.respond(requestId, answer);
		}
	}

	/** 权限门控配置（enabled 解析保留；UI 已无开关入口，仅手改 permissions.json 可关 = 隐藏逃生舱） */
	getPermissionConfig(): { enabled: boolean } {
		return { enabled: loadPermissionConfig(getAgentDir()).enabled };
	}

	/** 会话权限模式（未加载时返回默认值）。 */
	getSessionPermissionMode(sessionId: string): PermissionMode {
		return this.registry.get(sessionId)?.modeRef.current ?? "default";
	}

	/** 先持久保存，再更新运行态；失败时不报告授权变更成功。 */
	async setSessionPermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
		if (mode !== "default" && mode !== "fullAccess") throw new Error("Invalid permission mode");
		const entry = this.registry.get(sessionId);
		if (!entry || entry.readOnly) throw new Error(`Session not found: ${sessionId}`);
		if (this.schedules?.ownsSettings(sessionId)) {
			await this.schedules.settingsChanged(entry, { permission: mode });
			return;
		}
		await this.writeSessionPermission(entry, mode);
		await this.schedules?.settingsChanged(entry, { permission: entry.modeRef.current });
	}

	private async writeSessionPermission(
		entry: WritableRegisteredSession,
		mode: PermissionMode,
		current: () => boolean = () => true,
	) {
		const sessionId = entry.session.sessionId;
		const file = entry.session.sessionManager.getSessionFile();
		if (!file) throw new Error("Session identity is unavailable");
		const revision = Symbol();
		this.permissionRevisions.set(entry, revision);
		// Tightening is immediate and fail-closed; upgrading waits for durable authorization.
		if (mode === "default") entry.modeRef.current = "default";
		const previous = this.permissionWrites.get(entry) ?? Promise.resolve();
		const write = previous
			.catch(() => {})
			.then(() =>
				this.fileOperations.run([file], "permission", async () => {
					if (this.registry.get(sessionId) !== entry || this.deletingSessions.has(sessionId))
						throw new Error("Session changed while saving permissions");
					if (!current()) return;
					await this.sessionControls.setPermission(sessionId, file, mode);
					if (
						current() &&
						this.registry.get(sessionId) === entry &&
						this.permissionRevisions.get(entry) === revision
					)
						entry.modeRef.current = mode;
				}),
			);
		this.permissionWrites.set(entry, write);
		try {
			await write;
		} finally {
			if (this.permissionWrites.get(entry) === write) this.permissionWrites.delete(entry);
		}
		log.info("permission mode", sessionId, { mode });
	}

	getCodemodeConfig(): { enabled: boolean; only: boolean } {
		return readCodemodeConfig(getAgentDir());
	}
	async setCodemodeOnly(only: boolean): Promise<void> {
		await writeCodemodeOnly(getAgentDir(), only);
	}

	getCacheWarming() {
		return this.cacheWarming.get();
	}
	setCacheWarming(mode: import("@percho/shared").CacheWarmingMode) {
		return this.cacheWarming.set(mode);
	}

	async setCodemodeEnabled(enabled: boolean): Promise<void> {
		await writeCodemodeEnabled(getAgentDir(), enabled);
	}

	/** channel-watch 总开关（设置 UI 用；键在 ~/.percho/agent/settings.json，缺省=开） */
	getChannelWatchConfig(): { enabled: boolean } {
		return { enabled: readChannelWatchEnabled(getAgentDir()) };
	}

	/** 写频道开关，下一次会话加载生效；保留成员数据，关闭时隐藏状态和工具。损坏拒写时上抛。 */
	setChannelWatchEnabled(enabled: boolean): void {
		const previous = readChannelWatchEnabled(getAgentDir());
		try {
			writeChannelWatchEnabled(getAgentDir(), enabled);
		} catch (err) {
			log.error("settings.json 写入失败（channel-watch 开关未保存）", err);
			throw err; // ipcMain.handle，reject 传回 renderer
		}
		if (previous !== enabled) this.emitChannelDataChanged({ databaseId: null, kind: "availability" });
		if (!enabled) this.channelWake.clearAll();
		log.info("channel watch enabled", enabled);
	}

	respondTrust(requestId: string, answer: TrustAnswer): void {
		this.trustGate.respond(requestId, answer);
	}

	dispose(): void {
		this.stopping = true;
		void this.schedules?.engine.stop().catch((error) => log.warn("Schedule cleanup failed", error));
		void this.memory?.stop();
		this.memoryChanged.clear();
		this.scheduleChanged.clear();
		this.scheduledResult.clear();
		this.automaticDelivery.dispose();
		this.channelWake.dispose();
		for (const { timer } of this.backgroundCleanup.values()) clearTimeout(timer);
		this.backgroundCleanup.clear();
		void this.stopChannels().then((results) => {
			for (const result of results)
				if (result.status === "rejected") log.warn("Channel shutdown failed", result.reason);
		});
		void this.sessionCatalog?.dispose().catch((error) => log.warn("catalog shutdown failed", error));
		void this.mediaMaintenance?.dispose().catch((error) => log.warn("maintenance shutdown failed", error));
		for (const child of this.runningSubagents.values()) {
			void child.abort().catch((error) => log.warn("subagent shutdown abort failed", error));
			child.dispose();
		}
		this.registry.disposeAll({
			beforeShutdown: (entry) => {
				this.beforeSessionShutdown(entry);
			},
			afterDispose: (entry) => {
				const id = entry.session.sessionId;
				try {
					this.historyGate.cancel(id, this.historyToken(entry.modeRef));
				} catch (error) {
					log.warn("history cancel failed", id, error);
				}
				this.afterSessionDispose(entry);
			},
		});
		this.historyGate.dispose();
		this.sourceSnapshots.dispose();
		this.eventEmitter.clear();
		this.lanGoalSourceChanged.clear();
		this.permissionEmitter.clear();
		this.permissionResolvedEmitter.clear();
		this.trustEmitter.clear();
		this.trustResolvedEmitter.clear();
		this.loginEmitter.clear();
		this.extensionDialogRequestEmitter.clear();
		this.extensionDialogResolvedEmitter.clear();
		this.extensionNotifyEmitter.clear();
		this.extensionEditorTextEmitter.clear();
		this.trustGate.dispose();
		this.login.dispose();
		this.traces.disposeAll();
		log.info("backend disposed");
	}

	private requireSession(sessionId: string) {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		if (this.archiveFrozen.has(entry)) throw new Error("Archive cleanup is pending");
		return entry;
	}

	/** 只读会话（subagent 产物检视）写操作统一守卫；可写时返回 entry */
	private requireWritable(sessionId: string) {
		this.assertRunning();
		const entry = this.requireSession(sessionId);
		if (entry.readOnly) throw new Error("Session is read-only (subagent transcript)");
		if (this.projectDeletion?.isDeleting(entry.cwd)) throw new Error("Project deletion is in progress");
		return entry;
	}

	private catalogMeta(meta: SessionMeta): SessionMeta {
		if (meta.active && !meta.readOnly)
			meta = { ...meta, modelDiagnostic: modelDiagnosticMessage(this.modelRuntime?.getError()) };
		const state = meta.sessionFile ? this.archiveService?.peek(meta.sessionId, meta.sessionFile) : undefined;
		return state
			? {
					...meta,
					archiveRevision: state.revision,
					archivedAt: state.archived ? state.archivedAt : undefined,
					archiveCleanupPending: state.cleanupPending,
				}
			: meta;
	}
	private toMetaOrThrow(sessionId: string): SessionMeta {
		const entry = this.registry.get(sessionId);
		if (!entry) throw new Error(`Session not found: ${sessionId}`);
		return this.catalogMeta(this.registry.toMeta(entry));
	}
}

export type { AssistantMessage, UserMessage } from "@earendil-works/pi-ai";
export type { AgentSession, EventForwarder, Model, SessionEntry, ToolDefinition };
