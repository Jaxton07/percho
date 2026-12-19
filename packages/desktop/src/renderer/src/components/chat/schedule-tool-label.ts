import type { ScheduleToolAction, ScheduleToolStatus } from "@percho/shared";
import type { Translate } from "../../i18n";

export function scheduleToolLabel(
	t: Translate,
	action: ScheduleToolAction | undefined,
	running: boolean,
	status?: ScheduleToolStatus,
): string {
	const key = action ?? "generic";
	if (running) return t(`tool.schedule.running.${key}`);
	const label = action ? t(`tool.schedule.action.${action}`) : t("tool.names.schedule");
	return status && status !== "read" ? `${label} · ${t(`tool.schedule.result.${status}`)}` : label;
}
