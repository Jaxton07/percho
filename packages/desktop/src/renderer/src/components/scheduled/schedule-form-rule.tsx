import { type ScheduleRule, scheduleTimes } from "@percho/shared";
import type { ReactNode } from "react";
import { useI18nStore, useT } from "../../i18n";
import { DatePicker } from "./DatePicker";
import { ScheduleSelect, TimePicker } from "./schedule-form-pickers";

const WORKDAYS = [1, 2, 3, 4, 5];
const DAYS = [...WORKDAYS, 6, 0];
const TYPES = ["once", "delay", "interval", "daily", "weekly", "monthly", "custom"] as const;
const ZONES = Intl.supportedValuesOf("timeZone");

export interface RuleInputs {
	type: (typeof TYPES)[number];
	date?: string;
	time: string;
	amount: string;
	unit: "minutes" | "hours";
	days: number[];
	monthDay: number;
	syntax: "cron" | "rrule";
	cron: string;
	rrule: string;
}

export function initRule(rule?: ScheduleRule): RuleInputs {
	const inputs: RuleInputs = {
		type: "daily",
		time: "09:00",
		amount: "15",
		unit: "minutes",
		days: WORKDAYS,
		monthDay: 1,
		syntax: "cron",
		cron: "",
		rrule: "",
	};
	if (!rule) return inputs;
	switch (rule.type) {
		case "once":
			return { ...inputs, type: rule.type, date: rule.date, time: rule.time };
		case "delay":
		case "interval":
			return rule.minutes % 60 === 0
				? { ...inputs, type: rule.type, amount: String(rule.minutes / 60), unit: "hours" }
				: { ...inputs, type: rule.type, amount: String(rule.minutes) };
		case "daily":
			return { ...inputs, type: rule.type, time: rule.time };
		case "weekly":
			return { ...inputs, type: rule.type, time: rule.time, days: rule.days };
		case "monthly":
			return { ...inputs, type: rule.type, time: rule.time, monthDay: rule.monthDay };
		case "cron":
		case "rrule":
			return { ...inputs, type: "custom", syntax: rule.type, [rule.type]: rule.expression };
	}
}

function civilDate(now: number, zone: string) {
	try {
		return new Intl.DateTimeFormat("sv-SE", { timeZone: zone }).format(now);
	} catch {
		return new Intl.DateTimeFormat("sv-SE").format(now);
	}
}

export function buildRule(inputs: RuleInputs, now: number, timeZone: string): ScheduleRule {
	switch (inputs.type) {
		case "once":
			return { type: inputs.type, date: inputs.date ?? civilDate(now, timeZone), time: inputs.time };
		case "delay":
		case "interval":
			return {
				type: inputs.type,
				minutes: /^\d+$/.test(inputs.amount)
					? Number(inputs.amount) * (inputs.unit === "hours" ? 60 : 1)
					: NaN,
			};
		case "daily":
			return { type: inputs.type, time: inputs.time };
		case "weekly":
			return { type: inputs.type, days: inputs.days, time: inputs.time };
		case "monthly":
			return { type: inputs.type, monthDay: inputs.monthDay, time: inputs.time };
		case "custom":
			return { type: inputs.syntax, expression: inputs[inputs.syntax].trim() };
	}
}

function sameRule(a: ScheduleRule, b: ScheduleRule): boolean {
	const entries = (rule: ScheduleRule) =>
		JSON.stringify(Object.entries(rule).sort(([left], [right]) => left.localeCompare(right)));
	return entries(a) === entries(b);
}

export function previewRule(
	rule: ScheduleRule,
	timeZone: string,
	now: number,
	previous?: { rule: ScheduleRule; anchorAt: number; timeZone: string; status: string },
): { times: number[]; error?: never } | { times?: never; error: "zoneInvalid" | "timeInvalid" | "noTime" } {
	try {
		if (!timeZone || /^[+-]/.test(timeZone)) return { error: "zoneInvalid" } as const;
		new Intl.DateTimeFormat("en", { timeZone });
	} catch {
		return { error: "zoneInvalid" } as const;
	}
	try {
		const unchanged = previous && sameRule(rule, previous.rule);
		const times = scheduleTimes(rule, timeZone, now, unchanged ? previous.anchorAt : now, 3);
		if (
			times.length > 0 ||
			(previous && previous.status !== "active" && unchanged && previous.timeZone === timeZone)
		)
			return { times } as const;
		return { error: "noTime" } as const;
	} catch {
		return { error: "timeInvalid" } as const;
	}
}

