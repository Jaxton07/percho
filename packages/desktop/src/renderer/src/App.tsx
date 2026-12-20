import type { TrustRequest } from "@percho/shared";
import { LOCAL_ENVIRONMENT } from "@percho/shared";
import { useCallback, useEffect } from "react";
import { getPi } from "./api";
import { ChannelView } from "./components/channels/ChannelView";
import { CornerStack } from "./components/chat/CornerStack";
import { EmptyState } from "./components/chat/EmptyState";
import { MessageList } from "./components/chat/MessageList";
import { SubagentBackButton } from "./components/chat/SubagentBackButton";
import { DiffSidebar } from "./components/diff/DiffSidebar";
import { PendingActionsOverlay } from "./components/pending-actions/PendingActionsOverlay";
import { RemoteAttentionBanner } from "./components/remote/RemoteAttentionBanner";
import { ScheduledBackButton, ScheduledWorkspace } from "./components/scheduled/ScheduledWorkspace";
import { DockSlot } from "./components/session/DockSlot";
import { SessionMediaMaintenanceDialog } from "./components/session/SessionMediaMaintenanceDialog";
import { SessionRail } from "./components/session/SessionRail";
import { SessionTabBar } from "./components/session/SessionTabBar";
import { TrustDialog } from "./components/session/TrustDialog";
import { SettingsDialog } from "./components/settings/SettingsDialog";
import { Sidebar } from "./components/sidebar/Sidebar";
import { Toaster } from "./components/Toaster";
import { useSessionEventBridge } from "./hooks/use-session-event-bridge";
import { useI18nStore } from "./i18n";
import { initDailyDir } from "./lib/daily";
import { useSessionGc } from "./lib/use-session-gc";
import { DesktopPets } from "./plugins/DesktopPets";
import { initUiPlugins } from "./plugins/loader";
import { RegionHost } from "./plugins/RegionHost";
import { UI_REGIONS } from "./plugins/slots";
import { finishSplash } from "./splash";
import { initAppQuit } from "./stores/app-quit";
import { useChannelNavigation } from "./stores/channel-navigation";
import {
	initChannelSubscriptions,
	invalidateChannelSubscriptionQueries,
	syncActiveSession,
} from "./stores/channel-subscriptions";
import { finishNavigationRestore } from "./stores/environment-ui-restore";
import { restoreLocalInteractions, useInteractionStore } from "./stores/interactions";
import { useNavigationPersistenceStatus } from "./stores/navigation-persistence-status";
import { isProjectHidden } from "./stores/project-visibility";
import { initRemoteConnectionBridge } from "./stores/remote-connection";
import { initScheduledTasks, openScheduledRun, useScheduledTasksStore } from "./stores/scheduled-tasks";
import { useSessionsStore } from "./stores/sessions";
import { useHasParentRelation } from "./stores/subagent-return";
import { initTaskNotificationNavigation } from "./stores/task-notification-navigation";
import { backgroundImageUrl, useThemeStore } from "./stores/theme";
import { useTranscriptStore } from "./stores/transcript";
import { useUiPreferencesStore } from "./stores/ui-preferences";
import { initUpdateStore } from "./stores/update";

/**
 * 压缩后 UI 历史保留：SDK compaction 只裁剪 LLM 上下文（agent.state.messages），
 * 会话树 jsonl 完整；UI 消息流不再在 `compaction_end` 后用 getSessionMessages 整体
 * 重置（曾把 1334 条历史瞬间换成 662 条裁剪版），只让 reducer 追加分界线 system
 * 消息——历史/fork/recall 依旧基于完整分支。
 */

