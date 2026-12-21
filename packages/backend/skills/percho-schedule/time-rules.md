# Percho time rules

Use the user's exact cadence, bounds, and time zone. Ask about any ambiguity that changes when the task runs. Use an IANA zone, such as `Asia/Shanghai` or `America/New_York`, not an offset like `+08:00`. Resolve relative dates in that zone. Wall times use local 24-hour `HH:mm`; dates use `YYYY-MM-DD`.

When showing query or preview times to the user, use the tool's returned local text, e.g. `2030-04-02 09:00 (Asia/Shanghai)`. It is already in the plan's time zone. Use the corresponding Unix milliseconds only for comparison, sorting, or calculation; do not convert timestamps or recompute times for display.

| `rule.type` | Fields | Meaning |
| --- | --- | --- |
| `once` | `date`, `time` | One future wall-clock time. A past or nonexistent time is not a valid new schedule. |
| `delay` | `minutes` | Run once after this many minutes from enablement, not from draft creation. |
| `interval` | `minutes` | Repeat at fixed elapsed-time intervals from enablement, not from completion of the previous run. |
| `daily` | `time` | Every day, including weekends. |
| `weekly` | `days`, `time` | Nonempty list of distinct weekdays, Sunday `0` through Saturday `6`. Use `[1,2,3,4,5]` for Monday–Friday, not a public-holiday or make-up workday calendar. |
| `monthly` | `monthDay`, `time` | Day 1–31; skip months without that day. |
| `cron` | `expression` | Five-field Cron for wall-clock patterns. |
| `rrule` | `expression` | Restricted RRULE for wall-clock patterns. |

Elapsed-time rules require positive whole minutes and are unaffected by daylight-saving transitions. Recurring wall-clock rules skip nonexistent local times in a clock-forward gap. For a repeated local time after clocks move back, wall-clock rules choose the first occurrence.

## Basic rules: example calls

These are synthetic arguments to `schedule`. Unless noted, assume the preview is generated on Monday, 2030-04-01 at 08:00 in Shanghai; substitute the user's real date, time, and instructions. In these examples `weekly` runs on Sundays, and `monthly` skips April rather than moving April 31 to April 30.

<!-- example: once -->
```json
{"action":"create","prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"once","date":"2030-04-02","time":"09:00"}}
```

<!-- example: delay -->
```json
{"action":"create","prompt":"提醒我休息。","timeZone":"Asia/Shanghai","rule":{"type":"delay","minutes":30}}
```

<!-- example: interval -->
```json
{"action":"create","prompt":"提醒我起身走动。","timeZone":"Asia/Shanghai","rule":{"type":"interval","minutes":30}}
```

<!-- example: daily -->
```json
{"action":"create","prompt":"提醒我安排当天工作。","timeZone":"Asia/Shanghai","rule":{"type":"daily","time":"09:00"}}
```

<!-- example: weekly -->
```json
{"action":"create","prompt":"提醒我做一周回顾。","timeZone":"Asia/Shanghai","rule":{"type":"weekly","days":[0],"time":"09:00"}}
```

<!-- example: monthly -->
```json
{"action":"create","prompt":"提醒我盘点。","timeZone":"Asia/Shanghai","rule":{"type":"monthly","monthDay":31,"time":"09:00"}}
```

## Cron

Fields: minute (0–59), hour (0–23), day of month (1–31), month (1–12 or `JAN`–`DEC`), weekday (0–7 or `SUN`–`SAT`; 0 and 7 are Sunday). Use wildcards, comma lists, ascending ranges, and steps such as `*/15` or `5/15` (start at 5). Ranges do not wrap; after midnight the weekday is the new calendar day's. When neither day field starts with `*`, match either day field; otherwise both must match. The month must always match. Use minute precision; seconds, years, macros, and `L`, `W`, `#` extensions are unsupported.

Hours and minutes form a cross product. For weekdays at 09:00, 09:30, …, 17:00, the first example below covers only 09:00–16:30; the second adds 17:00. Ask before splitting into two plans.

<!-- example: cron -->
```json
{"action":"create","prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0,30 9-16 * * 1-5"}}
```

<!-- example: cron-final -->
```json
{"action":"create","prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 17 * * 1-5"}}
```

For Sunday 23:30 followed by Monday 00:00, each time needs its own weekday and hour/minute pair. Ask before splitting.

<!-- example: cron-before-midnight -->
```json
{"action":"create","prompt":"提醒我核对周末清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"30 23 * * 7"}}
```

<!-- example: cron-midnight -->
```json
{"action":"create","prompt":"提醒我核对周末清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 0 * * 1"}}
```

## RRULE

Optional `RRULE:` prefix. Supply `FREQ`, a single `BYHOUR` (0–23), and a single `BYMINUTE` (0–59). For `DAILY`, that's the complete rule. For `WEEKLY`, add distinct `BYDAY` values from `SU,MO,TU,WE,TH,FR,SA`. For `MONTHLY`, add one `BYMONTHDAY` (1–31). Other fields and duplicate keys are invalid.

<!-- example: rrule -->
```json
{"action":"create","prompt":"提醒我回顾进度。","timeZone":"Asia/Shanghai","rule":{"type":"rrule","expression":"FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,WE"}}
```

## Daylight saving time

The first New York example, previewed after 02:30 on 2030-03-09, skips March 10 and first runs March 11 at 02:30. The second, previewed before 01:30 on 2030-11-03, runs at the first 01:30 that day (05:30 UTC), then again on November 4.

<!-- example: dst-gap -->
```json
{"action":"create","prompt":"提醒我查看清单。","timeZone":"America/New_York","rule":{"type":"daily","time":"02:30"}}
```

<!-- example: dst-fold -->
```json
{"action":"create","prompt":"提醒我查看清单。","timeZone":"America/New_York","rule":{"type":"daily","time":"01:30"}}
```

## Counterexamples — do not submit

A syntactically valid rule can still miss the request. This Cron adds 17:30 to the weekday window that should end at 17:00:

<!-- example: cron-window-mismatch -->
```json
{"action":"create","prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"*/30 9-17 * * 1-5"}}
```

This one-time date is past at the April 1 preview. Ask for a new date rather than rolling it forward:

<!-- example: past-once -->
```json
{"action":"create","prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"once","date":"2030-03-31","time":"09:00"}}
```

These requests use an unsupported recurrence count, six-field Cron, or a fractional delay, respectively:

<!-- example: invalid-rrule -->
```json
{"action":"create","prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"rrule","expression":"FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=3"}}
```

<!-- example: invalid-cron -->
```json
{"action":"create","prompt":"提醒我查看清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 0 9 * * 1-5"}}
```

<!-- example: invalid-duration -->
```json
{"action":"create","prompt":"提醒我休息。","timeZone":"Asia/Shanghai","rule":{"type":"delay","minutes":0.5}}
```

There are no general recurrence start/end dates, exact run counts, or exception calendars. If the requested timing cannot be expressed, explain the gap and ask for an acceptable alternative before proposing anything.
