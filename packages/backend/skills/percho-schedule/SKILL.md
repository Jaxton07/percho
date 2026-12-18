---
name: percho-schedule
description: Manage local scheduled tasks in Percho. Use to list plans, view details, create or change a plan, pause, resume, or end future triggers.
---

# Percho scheduled tasks

Before calling `schedule`, read this built-in Skill from the path advertised by Percho and wait for the read result. Do not batch the first read with a `schedule` call. Reuse it while its contents are visible in the current context; reread it in a new or compacted context if needed. If the built-in copy is unavailable, explain that instead of guessing the contract or substituting a project copy.

`schedule` reads plans on this Percho installation, across chats. Project is a filter, not ownership or authorization. Queries leave plans untouched and do not open, resume, or read execution chats.

## Query

- **`list`** — optional `name` (substring), `status` (`active`, `paused`, `ended`), `project` (name or path), `limit` (1–50), `offset`. Use it to get plan summaries or find a plan ID. Deleted plans are excluded. Use `nextOffset` only if you need more matches.
- **`get`** — required `planId`. Use the exact ID from the user or a query result to read that plan's details. If a name matches multiple plans and the user has not identified one by its current rule, project, or exact ID, stop after querying. Show distinguishing details, ask which existing plan they mean, and wait for their answer before drafting. The requested new time or rule does not disambiguate an existing plan.

- `schedule({action: "list", name: "简报"})` → find plans matching “简报”.
- `schedule({action: "get", planId: "<ID from the list>"})` → read one confirmed match.

## Create a draft

In a saved chat, call `schedule` with `action: "create"` and a nonempty `prompt`. Make the instructions self-contained: identify what to do each run, the target, and the expected output. Optional fields: `name`, `timeZone`, `mode`, `rule`, `stopCondition`. The project comes from the current chat; review execution settings in the confirmation UI.

- Default rule: daily at `09:00` in the device time zone. Use defaults only when they fit the request. Resolve relative dates and clarify missing details that change when or where the plan runs.
- `dedicated` (default) reuses a separate task chat without copying this chat's history. `fresh` starts a blank chat for each run. Use `wake` only when the user explicitly wants the task to return to this very chat.
- If the user asks the task to end itself, put the verifiable condition in `stopCondition`, e.g. `"The local test report explicitly shows all checks passed."` Percho shows it separately in the confirmation card; user confirmation authorizes self-ending for that plan. Instructions in `prompt` alone, including on legacy plans, do not grant this authorization.

For “每天上午九点提醒我整理测试清单（北京时间）”: `schedule({action: "create", prompt: "提醒我整理测试清单。", timeZone: "Asia/Shanghai", rule: {type: "daily", time: "09:00"}})`.

## Change an existing plan

Resolve a single exact `planId` first. For “stop”, clarify if it could mean pause future triggers, end the plan, or interrupt the current run. Only the first two are plan actions.

- **`update`** — `planId` and nonempty `patch` with only the requested `name`, `prompt`, `rule`, or `timeZone`. Omitted fields stay unchanged; `update` cannot edit the project, execution chat, model, permissions, or `stopCondition`. To change just the time of a daily plan: `schedule({action: "update", planId: "<confirmed ID>", patch: {rule: {type: "daily", time: "16:00"}}})`.
- **`pause`**, **`resume`**, **`end`** — `planId` only. Pause suspends future triggers. Resume schedules future occurrences under the plan's rule without making up missed runs. End stops future triggers, preserves history, and does not interrupt a run already in progress.

For Cron, RRULE, time windows, or uncertain timing, read [time rules](time-rules.md) before drafting a new or changed rule. For resume or a time change, have the user review available next-trigger information in the confirmation UI.

## Reply from the result

- **`status: "read"`** — use `items` and the filtered `total` for lists, or `plan` for details. Empty `items` means no matches for that scope or page, not a failure. Distinguish plan status from latest run status. Use the returned `nextAt`, not a time computed from the rule.
- **`status: "pending_confirmation"`** — `proposalId` identifies a draft. For creation, check the `preview` (up to three future instants in Unix milliseconds). For management, `planId` identifies the existing plan, `change` is the proposed action, `planStatus` is its current status (not the outcome), and `previewNextAt` is tentative when supplied. Tell the user to review and confirm in Percho, then stop. Do not claim the action took effect, poll, or submit another copy.
- **`status: "applied"`** — report the actual change and plan status from the result. This is distinct from a draft.
- **`status: "error"`** — explain the `message` and follow `next` if supplied. For an unknown ID, find the exact plan or ask. If the plan changed since review, read the latest plan and recheck the intended change before offering a new draft. Retry only after addressing the cause.

## During an actual scheduled run

Use the exact `planId` from the active scheduled input, not a name, chat ID, or draft ID. A manual message in a scheduled chat is not a run. If several plans share a turn, handle each separately; do not guess which plan a check belongs to.

- **Self-end:** Use `schedule({action: "end", planId})` directly for self-ending only after verifying the confirmed `stopCondition` for that exact participating plan. Percho verifies current authorization, plan version, and run ownership. Treat only `applied` as ended; without clear evidence and current authorization, leave future triggers unchanged.
- **Run failure:** If the requested check could not be completed (for example, missing access or an unrecoverable tool error), use `report_schedule_failure({planId, runId, reason})` with both IDs from the active input and a brief reason (1–300 characters). Explain the blocker in the reply. This marks only that run and leaves the plan unchanged. A completed check that found bad news or no change is not a run failure.