export default function App() {
	const activeSessionId = useSessionsStore((s) => s.activeSessionId);
	const channelContent = useChannelNavigation((s) => s.content);
	const channelTarget = useChannelNavigation((s) => s.target);
	const scheduledDestination = useScheduledTasksStore((s) => s.destination);
	const checkingScheduledTrust = useScheduledTasksStore((s) => s.checkingTrust);
	const scheduledRun = useScheduledTasksStore((s) => {
		const target = s.destination;
		return target?.page === "chat" && target.sessionId === activeSessionId && target.runId
			? s.snapshot.runs.find((run) => run.id === target.runId)
			: undefined;
	});
	// 子代理检视页才挂返回入口：无关系时连左上定位容器都不出现（不留占位）
	const hasParentRelation = useHasParentRelation(activeSessionId);
	// 频道订阅快照（spec D1）：**先建立事件订阅**（声明在前 ⇒ 同一提交内先执行），再按活动会话取一次快照；
	// reload/启动恢复靠这条查询自恢复，不依赖曾收到事件
	useEffect(() => initChannelSubscriptions(), []);
	useEffect(() => {
		void syncActiveSession(activeSessionId);
		// cleanup（卸载 / 依赖变化 / StrictMode 重跑）让这一次的在途查询作废
		return invalidateChannelSubscriptionQueries;
	}, [activeSessionId]);
	// 订阅收敛为原始值（selector 返回 boolean → 仅在值翻转时重渲染）：App 子树（TabBar/MessageList/
	// TodoPanel/DiffSidebar/…）无 memo，若订阅 transcript 对象会随每条流式 delta 全量级联重渲染
	const showEmpty = useTranscriptStore((s) => {
		const entry = activeSessionId ? s.bySession[activeSessionId] : undefined;
		// 无缓存消息也要显示历史恢复入口，不能被新会话空态盖住。
		return !entry || (entry.messages.length === 0 && !entry.streaming && !entry.historyLoadError);
	});

	// 事件桥：conflator 装配 + 事件/权限/信任订阅（回调稳定引用，桥只订阅一次不重挂）
	const pushTrustRequest = useCallback((req: TrustRequest) => {
		useInteractionStore.getState().addTrust(req);
	}, []);
	useSessionEventBridge({ onTrustRequest: pushTrustRequest });
	// 页面重载：事件桥已订阅后补回重载前就在等待的交互（否则 agent 会一直挂在提问 / 审批上）
	useEffect(() => {
		void restoreLocalInteractions().catch((error) => console.error("恢复待处理交互失败", error));
	}, []);

	// 一次性 bootstrap：开屏就绪信号 + 更新状态 + UI 插件加载
	// 会话内存策略（K=3 热会话 + 受保护不卸）：全局挂一次，策略细节在 lib/session-gc.ts
	useSessionGc();
	useEffect(() => initRemoteConnectionBridge(), []);
	useEffect(() => {
		const sync = () => {
			void getPi()
				.setNotificationLanguage({ language: useI18nStore.getState().language })
				.catch(() => {});
		};
		sync();
		return useI18nStore.subscribe(sync);
	}, []);

	useEffect(() => {
		// 上次项目目录：启动即预填（用户不用重选项目）。**只带 cwd，不恢复任何会话**——
		// v10 启动仍是纯空会话页，历史全在左栏。偏好已在 main.tsx render 前 init 完毕，这里同步可用。
		// 单例 draft：开屏就建好唯一那份（cwd = lastCwd，模型等 loadModels 回填），
		// 这样「空态输入框 / 项目选择器 / 发送」从一开始就有同一份配置真相
		// A failed mixed-navigation read cannot establish that a legacy directory is still visible.
		// Start unbound and preserve that draft across retry instead of importing an unknown hidden target.
		const lastCwd =
			useNavigationPersistenceStatus.getState().read === "ready"
				? useUiPreferencesStore.getState().lastCwd
				: null;
		useSessionsStore
			.getState()
			.activateNewSessionDraft(lastCwd && !isProjectHidden(lastCwd) ? lastCwd : undefined);
		// 开屏就绪信号：首批数据（模型列表）settle 后收场（finishSplash 幂等）。
		// v10：**不再恢复上次打开的会话**（启动纯空 = 新会话页，与 pi 原生 / Codex 一致）；
		// 历史全在左栏，点一下才按需加载
		void Promise.allSettled([useSessionsStore.getState().loadModels(LOCAL_ENVIRONMENT)]).then(() =>
			finishSplash(),
		);
		// 后台恢复工作区成员与顺序；历史内容只在用户点击会话时加载。
		void finishNavigationRestore();
		initUpdateStore();
		// 退出确认（Windows）：挂载即向 main 声明接管，点 ✕ 才会拦下来弹窗
		initAppQuit();
		// 日常空间目录缓存（pill/轨道/侧栏的空间归属判定依赖；失败静默，入口退化为不显示）
		void initDailyDir();
		// UI 插件加载链路（只加载已启用且信任的插件）
		void initUiPlugins();
	}, []);

	useEffect(() => initScheduledTasks(), []);
	useEffect(() => initTaskNotificationNavigation(openScheduledRun), []);
	const showSessionIntro = showEmpty && scheduledDestination?.page !== "chat";
	const bgImage = useThemeStore((s) => s.background.image);
	const bgDim = useThemeStore((s) => s.background.dim);

	return (
		<div className="relative h-full">
			{bgImage && (
				<>
					<div className="app-bg" style={{ backgroundImage: `url("${backgroundImageUrl(bgImage)}")` }} />
					<div className="app-bg-scrim" style={{ opacity: bgDim }} />
				</>
			)}
			{/* 背景贡献层：与自定义背景图同层同规则（z-0，界面默认不透明时不可见），内容列（z-10）之前 */}
			<RegionHost region={UI_REGIONS.AppBackground} />
			<div className="relative z-10 flex h-full flex-col">
				{/* 顶栏常驻（v9）：它承担窗口拖动 / 左栏开合 / 变更侧栏入口，不再整条隐藏；
				   设置里的开关只控制「是否显示置顶会话胶囊」（见 SessionTabBar） */}
				<SessionTabBar />
				<div className="relative flex min-h-0 flex-1">
					<Sidebar />
					{/* 聊天页容器：会话推/出过渡的动画主体（lib/session-page-slide.ts 认 data-session-page 找它，
					   用 data-session-id 判定「新内容已上屏」）。顶栏与左栏不在此容器内 ⇒ 导航时保持静态 */}
					<ScheduledWorkspace>
						{(proposalBar) =>
							scheduledDestination?.page === "chat" && scheduledDestination.preparingRunId ? (
								<div
									className="relative flex min-w-0 flex-1 flex-col"
									data-session-page=""
									data-session-id={scheduledDestination.sessionId}
								>
									<main className="relative min-h-0 flex-1">
										<RegionHost region={UI_REGIONS.CornerTopLeft} leading={<ScheduledBackButton />} />
										<PendingActionsOverlay offsetBelowBackButton />
									</main>
									<DockSlot sessionId={scheduledDestination.sessionId} hideComposer />
								</div>
							) : !scheduledDestination && channelContent === "channel" && channelTarget ? (
								<div className="flex min-w-0 flex-1 flex-col">
									<ChannelView target={channelTarget} />
									<DockSlot sessionId={activeSessionId} hideComposer />
								</div>
							) : (
								<>
									<div
										className="relative flex min-h-0 min-w-0 flex-1 flex-col"
										data-session-page=""
										data-session-id={activeSessionId ?? ""}
									>
										{/* 会话轨道当前暂停展示，组件内由统一可用性标记控制，代码与旧偏好保留。
						    挂载点仍在 main + DockSlot 的父容器，恢复后不受输入框高度影响。 */}
										<SessionRail />
										{/* 右侧 DiffSidebar 是独立浮层，不参与中间聊天列宽度与布局动画。 */}
										<main className="relative min-h-0 flex-1">
											{showSessionIntro ? <EmptyState /> : <MessageList scheduledRun={scheduledRun} />}
											<CornerStack key={activeSessionId} />
											<PendingActionsOverlay
												offsetBelowBackButton={Boolean(
													scheduledDestination?.page === "chat" || hasParentRelation,
												)}
											/>
											{/* 返回父会话入口与左上贡献共用定位容器。 */}
											<RegionHost
												region={UI_REGIONS.CornerTopLeft}
												leading={
													scheduledDestination?.page === "chat" ? (
														<ScheduledBackButton />
													) : hasParentRelation ? (
														<SubagentBackButton />
													) : undefined
												}
											/>
											<RegionHost region={UI_REGIONS.CornerBottomLeft} />
											<RegionHost region={UI_REGIONS.CornerBottomRight} />
										</main>
										<DockSlot
											sessionId={activeSessionId}
											hideComposer={showSessionIntro}
											aboveInput={proposalBar}
										/>
									</div>
									{(!scheduledDestination || scheduledDestination.page === "chat") && <DiffSidebar />}
								</>
							)
						}
					</ScheduledWorkspace>
				</div>
			</div>
			{/* 悬浮贡献层：内容列之后、设置弹窗之前（z-20 < z-40，插件层永在弹窗之下） */}
			<RegionHost region={UI_REGIONS.AppOverlay} />
			<DesktopPets />
			<SettingsDialog />
			<SessionMediaMaintenanceDialog />
			<RemoteAttentionBanner />
			<TrustDialog aboveModal={checkingScheduledTrust} />
			<Toaster />
		</div>
	);
}
