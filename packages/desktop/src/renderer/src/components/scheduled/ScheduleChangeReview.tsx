import type { ScheduleProposal } from "@percho/shared";
import { type MessageKey, useT } from "../../i18n";
import { scheduledPlanName } from "../../lib/scheduled-display";
import { ClockIcon } from "../icons";
import { useRuleCopy } from "./schedule-form-rule";

const changeCopy = {
	update: { action: "scheduledTasks.edit", impact: "scheduleForm.updateImpact" },
	pause: { action: "scheduledTasks.pause", impact: "scheduleForm.pauseImpact" },
	resume: { action: "scheduledTasks.resume", impact: "scheduleForm.resumeImpact" },
	end: { action: "scheduledTasks.end", impact: "scheduledTasks.stopFuture" },
} as const satisfies Record<string, { action: MessageKey; impact: MessageKey }>;

export function ScheduleChangeReview({
	change: { before, intent, previewNextAt },
	draft,
}: {
	change: NonNullable<ScheduleProposal["change"]>;
	draft: ScheduleProposal["draft"];
}) {
	const t = useT();
	const { reviewTiming, formatTime } = useRuleCopy();
	const copy = changeCopy[intent.action];
	const showNext = (intent.action === "update" || intent.action === "resume") && previewNextAt !== undefined;
	const reportingChanged = Boolean(draft.requireResult) !== Boolean(before.requireResult);
	const differences: { label: MessageKey; previous: string; proposed: string }[] = [];
	if (intent.action === "update") {
		const { patch } = intent;
		if (reportingChanged)
			differences.push({
				label: "scheduleForm.resultReporting",
				previous: t(before.requireResult ? "scheduleForm.resultRequired" : "scheduleForm.resultNotRequired"),
				proposed: t(draft.requireResult ? "scheduleForm.resultRequired" : "scheduleForm.resultNotRequired"),
			});
		if (patch.name !== undefined && draft.name !== before.name)
			differences.push({
				label: "scheduleForm.name",
				previous: before.name,
				proposed: draft.name || t("scheduleForm.autoName"),
			});
		if (patch.prompt !== undefined && draft.prompt !== before.prompt)
			differences.push({ label: "scheduleForm.prompt", previous: before.prompt, proposed: draft.prompt });
		if (patch.rule !== undefined)
			differences.push({
				label: "scheduleForm.timing",
				previous: reviewTiming(before.rule, false),
				proposed: reviewTiming(draft.rule, false),
			});
		if (patch.timeZone !== undefined && draft.timeZone !== before.timeZone)
			differences.push({ label: "scheduleForm.zone", previous: before.timeZone, proposed: draft.timeZone });
	} else {
		const status = { pause: "paused", resume: "resumeStatus", end: "ended" } as const;
		differences.push({
			label: "scheduleForm.taskStatus",
			previous: t(`scheduledTasks.${before.status}`),
			proposed: t(`scheduledTasks.${status[intent.action]}`),
		});
	}

	return (
		<article className="sf-receipt" aria-label={t("scheduleForm.changeProposal")}>
			<div className="sf-receipt-head">
				<div className="sf-mark">
					<ClockIcon size={16} />
				</div>
				<div>
					<p className="sf-hint text-ui-12">{t(copy.action)}</p>
					<h3 className="text-ui-16">{scheduledPlanName(t, before)}</h3>
				</div>
			</div>
			<dl className="sf-summary-grid sf-change-target">
				<div>
					<dt>{t("scheduleForm.project")}</dt>
					<dd>{before.cwd}</dd>
				</div>
				<div>
					<dt>{t("scheduleForm.currentTiming")}</dt>
					<dd>
						{reviewTiming(before.rule, false)} · {before.timeZone}
					</dd>
				</div>
			</dl>
			{differences.length > 0 ? (
				<dl className="sf-change-differences">
					{differences.map(({ label, previous, proposed }) => (
						<div key={label}>
							<dt>{t(label)}</dt>
							<dd>
								<small>{t("scheduleForm.beforeChange")}</small>
								<p>{previous}</p>
							</dd>
							<dd>
								<small>{t("scheduleForm.afterChange")}</small>
								<p>{proposed}</p>
							</dd>
						</div>
					))}
				</dl>
			) : (
				<p className="sf-hint sf-change-target">{t("scheduleForm.noVisibleChanges")}</p>
			)}
			{reportingChanged && draft.requireResult && (
				<p className="sf-change-impact">{t("scheduleForm.resultReportingNote")}</p>
			)}
			{showNext && (
				<p className="sf-change-impact">
					<strong>{t("scheduleForm.previewNext")}</strong>{" "}
					{previewNextAt === null
						? t("scheduledTasks.enabledNoNext")
						: `${formatTime(previewNextAt, draft.timeZone)} · ${draft.timeZone}`}
				</p>
			)}
			<p className="sf-change-impact">
				<strong>{t("scheduleForm.changeImpact")}</strong> {t(copy.impact)}
			</p>
		</article>
	);
}