export function useRuleCopy() {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const dates = new Intl.DateTimeFormat(language, { timeZone: "UTC", weekday: "short" });
	const weekday = (day: number) => dates.format(Date.UTC(2026, 0, 4 + day));
	const isWorkweek = (days: number[]) =>
		days.length === WORKDAYS.length && WORKDAYS.every((day) => days.includes(day));
	const repeat = (rule: ScheduleRule) => {
		if (rule.type === "weekly" && isWorkweek(rule.days)) return t("scheduleForm.weekdays");
		return t(`scheduleForm.${rule.type}`);
	};
	const timing = (rule: ScheduleRule) => {
		switch (rule.type) {
			case "once":
				return `${rule.date} ${rule.time}`;
			case "delay":
				return Number.isFinite(rule.minutes) ? t("scheduleForm.afterValue", rule) : "—";
			case "interval":
				return Number.isFinite(rule.minutes) ? t("scheduleForm.everyValue", rule) : "—";
			case "weekly":
				return `${rule.days.map(weekday).join(", ")} · ${rule.time}`;
			case "monthly":
				return t("scheduleForm.monthValue", { day: rule.monthDay, time: rule.time });
			case "daily":
				return rule.time;
			case "cron":
			case "rrule":
				return rule.expression || "—";
		}
	};
	const reviewTiming = (rule: ScheduleRule, hasNext: boolean) => {
		if (rule.type === "once" && hasNext) return repeat(rule); // The exact time is already shown under Next run.
		if (rule.type === "weekly" && isWorkweek(rule.days))
			return t("scheduleForm.workdayTiming", { time: rule.time });
		return `${repeat(rule)} · ${timing(rule)}`;
	};
	const formatTime = (epoch: number, timeZone: string) =>
		new Intl.DateTimeFormat(language, {
			timeZone,
			year: "numeric",
			month: "short",
			day: "numeric",
			weekday: "short",
			hour: "2-digit",
			minute: "2-digit",
			hourCycle: "h23",
		}).format(epoch);
	const offset = (epoch: number, timeZone: string) =>
		new Intl.DateTimeFormat("en", { timeZone, timeZoneName: "longOffset" })
			.formatToParts(epoch)
			.find(({ type }) => type === "timeZoneName")
			?.value.replace("GMT", "UTC");
	return { repeat, timing, reviewTiming, formatTime, offset, weekday };
}

function Field({ label, children }: { label: string; children: ReactNode }) {
	return (
		<div className="sf-field">
			<span>{label}</span>
			{children}
		</div>
	);
}

export function RepeatFields({
	inputs,
	change,
}: {
	inputs: RuleInputs;
	change: (value: Partial<RuleInputs>) => void;
}) {
	const t = useT();
	const { weekday } = useRuleCopy();
	return (
		<div className="sf-row">
			<ScheduleSelect
				row
				label={t("scheduleForm.repeat")}
				value={inputs.type}
				options={TYPES.map((value) => ({ value, label: t(`scheduleForm.${value}`) }))}
				onChange={(type) => change({ type: type as RuleInputs["type"] })}
			/>
			{inputs.type === "weekly" && (
				<div className="sf-row-panel" data-sf-field="repeat">
					<fieldset className="sf-weekdays">
						<legend>{t("scheduleForm.weekdays")}</legend>
						<div>
							{DAYS.map((day) => (
								<label key={day}>
									<input
										aria-label={weekday(day)}
										type="checkbox"
										checked={inputs.days.includes(day)}
										onChange={(event) =>
											change({
												days: event.currentTarget.checked
													? [...inputs.days, day].sort((a, b) => a - b)
													: inputs.days.filter((value) => value !== day),
											})
										}
									/>
									<span>{weekday(day)}</span>
								</label>
							))}
							<button type="button" className="sf-text-button" onClick={() => change({ days: WORKDAYS })}>
								{t("scheduleForm.selectWeekdays")}
							</button>
						</div>
					</fieldset>
				</div>
			)}
		</div>
	);
}

