import { ClockIcon, ComposeIcon } from "@icons";
import { useT } from "../../i18n";
import { COMPOSER_FOCUS_EVENT } from "../../stores/drafts";
import { openScheduledPlans, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";

/**
 * 左栏固定头区：新会话入口。会话搜索位于顶栏独立浮层。它位于会话列表滚动容器之外，因此列表滚动时始终常驻。
 * 顶部入口与顶栏「＋」同语义：从真实会话进入时复用当前项目/模型等配置；已在 draft 页则原样保留。
 */
export function SidebarHeader() {
	const t = useT();
	const activateNewSessionDraft = useSessionsStore((s) => s.activateNewSessionDraft);
	const scheduleSelected = useScheduledTasksStore((s) => s.destination !== null);

	const openNewSession = () => {
		activateNewSessionDraft();
		// 等新会话页 Composer 挂载后再聚焦；同步派发会被刚卸载的真实会话 Composer 接走。
		requestAnimationFrame(() => window.dispatchEvent(new CustomEvent(COMPOSER_FOCUS_EVENT)));
	};

	return (
		<div className="flex shrink-0 flex-col gap-1 px-2 pt-2.5">
			<button
				type="button"
				className="flex h-[34px] w-full items-center gap-2 rounded-lg px-1.5 text-ui-14 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink"
				onClick={openNewSession}
			>
				<ComposeIcon size={16} className="shrink-0" />
				<span>{t("sidebar.newSession")}</span>
			</button>
			<button
				type="button"
				className={`flex h-[34px] w-full items-center gap-2 rounded-lg px-1.5 text-ui-14 font-medium text-ink-2 transition-colors hover:bg-hover hover:text-ink ${scheduleSelected ? "bg-hover text-ink" : ""}`}
				aria-current={scheduleSelected ? "page" : undefined}
				onClick={openScheduledPlans}
			>
				<ClockIcon size={16} className="shrink-0" />
				<span>{t("scheduledTasks.title")}</span>
			</button>
		</div>
	);
}
