import { SCHEDULE_ISSUES, type ScheduledPlan, scheduleIssue } from "@percho/shared";
import type { Translate } from "../i18n";

export function scheduleDiagnostic(t: Translate, message?: string) {
	if (!message) return;
	// IPC errors may include Electron's channel prefix.
	const code = message.replace(
		/^(?:Error: )?(?:Error invoking remote method '(?:schedule:command|session:queueAction)': (?:Error: )?)?SCHEDULE:/,
		"SCHEDULE:",
	);
	const key = SCHEDULE_ISSUES.find((key) => code === scheduleIssue(key));
	return key ? t(`scheduledTasks.${key}`) : message;
}

export function formatScheduledTime(at: number, zone: string, language: string) {
	return new Intl.DateTimeFormat(language, {
		timeZone: zone,
		dateStyle: "medium",
		timeStyle: "short",
	}).format(at);
}

export function scheduledPlanName(t: Translate, plan: ScheduledPlan) {
	return plan.mode === "memory" ? t("memory.daily") : plan.name;
}
