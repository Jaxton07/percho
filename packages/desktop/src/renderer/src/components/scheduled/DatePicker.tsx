import { type KeyboardEvent, useLayoutEffect, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { Picker } from "./schedule-form-pickers";

const DAY = 86_400_000;
const dateOf = (date: string) => Date.parse(`${date}T00:00:00Z`);
const iso = (day: number) => new Date(day).toISOString().slice(0, 10);
const isDate = (date: string) =>
	/^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(dateOf(date)) && iso(dateOf(date)) === date;
const monthStart = (day: number) => {
	const date = new Date(day);
	date.setUTCDate(1);
	return date.getTime();
};
const shiftMonth = (day: number, amount: number) => {
	const date = new Date(monthStart(day));
	date.setUTCMonth(date.getUTCMonth() + amount);
	return date.getTime();
};

function Calendar({
	value,
	allowed,
	today,
	onChange,
}: {
	value: string;
	allowed?: string[];
	today: string;
	onChange: (date: string) => void;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const initial = dateOf(isDate(value) ? value : today);
	const [month, setMonth] = useState(() => monthStart(initial));
	const [active, setActive] = useState(initial);
	const panel = useRef<HTMLDivElement>(null);
	const focusDate = useRef(false);
	const limits = allowed?.reduce<[string, string]>(
		([min, max], date) => [!min || date < min ? date : min, date > max ? date : max],
		["", ""],
	);
	const minMonth = limits?.[0] ? monthStart(dateOf(limits[0])) : -Infinity;
	const maxMonth = limits?.[1] ? monthStart(dateOf(limits[1])) : Infinity;
	const weekdays = new Intl.DateTimeFormat(language, { weekday: "short", timeZone: "UTC" });
	const monthFormat = new Intl.DateTimeFormat(language, { month: "long", year: "numeric", timeZone: "UTC" });
	const fullFormat = new Intl.DateTimeFormat(language, { dateStyle: "full", timeZone: "UTC" });
	const firstWeekDay = language === "zh" ? 1 : 0;
	const gridStart = month - ((new Date(month).getUTCDay() - firstWeekDay + 7) % 7) * DAY;
	const valid = allowed ? new Set(allowed) : undefined;

	useLayoutEffect(() => {
		if (focusDate.current) {
			panel.current
				?.querySelector<HTMLButtonElement>(`[data-day='${active}']`)
				?.focus({ preventScroll: true });
			focusDate.current = false;
		}
	}, [active]);

	function navigate(next: number, focus = false) {
		const nextMonth = monthStart(next);
		if (
			nextMonth < minMonth ||
			nextMonth > maxMonth ||
			nextMonth < dateOf("0001-01-01") ||
			nextMonth > dateOf("9999-12-01")
		)
			return;
		focusDate.current = focus;
		setActive(next);
		setMonth(nextMonth);
	}

	function onDayKey(event: KeyboardEvent, day: number) {
		const weekday = (new Date(day).getUTCDay() - firstWeekDay + 7) % 7;
		const delta = {
			ArrowLeft: -1,
			ArrowRight: 1,
			ArrowUp: -7,
			ArrowDown: 7,
			Home: -weekday,
			End: 6 - weekday,
		}[event.key];
		if (delta === undefined && event.key !== "PageUp" && event.key !== "PageDown") return;
		event.preventDefault();
		if (delta !== undefined) navigate(day + delta * DAY, true);
		else navigate(shiftMonth(day, (event.key === "PageUp" ? -1 : 1) * (event.shiftKey ? 12 : 1)), true);
	}

	const nav = (delta: number, glyph: string, label: string) => {
		const target = shiftMonth(month, delta);
		return (
			<button
				className="sf-pick-nav text-ui-16"
				type="button"
				aria-label={label}
				disabled={target < minMonth || target > maxMonth}
				onClick={() => navigate(target)}
			>
				{glyph}
			</button>
		);
	};

	return (
		<div ref={panel}>
			<div className="sf-pick-month-nav">
				{nav(-12, "«", t("scheduleForm.previousYear"))}
				{nav(-1, "‹", t("scheduleForm.previousMonth"))}
				<div aria-live="polite">{monthFormat.format(month)}</div>
				{nav(1, "›", t("scheduleForm.nextMonth"))}
				{nav(12, "»", t("scheduleForm.nextYear"))}
			</div>
			{/* biome-ignore lint/a11y/noNoninteractiveElementToInteractiveRole: APG date pickers use a table-based grid with roving focus on the day buttons. */}
			<table role="grid" aria-label={monthFormat.format(month)} className="sf-pick-grid">
				<thead>
					<tr>
						{Array.from({ length: 7 }, (_, i) =>
							weekdays.format(Date.UTC(2026, 0, 4 + firstWeekDay + i)),
						).map((day) => (
							<th scope="col" key={day}>
								{day}
							</th>
						))}
					</tr>
				</thead>
				<tbody>
					{Array.from({ length: 6 }, (_, week) => gridStart + week * 7 * DAY).map((weekStart) => (
						<tr key={weekStart}>
							{Array.from({ length: 7 }, (_, i) => {
								const day = weekStart + i * DAY;
								const date = iso(day);
								const canSelect = !valid || valid.has(date);
								return (
									// biome-ignore lint/a11y/useAriaPropsSupportedByRole: A td in a table with role=grid has the implicit role gridcell.
									<td aria-selected={date === value} key={day}>
										<button
											type="button"
											className="sf-pick-day"
											aria-label={fullFormat.format(day)}
											aria-current={date === today ? "date" : undefined}
											aria-disabled={!canSelect || undefined}
											data-adjacent={monthStart(day) !== month || undefined}
											data-day={day}
											data-picker-focus={day === active ? "" : undefined}
											tabIndex={day === active ? 0 : -1}
											onClick={() => {
												if (canSelect) onChange(date);
											}}
											onKeyDown={(event) => onDayKey(event, day)}
										>
											{new Date(day).getUTCDate()}
										</button>
									</td>
								);
							})}
						</tr>
					))}
				</tbody>
			</table>
			{allowed && (
				<div className="sf-pick-footer">
					<button type="button" className="sf-pick-clear" disabled={!value} onClick={() => onChange("")}>
						{t("scheduleForm.clearDate")}
					</button>
				</div>
			)}
		</div>
	);
}

export function DatePicker({
	value,
	onChange,
	allowed,
	placeholder,
}: {
	value: string;
	onChange: (value: string) => void;
	allowed?: string[];
	placeholder?: string;
}) {
	const t = useT();
	const language = useI18nStore((s) => s.language);
	const label = placeholder || t("scheduleForm.chooseDate");
	const today =
		allowed?.reduce((max, date) => (date > max ? date : max), "") ||
		new Intl.DateTimeFormat("sv-SE").format(Date.now());
	const display = isDate(value)
		? new Intl.DateTimeFormat(language, { dateStyle: "medium", timeZone: "UTC" }).format(dateOf(value))
		: label;
	return (
		<Picker kind="date" width={272} label={label} value={display}>
			{(close) => (
				<Calendar
					value={value}
					allowed={allowed}
					today={today}
					onChange={(date) => {
						onChange(date);
						close();
					}}
				/>
			)}
		</Picker>
	);
}
