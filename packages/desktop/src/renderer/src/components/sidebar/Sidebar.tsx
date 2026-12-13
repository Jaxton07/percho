import { environmentEntityRef, environmentKey } from "@percho/shared";
import { type CSSProperties, useCallback, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useNavigationPersistenceStatus } from "../../stores/navigation-persistence-status";
import { useProjectsStore } from "../../stores/projects";
import { useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChannelBell } from "../channels/ChannelBell";
import { ChannelDirectory } from "../channels/ChannelDirectory";
import { NavigationPersistenceNotice } from "../navigation/NavigationPersistenceNotice";
import { ProjectDiscoveryError } from "./ProjectDiscoveryError";
import { ProjectSection } from "./ProjectSection";
import { SidebarFooter } from "./SidebarFooter";
import { SidebarGroup } from "./SidebarGroup";
import { SidebarHeader } from "./SidebarHeader";
import { SidebarPanels } from "./SidebarPanels";
import { SidebarResizeHandle } from "./SidebarResizeHandle";
import { usePagedSidebar } from "./usePagedSidebar";
import { useSidebarBatching } from "./useSidebarBatching";
import { useSidebarRenderWidth } from "./useSidebarRenderWidth";

/**
 * 左侧栏容器（Codex 式常驻导航）：只做「取 store 数据 → 调纯函数派生 → 分发 props」，
 * 不碰持久化、不碰 IPC。宽度 240 ↔ 0 的过渡在 globals.css 的 .sidebar 段（push 式，内层固定 240
 * 所以过渡期间内容只被推走、不被横向挤压）。收起时整栏 `inert`：不接指针也不进 Tab 序。
 * 「每组 6 条 + 显示更多」与搜索临时展开的**内存态**在 `useSidebarBatching`（不持久化、不新增 IPC），
 * 本组件只负责把它和派生结果一起分发下去。宽度与开合动画不受分批影响。
 *
 * 宽度：store 里的 `sidebarWidth` 是**用户意图值**，这里用 `useSidebarRenderWidth` 派生出**渲染宽**
 * （容器宽不够时二次夹紧），写成 `--sidebar-render-width` 由 `.sidebar` 与 `.sidebar-inner` **共用**——
 * 内外层不同值的话，窄窗下内层右侧会被 overflow:hidden 硬裁掉功能控件（见 lib/sidebar-width.ts）。
 */