export function TimeFields({
	inputs,
	change,
	now,
	timeZone,
	onZoneChange,
	preview,
}: {
	inputs: RuleInputs;
	change: (value: Partial<RuleInputs>) => void;
	now: number;
	timeZone: string;
	onZoneChange: (zone: string) => void;
	preview: ReturnType<typeof previewRule>;
}) {
	const t = useT();
	const { formatTime, offset } = useRuleCopy();
	const { type } = inputs;
	const absolute = type === "once" || type === "daily" || type === "weekly" || type === "monthly";
	const zoneLabel = t("scheduleForm.zone");
	const zoneOptions = [...new Set([timeZone, "UTC", ...ZONES])]
		.filter(Boolean)
		.map((value) => ({ value, label: value }));
	const [next, ...later] = preview.times ?? [];
	return (
		<>
			<div className="sf-fields" data-sf-field="time">
				{type === "once" && (
					<Field label={t("scheduleForm.date")}>
						<DatePicker
							value={inputs.date ?? civilDate(now, timeZone)}
							onChange={(date) => change({ date })}
							placeholder={t("scheduleForm.date")}
						/>
					</Field>
				)}
				{type === "monthly" && (
					<Field label={t("scheduleForm.dayOfMonth")}>
						<ScheduleSelect
							label={t("scheduleForm.dayOfMonth")}
							value={String(inputs.monthDay)}
							options={Array.from({ length: 31 }, (_, i) => ({ value: String(i + 1), label: String(i + 1) }))}
							onChange={(value) => change({ monthDay: Number(value) })}
						/>
					</Field>
				)}
				{absolute && (
					<Field label={t("scheduleForm.time")}>
						<TimePicker value={inputs.time} onChange={(time) => change({ time })} />
					</Field>
				)}
				{(type === "delay" || type === "interval") && (
					<>
						<Field label={t(type === "interval" ? "scheduleForm.every" : "scheduleForm.after")}>
							<input
								inputMode="numeric"
								aria-label={t(type === "interval" ? "scheduleForm.every" : "scheduleForm.after")}
								value={inputs.amount}
								onChange={(event) => change({ amount: event.currentTarget.value })}
							/>
						</Field>
						<Field label={t("scheduleForm.unit")}>
							<ScheduleSelect
								label={t("scheduleForm.unit")}
								value={inputs.unit}
								options={(["minutes", "hours"] as const).map((value) => ({
									value,
									label: t(`scheduleForm.${value}`),
								}))}
								onChange={(value) => change({ unit: value as RuleInputs["unit"] })}
							/>
						</Field>
					</>
				)}
				{type === "custom" && (
					<>
						<Field label={t("scheduleForm.format")}>
							<ScheduleSelect
								label={t("scheduleForm.format")}
								value={inputs.syntax}
								options={(["cron", "rrule"] as const).map((value) => ({
									value,
									label: t(`scheduleForm.${value}`),
								}))}
								onChange={(value) => change({ syntax: value as RuleInputs["syntax"] })}
							/>
						</Field>
						<div className="sf-span-two">
							<Field label={t("scheduleForm.expression")}>
								<input
									aria-label={t("scheduleForm.expression")}
									spellCheck={false}
									autoComplete="off"
									placeholder={inputs.syntax === "cron" ? "0 9 * * 1-5" : "FREQ=DAILY;BYHOUR=9;BYMINUTE=0"}
									value={inputs[inputs.syntax]}
									onChange={(event) => change({ [inputs.syntax]: event.currentTarget.value })}
								/>
							</Field>
						</div>
					</>
				)}
				<div
					className={type === "daily" || type === "weekly" ? undefined : "sf-span-two"}
					data-sf-field="zone"
				>
					<Field label={zoneLabel}>
						<ScheduleSelect
							label={zoneLabel}
							value={timeZone}
							options={zoneOptions}
							onChange={onZoneChange}
							searchable={t("scheduleForm.zonePlaceholder")}
							placeholder={t("scheduleForm.zonePlaceholder")}
						/>
					</Field>
				</div>
			</div>
			{type === "interval" && <p className="sf-hint">{t("scheduleForm.intervalHint")}</p>}
			{type === "delay" && <p className="sf-hint">{t("scheduleForm.delayHint")}</p>}
			{type === "monthly" && <p className="sf-hint">{t("scheduleForm.monthHint")}</p>}
			{type === "custom" && (
				<p className="sf-hint">
					{t(inputs.syntax === "cron" ? "scheduleForm.cronHint" : "scheduleForm.rruleHint")}
				</p>
			)}
			<div className="sf-preview" aria-live="polite">
				<h3>{t("scheduleForm.next")}</h3>
				{preview.error ? (
					<p className="sf-invalid">{t(`scheduleForm.${preview.error}`)}</p>
				) : next === undefined ? (
					<p className="sf-hint">{t("scheduleForm.heldTime")}</p>
				) : (
					<>
						<strong className="text-ui-16">{formatTime(next, timeZone)}</strong>
						<p className="sf-hint">
							{timeZone} · {offset(next, timeZone)}
						</p>
						{later.length > 0 && (
							<details className="sf-later">
								<summary>{t("scheduleForm.later")}</summary>
								<ol>
									{later.map((at) => (
										<li key={at}>
											{formatTime(at, timeZone)} · {offset(at, timeZone)}
										</li>
									))}
								</ol>
								{type !== "interval" && <p className="sf-hint">{t("scheduleForm.dst")}</p>}
							</details>
						)}
					</>
				)}
			</div>
		</>
	);
}
