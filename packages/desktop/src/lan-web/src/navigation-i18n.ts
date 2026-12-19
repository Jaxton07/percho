import type { LanNavigationProject } from "@percho/shared";

const en = {
	daily: "Daily chat",
	projects: "Projects",
	loading: "Loading…",
	unavailable: "Couldn’t load the list.",
	retry: "Retry",
	more: "Load more",
	empty: "No conversations yet",
	working: "Working",
	approval: "Waiting for approval",
};
const zh: Record<keyof typeof en, string> = {
	daily: "日常聊天",
	projects: "项目",
	loading: "正在加载…",
	unavailable: "无法加载列表。",
	retry: "重试",
	more: "加载更多",
	empty: "还没有会话",
	working: "工作中",
	approval: "等待审批",
};
export function navText(key: keyof typeof en) {
	return (navigator.language.startsWith("zh") ? zh : en)[key];
}
export function lanProjectName(project: LanNavigationProject) {
	if (project.kind === "daily") return navText("daily");
	return project.ordinal ? `${project.name} (${project.ordinal})` : project.name;
}
