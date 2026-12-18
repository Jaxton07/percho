import type { ScheduleRule } from "./scheduled-tasks";

const MINUTE = 60_000;
const DAY = 1_440 * MINUTE;
const DATE_LIMIT = 8.64e15;
const GREGORIAN_CYCLE_DAYS = 146_097;

function calendar(timeZone: string) {
	// Modern Intl also accepts numeric offset identifiers; plans require IANA zones.
	if (typeof timeZone !== "string" || !timeZone || /^[+-]/.test(timeZone))
		throw new RangeError("Invalid IANA time zone");
	const format = new Intl.DateTimeFormat("en", {
		timeZone,
		calendar: "iso8601",
		era: "short",
		year: "numeric",
		month: "numeric",
		day: "numeric",
		hour: "numeric",
		minute: "numeric",
		second: "numeric",
		hourCycle: "h23",
	});
	function wall(epoch: number): number {
		const parts = Object.fromEntries(format.formatToParts(epoch).map(({ type, value }) => [type, value]));
		const date = new Date(0);
		date.setUTCFullYear(
			parts.era === "BC" ? 1 - Number(parts.year) : Number(parts.year),
			Number(parts.month) - 1,
			Number(parts.day),
		);
		date.setUTCHours(Number(parts.hour), Number(parts.minute), Number(parts.second), 0);
		return date.getTime();
	}
	return {
		dayAt: (epoch: number) => Math.floor(wall(epoch) / DAY) * DAY,
		offsets: (day: number) => {
			// Sample both sides of transitions, including half-hour and whole-day shifts.
			const offsets = new Set<number>();
			for (let sample = day - DAY; sample <= day + 2 * DAY; sample += DAY / 2) {
				if (Math.abs(sample) <= DATE_LIMIT) offsets.add(wall(sample) - sample);
			}
			return [...offsets].filter(Number.isFinite).sort((a, b) => b - a);
		},
		resolve: (civil: number, offsets: number[]) => {
			for (const offset of offsets) {
				const epoch = civil - offset;
				if (Math.abs(epoch) <= DATE_LIMIT && wall(epoch) === civil) return epoch;
			}
			return undefined;
		},
	};
}

type Calendar = ReturnType<typeof calendar>;
type CalendarRule = { minutes: number[]; matches: (day: Date) => boolean };

function instant(value: number): number {
	if (!Number.isSafeInteger(value) || Math.abs(value) > DATE_LIMIT)
		throw new RangeError("Invalid schedule instant");
	return value;
}

function duration(minutes: number): number {
	if (!Number.isSafeInteger(minutes * MINUTE) || !Number.isInteger(minutes) || minutes < 1)
		throw new RangeError("Invalid schedule duration");
	return minutes * MINUTE;
}

function clockMinute(time: string): number {
	if (typeof time !== "string" || !/^([01]\d|2[0-3]):[0-5]\d$/.test(time))
		throw new RangeError("Invalid wall time");
	return Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
}

function once(date: string, time: string, zone: Calendar): number {
	if (typeof date !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(date))
		throw new RangeError("Invalid schedule date");
	const day = instant(Date.parse(`${date}T00:00:00Z`));
	if (new Date(day).toISOString().slice(0, 10) !== date) throw new RangeError("Invalid schedule date");
	const epoch = zone.resolve(day + clockMinute(time) * MINUTE, zone.offsets(day));
	if (epoch === undefined) throw new RangeError("Schedule wall time does not exist");
	return epoch;
}

