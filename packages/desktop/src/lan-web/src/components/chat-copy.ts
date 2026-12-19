const zh = {
	latest: "回到最新",
	thinking: "正在思考",
	inspect: "正在查看相关内容",
	edit: "正在编辑文件",
	command: "正在执行命令",
	web: "正在查看网页",
	subagent: "正在委派任务",
};

export const chatCopy: Record<keyof typeof zh, string> = navigator.language.toLowerCase().startsWith("zh")
	? zh
	: {
			latest: "Back to latest",
			thinking: "Thinking",
			inspect: "Inspecting relevant content",
			edit: "Editing files",
			command: "Running a command",
			web: "Reading web content",
			subagent: "Delegating work",
		};
