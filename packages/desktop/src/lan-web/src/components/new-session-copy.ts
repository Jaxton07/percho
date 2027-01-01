const en = {
	newSession: "New session",
	project: "Project for new session",
	choose: "Choose a project",
	noProjects: "No projects are available for new sessions.",
	missing: "This project is no longer available. Your draft has been kept.",
	trust: "Trust this project on the desktop before sending.",
	sending: "Sending the first message…",
};
const zh: Record<keyof typeof en, string> = {
	newSession: "新会话",
	project: "新会话项目",
	choose: "选择项目",
	noProjects: "没有可用于新建会话的项目。",
	missing: "此项目已不可用，草稿已保留。",
	trust: "请先在桌面端信任此项目，再发送消息。",
	sending: "正在发送第一条消息…",
};

export function newSessionText(key: keyof typeof en) {
	return (navigator.language.toLowerCase().startsWith("zh") ? zh : en)[key];
}
