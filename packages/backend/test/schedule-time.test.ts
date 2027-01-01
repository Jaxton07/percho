import { previousScheduleTime, scheduleTimes } from "@percho/shared";
import { expect, it } from "vitest";

it("retains the interval anchor when recovering after years offline", () => {
	const anchor = Date.parse("2020-01-01T00:00:12Z");
	const now = Date.parse("2030-01-01T00:01:00Z");
	const rule = { type: "interval", minutes: 2 } as const;
	expect(previousScheduleTime(rule, "UTC", now, anchor)).toBe(Date.parse("2030-01-01T00:00:12Z"));
	expect(scheduleTimes(rule, "UTC", now, anchor)).toEqual([Date.parse("2030-01-01T00:02:12Z")]);
});

it("skips a missing wall time and uses only the earlier instant in a fold", () => {
	const zone = "America/New_York";
	const anchor = Date.parse("2026-01-01T00:00Z");
	expect(
		scheduleTimes({ type: "daily", time: "02:30" }, zone, Date.parse("2026-03-07T08:00Z"), anchor, 2),
	).toEqual([Date.parse("2026-03-09T06:30Z"), Date.parse("2026-03-10T06:30Z")]);
	const rule = { type: "daily", time: "01:30" } as const;
	const at = Date.parse("2026-11-01T06:30Z");
	expect(previousScheduleTime(rule, zone, at, anchor)).toBe(Date.parse("2026-11-01T05:30Z"));
	expect(scheduleTimes(rule, zone, at, anchor)).toEqual([Date.parse("2026-11-02T06:30Z")]);
});

it("keeps month ends and applies the same clock to presets and advanced expressions", () => {
	const start = Date.parse("2026-03-01T00:00Z");
	const expected = ["2026-03-31T09:00Z", "2026-05-31T09:00Z", "2026-07-31T09:00Z"].map(Date.parse);
	for (const rule of [
		{ type: "monthly", monthDay: 31, time: "09:00" },
		{ type: "cron", expression: "0 9 31 * *" },
		{ type: "rrule", expression: "FREQ=MONTHLY;BYHOUR=9;BYMINUTE=0;BYMONTHDAY=31" },
	] as const)
		expect(scheduleTimes(rule, "UTC", start, start, 3)).toEqual(expected);
});

it("rejects unsupported RRULEs and previews multiple weekdays in order", () => {
	const start = Date.parse("2026-12-07T09:00Z");
	for (const suffix of [
		"",
		";BYDAY=MO;BYHOUR=8",
		";BYDAY=MO;INTERVAL=2",
		";BYDAY=MO;BYMONTHDAY=1",
		";BYDAY=MO,FR,MO",
	]) {
		expect(() =>
			scheduleTimes(
				{ type: "rrule", expression: `FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0${suffix}` },
				"UTC",
				start,
				start,
			),
		).toThrow();
	}
	const expected = ["2026-12-09T09:00Z", "2026-12-11T09:00Z", "2026-12-14T09:00Z"].map(Date.parse);
	for (const rule of [
		{ type: "weekly" as const, days: [1, 3, 5], time: "09:00" },
		{ type: "rrule" as const, expression: "RRULE:FREQ=WEEKLY;BYDAY=MO,WE,FR;BYMINUTE=0;BYHOUR=9" },
		{ type: "cron" as const, expression: "0 9 * * 1-5/2" },
	])
		expect(scheduleTimes(rule, "UTC", start, start, 3)).toEqual(expected);
});

it("skips the entire repeated clock hour even for an every-minute cron", () => {
	const rule = { type: "cron", expression: "* * * * *" } as const;
	const anchor = Date.parse("2001-01-01T00:00Z");
	const beforeFold = Date.parse("2026-11-01T05:59Z");
	const afterFold = Date.parse("2026-11-01T07:00Z");
	expect(scheduleTimes(rule, "America/New_York", beforeFold, anchor)).toEqual([afterFold]);
	expect(previousScheduleTime(rule, "America/New_York", afterFold - 1, anchor)).toBe(beforeFold);
});

it("uses cron day-of-month OR weekday when both fields are restricted", () => {
	const anchor = Date.parse("2026-04-01T00:00Z");
	expect(scheduleTimes({ type: "cron", expression: "0 9 31 APR MON" }, "UTC", anchor, anchor)).toEqual([
		Date.parse("2026-04-06T09:00Z"),
	]);
	expect(scheduleTimes({ type: "cron", expression: "0 9 31 APR *" }, "UTC", anchor, anchor)).toEqual([]);
});

it("consumes a single occurrence only once and never reports a result before the anchor", () => {
	const anchor = Date.parse("2026-04-01T00:00Z");
	const due = Date.parse("2026-04-01T00:10Z");
	const rule = { type: "delay", minutes: 10 } as const;
	expect(scheduleTimes(rule, "UTC", anchor, anchor, 3)).toEqual([due]);
	expect(scheduleTimes(rule, "UTC", due, anchor)).toEqual([]);
	expect(previousScheduleTime(rule, "UTC", due, anchor)).toBe(due);
	expect(
		previousScheduleTime({ type: "once", date: "2026-03-31", time: "23:59" }, "UTC", due, anchor),
	).toBeUndefined();
	expect(() =>
		scheduleTimes({ type: "once", date: "2026-04-31", time: "09:00" }, "UTC", anchor, anchor),
	).toThrow();
});

it("handles a time zone that skipped an entire calendar date", () => {
	const anchor = Date.parse("2011-12-29T00:00Z");
	const beforeSkip = Date.parse("2011-12-29T19:00Z");
	const afterSkip = Date.parse("2011-12-30T19:00Z");
	const rule = { type: "daily", time: "09:00" } as const;
	expect(scheduleTimes(rule, "Pacific/Apia", beforeSkip, anchor)).toEqual([afterSkip]);
	expect(previousScheduleTime(rule, "Pacific/Apia", afterSkip - 1, anchor)).toBe(beforeSkip);
});