export function Sidebar() {
	const t = useT();
	const navigationReady = useNavigationPersistenceStatus((s) => s.read === "ready");
	const sidebarMode = useChannelNavigation((s) => s.sidebarMode);
	const content = useChannelNavigation((s) => s.content);
	const setSidebarMode = useChannelNavigation((s) => s.setSidebarMode);
	const [channelsAvailable, setChannelsAvailable] = useState(false);
	const onAvailability = useCallback((value: boolean) => setChannelsAvailable(value), []);
	const collapsed = useUiPreferencesStore((s) => s.sidebarCollapsed);
	const sidebarWidth = useUiPreferencesStore((s) => s.sidebarWidth);
	const [resizing, setResizing] = useState(false);
	const asideRef = useRef<HTMLElement>(null);
	const renderWidth = useSidebarRenderWidth(sidebarWidth, asideRef);
	const expandedGroups = useUiPreferencesStore((s) => s.expandedGroups);
	const expandedGroupsTouched = useUiPreferencesStore((s) => s.expandedGroupsTouched);
	const pinnedProjects = useUiPreferencesStore((s) => s.pinnedProjects);
	const pinnedSessions = useUiPreferencesStore((s) => s.pinnedSessions);
	const toggleProjectPin = useUiPreferencesStore((s) => s.toggleProjectPin);
	const search = useProjectsStore((s) => s.search);
	const addedProjects = useProjectsStore((s) => s.addedProjects);
	const removeProject = useProjectsStore((s) => s.removeProject);
	const backgroundSessionId = useSessionsStore((s) => s.activeSessionId);
	const schedulePage = useScheduledTasksStore((s) => s.destination?.page);
	const excludedSessions = useScheduledTasksStore((s) => s.ownedSessions);
	const activeSessionId =
		content === "conversation" && (!schedulePage || schedulePage === "chat") ? backgroundSessionId : null;
	// 默认展开组使用同一当前目录规则，不依赖外部seed的兼容镜像。
	const activeCwd = useSessionsStore(selectActiveCwd);

	const { data, verified, catalogs, environments, watchedEnvironments } = usePagedSidebar({
		addedProjects,
		activeCwd,
		pinnedSessions,
		pinnedProjects,
		expandedGroups,
		expandedGroupsTouched,
		excludedSessions,
	});
	const paging = { search, verified, pinnedSessions, excludedSessions };

	// 分批显示（每组 6 条 + 显示更多）与搜索临时展开：纯内存态，只在渲染时叠加到派生结果上。
	// 首次开合的起点由派生层给（当前会话所在组），组件不自己再算一遍。
	const batching = useSidebarBatching({ search, defaults: data.defaultExpandedKeys });
	const empty = data.dailies.length === 0 && data.projects.length === 0;
	// 首次项目发现失败时没有分组可承载重试，在项目区提供明确的环境入口，而非目录进度提示。
	const discoveryFallback =
		!search && !collapsed && sidebarMode === "sessions"
			? watchedEnvironments.map((environment) => {
					const key = environmentKey(environment);
					const catalog = catalogs[key];
					const hasProject = data.projects.some(
						(project) => environmentKey(environmentEntityRef(project.cwd).environment) === key,
					);
					const diagnostics = hasProject
						? catalog?.projects?.environmentDiagnostics
						: catalog?.projects?.diagnostics;
					const discoveryFailed =
						catalog?.error || (diagnostics?.errors ?? (!hasProject ? catalog?.projects?.errors : 0) ?? 0) > 0;
					if (!catalog || !discoveryFailed) return null;
					return (
						<ProjectDiscoveryError
							key={key}
							environment={environment}
							catalog={catalog}
							diagnostics={diagnostics}
						/>
					);
				})
			: null;

	// 左栏唯一滚动容器的边界淡出（底部下沿淡出，原来这里是一条 1px 实线）
	const sidebarScrollRef = useRef<HTMLDivElement>(null);
	useEdgeFade(sidebarScrollRef);

	return (
		<aside
			ref={asideRef}
			className={`sidebar fade-rule-v ${collapsed ? "is-collapsed" : ""} ${resizing ? "is-resizing" : ""}`}
			style={{ "--sidebar-render-width": `${renderWidth}px` } as CSSProperties}
			aria-label={t("sidebar.title")}
			inert={collapsed}
		>
			{/* 折叠态不渲染把手：宽度已归 0，它会被裁看不见，还会多一个 Tab 序 */}
			{!collapsed && <SidebarResizeHandle value={renderWidth} onResizingChange={setResizing} />}
			<div className="sidebar-inner">
				<SidebarPanels
					mode={sidebarMode}
					collapsed={collapsed}
					sessions={
						<>
							<div data-sidebar-primary-actions="" className="flex shrink-0 flex-col gap-1">
								<SidebarHeader />
								{channelsAvailable && (
									<button
										type="button"
										className="mx-2 flex h-[34px] items-center gap-2 rounded-lg px-1.5 text-left text-ui-14 font-medium text-ink-2 hover:bg-hover"
										onClick={() => setSidebarMode("channels")}
									>
										<ChannelBell />
										<span>{t("channels.entry")}</span>
									</button>
								)}
							</div>
							{/* 左栏唯一的外层滚动容器：验收脚本用 `data-sidebar-scroll-root` 定位它（纯属性，无视觉影响） */}
							<div
								ref={sidebarScrollRef}
								data-sidebar-scroll-root=""
								style={{ "--edge-fade-size": "16px" } as CSSProperties}
								className="edge-fade min-h-0 flex-1 overflow-x-hidden overflow-y-auto px-2 pt-1 pb-4 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
							>
								<NavigationPersistenceNotice />
								{navigationReady &&
									data.dailies.map((group) => (
										<SidebarGroup
											key={group.key}
											group={group}
											activeSessionId={activeSessionId}
											batching={batching}
											paging={paging}
										/>
									))}
								{navigationReady && (
									<ProjectSection
										projects={data.projects}
										discoveryFallback={discoveryFallback}
										activeSessionId={activeSessionId}
										batching={batching}
										paging={paging}
										onTogglePin={toggleProjectPin}
										activeCwd={activeCwd}
										visible={!collapsed}
										onRemoveProject={async (cwd) => {
											if (await removeProject(cwd)) batching.forget(cwd);
										}}
									/>
								)}
								{navigationReady &&
									empty &&
									environments.every(
										(environment) => catalogs[environmentKey(environment)]?.projects?.complete,
									) && (
										<p className="px-1.5 py-6 text-center text-ui-12 text-ink-faint">
											{search ? t("sidebar.searchEmpty") : t("sidebar.noSessions")}
										</p>
									)}
							</div>
							<SidebarFooter />
						</>
					}
					channels={<ChannelDirectory onAvailability={onAvailability} />}
				/>
			</div>
		</aside>
	);
}
