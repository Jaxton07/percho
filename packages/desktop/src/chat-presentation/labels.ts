import {
	audioTime,
	parseMcpToolName,
	type ScheduleToolAction,
	type ScheduleToolStatus,
	type SummarySegment,
	scheduleToolAction,
	type UIToolCall,
} from "@percho/shared";
import { type ChatTranslate, zhChat } from "./messages";

export function toolNameKey(name: string) {
	if (Object.hasOwn(zhChat.tool.names, name))
		return `tool.names.${name as keyof typeof zhChat.tool.names}` as const;
}

export function displayName(name: string, t: ChatTranslate): string {
	const mcp = parseMcpToolName(name);
	if (mcp) return `${mcp.server} › ${mcp.tool}`;
	const key = toolNameKey(name);
	return key ? t(key) : name;
}

export function scheduleToolLabel(
	t: ChatTranslate,
	action: ScheduleToolAction | undefined,
	running: boolean,
	status?: ScheduleToolStatus,
): string {
	const key = action ?? "generic";
	if (running) return t(`tool.schedule.running.${key}`);
	const label = action ? t(`tool.schedule.action.${action}`) : t("tool.names.schedule");
	return status && status !== "read" ? `${label} · ${t(`tool.schedule.result.${status}`)}` : label;
}

export function audioSummary(audio: { name: string; duration: number }) {
	return `${audio.name} · ${audioTime(audio.duration)}`;
}

export function toolCardLabel(tool: UIToolCall, t: ChatTranslate): string {
	if (tool.readAudio) return t("message.readAudio");
	return tool.name === "schedule"
		? scheduleToolLabel(
				t,
				scheduleToolAction(tool.args),
				tool.state === "running",
				tool.scheduleStatus ?? (tool.state === "error" ? "error" : undefined),
			)
		: displayName(tool.name, t);
}

/** en 复数单位（zh 模板不含 {unit} 占位，参数传入即被忽略） */
const pluralUnit = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** 汇总段文案：已知类目走 i18n 模板；**MCP 段按 server 归并**（`blender ×3`，工具名留展开明细）；
 *  other 的内置工具名走翻译，第三方工具保留原名 */
export function summaryLabel(t: ChatTranslate, seg: SummarySegment): string {
	switch (seg.category) {
		case "audio":
			return seg.audio
				? `${t("message.readAudio")} ${audioSummary(seg.audio)}`
				: t("message.summaryReadAudio", { n: seg.count });
		case "read":
			return t("message.summaryRead", { n: seg.count, unit: pluralUnit(seg.count, "file", "files") });
		case "edit":
			return t("message.summaryEdit", { n: seg.count, unit: pluralUnit(seg.count, "file", "files") });
		case "explore":
			return t("message.summaryExplore", { n: seg.count, unit: pluralUnit(seg.count, "time", "times") });
		case "search":
			return t("message.summarySearch", { n: seg.count, unit: pluralUnit(seg.count, "time", "times") });
		case "bash":
			return t("message.summaryBash", { n: seg.count, unit: pluralUnit(seg.count, "command", "commands") });
		case "mcp":
			// 服务器名原样呈现（不走 displayName：server 名可能与内置工具同名，会被翻译串味）
			return `${seg.server ?? seg.name} ×${seg.count}`;
		case "subagent":
			return t("message.summarySubagents", {
				n: seg.count,
				unit: pluralUnit(seg.count, "subagent", "subagents"),
			});
		default:
			return `${seg.schedule ? scheduleToolLabel(t, seg.schedule.action, false, seg.schedule.status) : displayName(seg.name, t)} ×${seg.count}`;
	}
}