function integer(value: unknown, min: number, max: number): value is number {
	return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

const WEEKDAYS = ["SU", "MO", "TU", "WE", "TH", "FR", "SA"];

function rrule(expression: string): CalendarRule {
	const fields = new Map<string, string>();
	for (const pair of expression
		.trim()
		.toUpperCase()
		.replace(/^RRULE:/, "")
		.split(";")) {
		const match = /^(FREQ|BYHOUR|BYMINUTE|BYDAY|BYMONTHDAY)=([^=]+)$/.exec(pair);
		const [, field, value] = match ?? [];
		if (!field || !value) throw new RangeError("Unsupported RRULE field");
		if (fields.has(field)) throw new RangeError("Duplicate RRULE field");
		fields.set(field, value);
	}
	function number(key: string, min: number, max: number): number {
		const raw = fields.get(key);
		if (!raw || !/^\d+$/.test(raw) || !integer(Number(raw), min, max))
			throw new RangeError(`Invalid RRULE ${key}`);
		return Number(raw);
	}
	const minutes = [number("BYHOUR", 0, 23) * 60 + number("BYMINUTE", 0, 59)];
	switch (fields.get("FREQ")) {
		case "DAILY":
			if (fields.size === 3) return { minutes, matches: () => true };
			break;
		case "WEEKLY": {
			const days = fields.get("BYDAY")?.split(",");
			if (
				fields.size === 4 &&
				days &&
				new Set(days).size === days.length &&
				days.every((day) => WEEKDAYS.includes(day))
			) {
				const weekdays = days.map((day) => WEEKDAYS.indexOf(day));
				return { minutes, matches: (day) => weekdays.includes(day.getUTCDay()) };
			}
			break;
		}
		case "MONTHLY": {
			if (fields.size !== 4) break;
			const monthDay = number("BYMONTHDAY", 1, 31);
			return { minutes, matches: (day) => day.getUTCDate() === monthDay };
		}
	}
	throw new RangeError("Invalid RRULE field combination");
}

function cronField(raw: string, min: number, max: number, names = ""): number[] {
	const values = new Set<number>();
	const symbols = names ? names.split(" ") : [];
	const value = (raw: string) => (/^\d+$/.test(raw) ? Number(raw) : symbols.indexOf(raw) + min);
	for (const item of raw.split(",")) {
		const match = /^(\*|\d+|[A-Z]{3})(?:-(\d+|[A-Z]{3}))?(?:\/(\d+))?$/.exec(item);
		const [, from, to, stride] = match ?? [];
		if (!from) throw new RangeError("Invalid cron field");
		const low = from === "*" ? min : value(from);
		const high = to ? value(to) : from === "*" || stride ? max : low;
		const step = stride ? Number(stride) : 1;
		if (
			(from === "*" && to) ||
			!integer(low, min, max) ||
			!integer(high, low, max) ||
			!integer(step, 1, max - min + 1)
		) {
			throw new RangeError("Invalid cron range or step");
		}
		for (let position = low; position <= high; position += step) values.add(position);
	}
	return [...values].sort((a, b) => a - b);
}

function cron(expression: string): CalendarRule {
	const fields = expression.toUpperCase().trim().split(/\s+/);
	if (fields.length !== 5) throw new RangeError("Cron needs five fields");
	const [m, h, dom, month, dow] = fields as [string, string, string, string, string];
	const mins = cronField(m, 0, 59);
	const hours = cronField(h, 0, 23);
	const dates = cronField(dom, 1, 31);
	const months = cronField(month, 1, 12, "JAN FEB MAR APR MAY JUN JUL AUG SEP OCT NOV DEC");
	const weekdays = cronField(dow, 0, 7, "SUN MON TUE WED THU FRI SAT");
	if (weekdays.includes(7)) weekdays.push(0);
	const both = dom.startsWith("*") || dow.startsWith("*");
	return {
		minutes: hours.flatMap((hour) => mins.map((minute) => hour * 60 + minute)),
		matches: (day) => {
			if (!months.includes(day.getUTCMonth() + 1)) return false;
			const date = dates.includes(day.getUTCDate());
			const weekday = weekdays.includes(day.getUTCDay());
			return both ? date && weekday : date || weekday;
		},
	};
}

function calendarRule(rule: ScheduleRule): CalendarRule {
	switch (rule.type) {
		case "daily":
			return { minutes: [clockMinute(rule.time)], matches: () => true };
		case "weekly": {
			if (
				!Array.isArray(rule.days) ||
				!rule.days.length ||
				new Set(rule.days).size !== rule.days.length ||
				[...rule.days].some((day) => !integer(day, 0, 6))
			) {
				throw new RangeError("Invalid schedule weekdays");
			}
			return { minutes: [clockMinute(rule.time)], matches: (day) => rule.days.includes(day.getUTCDay()) };
		}
		case "monthly": {
			if (!integer(rule.monthDay, 1, 31)) throw new RangeError("Invalid schedule month day");
			return { minutes: [clockMinute(rule.time)], matches: (day) => day.getUTCDate() === rule.monthDay };
		}
		case "cron":
		case "rrule": {
			if (typeof rule.expression !== "string") throw new RangeError("Invalid schedule expression");
			return rule.type === "cron" ? cron(rule.expression) : rrule(rule.expression);
		}
		default:
			throw new RangeError("Invalid schedule rule");
	}
}

function search(
	rule: CalendarRule,
	zone: Calendar,
	bound: number,
	anchor: number,
	count: number,
	forward: boolean,
): number[] {
	const results: number[] = [];
	if (count === 0 || (!forward && bound < anchor)) return results;
	// Previous can be checking a wall clock just moved back across midnight.
	const start = forward ? zone.dayAt(Math.max(bound, anchor)) : Math.min(DATE_LIMIT, zone.dayAt(bound) + DAY);
	let daysWithoutOccurrence = 0;
	for (
		let day = start;
		Math.abs(day) <= DATE_LIMIT && daysWithoutOccurrence <= GREGORIAN_CYCLE_DAYS;
		day += forward ? DAY : -DAY
	) {
		if (!forward && day < anchor - 2 * DAY) break;
		daysWithoutOccurrence++;
		if (!rule.matches(new Date(day))) continue;
		const offsets = zone.offsets(day);
		const edgeOffset = forward ? offsets.at(-1) : offsets[0];
		if (edgeOffset === undefined) continue;
		// Bound the candidate minute range using both possible offsets, without
		// walking from the original anchor to the date where the search begins.
		const edge = forward ? Math.max(bound + 1, anchor) : bound;
		const threshold = (edge + edgeOffset - day) / MINUTE;
		const minutes = rule.minutes;
		let lo = 0;
		let hi = minutes.length;
		while (lo < hi) {
			const mid = (lo + hi) >>> 1;
			// The search bounds keep mid inside the sorted minute list.
			const minute = minutes[mid] as number;
			if (forward ? minute < threshold : minute <= threshold) lo = mid + 1;
			else hi = mid;
		}
		for (let index = forward ? lo : lo - 1; index >= 0 && index < minutes.length; index += forward ? 1 : -1) {
			const minute = minutes[index] as number;
			const epoch = zone.resolve(day + minute * MINUTE, offsets);
			if (epoch === undefined || epoch < anchor || (forward ? epoch <= bound : epoch > bound)) continue;
			results.push(epoch);
			if (results.length === count) return results;
			daysWithoutOccurrence = 0;
		}
	}
	return results;
}

export function scheduleTimes(
	rule: ScheduleRule,
	timeZone: string,
	after: number,
	anchorAt: number,
	count = 1,
): number[] {
	const zone = calendar(timeZone);
	instant(after);
	instant(anchorAt);
	if (!Number.isSafeInteger(count) || count < 0) throw new RangeError("Invalid occurrence count");
	if (rule.type === "delay" || rule.type === "interval") {
		const step = BigInt(duration(rule.minutes));
		const anchor = BigInt(anchorAt);
		const begin = after < anchorAt ? 1n : (BigInt(after) - anchor) / step + 1n;
		const results: number[] = [];
		if (rule.type === "delay" && begin > 1n) return results;
		for (let due = anchor + begin * step; results.length < count && due <= BigInt(DATE_LIMIT); due += step) {
			results.push(Number(due));
			if (rule.type === "delay") break;
		}
		return results;
	}
	if (rule.type === "once") {
		const due = once(rule.date, rule.time, zone);
		return count > 0 && due > after && due >= anchorAt ? [due] : [];
	}
	return search(calendarRule(rule), zone, after, anchorAt, count, true);
}

export function previousScheduleTime(
	rule: ScheduleRule,
	timeZone: string,
	at: number,
	anchorAt: number,
): number | undefined {
	const zone = calendar(timeZone);
	instant(at);
	instant(anchorAt);
	if (rule.type === "delay" || rule.type === "interval") {
		const step = BigInt(duration(rule.minutes));
		const anchor = BigInt(anchorAt);
		const index = (BigInt(at) - anchor) / step;
		return index >= 1n ? Number(anchor + (rule.type === "delay" ? step : index * step)) : undefined;
	}
	if (rule.type === "once") {
		const due = once(rule.date, rule.time, zone);
		return due <= at && due >= anchorAt ? due : undefined;
	}
	return search(calendarRule(rule), zone, at, anchorAt, 1, false)[0];
}
