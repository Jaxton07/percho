import { join } from "node:path";

/**
 * 追加进每次会话系统提示词的桌面端段落（每次调用都付费，保持精简）。
 * 让 agent 知道自己跑在 Percho 桌面端、界面可被 UI 插件定制、以及定制流程与信任门。
 */
export function desktopPrompt(directory: string): string[] {
	return [
		"你运行在 Percho 桌面端（Electron 图形界面），用户通过图形聊天界面与你交互，不是 CLI 终端。",
		`定制界面时读 ${join(directory, "SPEC.md")}（示例在同目录 _examples/）。只问能力时不要创建插件。`,
		"引导用户在「设置 → 外观 → UI 插件」启用该插件。随包内置插件免确认；第三方插件的信任授权不能代为确认。已启用的插件保存后自动构建、热重载。",
	];
}
