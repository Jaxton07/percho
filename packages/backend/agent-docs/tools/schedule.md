# 定时任务工具

仅在实际提供定时工具的本机聊天中调用。用户问如何开启、查看历史、处理审批或睡眠后是否补跑时，查[定时任务](../app/scheduled-tasks.md)，不需要创建草案。

## 创建草案：`propose_schedule`

需要已保存的聊天。传必填 `prompt`（非空的每轮执行说明）；可选 `name`、`timeZone`、`mode` 和 `rule`。省略时为本机时区、`dedicated`、每天 `09:00`；不要用默认值代替用户尚未说明的关键时间条件。项目目录来自当前聊天；工具不接受项目、模型、权限或通知参数，实际配置在确认界面核对。返回 `details.proposalId` 和最多三个未来触发时点 `preview`（Unix 毫秒），不是已启用的计划 ID；只有用户在 Percho 「确认并启用」后才会调度。

- `dedicated`：首次运行创建任务专用会话，后续复用，但不会从提议草案的聊天复制历史。
- `fresh`：每次在独立空白会话中运行。
- `wake`：仅在用户明确要求回到**这条原聊天**时选择；项目与原聊天绑定，执行配置沿用原聊天开始处理时的状态。

写清每轮要操作的对象、动作、输出位置或格式，以及用户指定的停止条件。不要写「跟踪这个 PR」或「照刚才说的做」；例如写「在当前项目检查 PR #42 最新 CI；输出 PR 编号、检查结论和失败项；只有确认全部检查通过时结束本计划」。不能访问目标时不要编造结果，也不要把“尚未通过”当成无法完成检查。

## 八种时间规则

以下是完整调用参数，使用虚构任务。除特别说明外，以 `Asia/Shanghai` 的 2030-04-01（周一）08:00 为启用或预览时刻；实际调用应换成用户所需的时间。选用 IANA 时区（如 `Asia/Shanghai`、`America/New_York`），不要传 `+08:00`；日期 `YYYY-MM-DD`，当地 24 小时时间 `HH:mm`。工作日示例只指周一至周五，不识别法定节假日或调休。

### 指定时间一次：`once`

「明天 09:00 提醒我核对清单。」示例仅在 4 月 2 日 09:00 触发；不存在的日期或墙钟时刻无效，已过去的时点不能用来启用。

<!-- example: once -->
```json
{"prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"once","date":"2030-04-02","time":"09:00"}}
```

### 延迟一次：`delay`

「半小时后提醒我休息。」从启用开始算，08:30 仅触发一次；打开草案不开始计时。

<!-- example: delay -->
```json
{"prompt":"提醒我休息。","timeZone":"Asia/Shanghai","rule":{"type":"delay","minutes":30}}
```

### 固定间隔：`interval`

「从开启起每隔半小时提醒一次。」前几次是 08:30、09:00、09:30，之后继续。`minutes` 必须是正整数，小时要换算为分钟。延迟和间隔按实际经过时间，从启用时刻起算，不对齐整点、不随夏令时变化，也不从上一轮结束时重新计时；仅改任务名、说明或模型不会重置锚点，修改时间规则会重新计时。

<!-- example: interval -->
```json
{"prompt":"提醒我起身走动。","timeZone":"Asia/Shanghai","rule":{"type":"interval","minutes":30}}
```

### 每天：`daily`

「每天 09:00 提醒我安排当天工作。」从 4 月 1 日起每天当地 09:00，包含周末。

<!-- example: daily -->
```json
{"prompt":"提醒我安排当天工作。","timeZone":"Asia/Shanghai","rule":{"type":"daily","time":"09:00"}}
```

### 每周：`weekly`

「每周日 09:00 提醒我回顾。」前几次为 4 月 7、14、21 日 09:00。`days` 至少选一天且不能重复，周日是 `0`、周一是 `1`、周六是 `6`（不是 Cron 的 `7`）。

<!-- example: weekly -->
```json
{"prompt":"提醒我做一周回顾。","timeZone":"Asia/Shanghai","rule":{"type":"weekly","days":[0],"time":"09:00"}}
```

### 每月：`monthly`

「每月 31 日 09:00 提醒我盘点，没这天就跳过。」前几次是 5 月 31 日、7 月 31 日、8 月 31 日 09:00；`monthDay` 为 1–31，缺日不顺延或改为月末。

<!-- example: monthly -->
```json
{"prompt":"提醒我盘点。","timeZone":"Asia/Shanghai","rule":{"type":"monthly","monthDay":31,"time":"09:00"}}
```

### 五字段 Cron：`cron`

「周一至周五 09:00 到 17:00 每半小时提醒，17:00 是最后一次。」09:00、09:30、…、16:30、17:00。单条 Cron 的小时与分钟会交叉组合，不能用一条小时范围把这个末次边界表达准确。下面先展示单个合法时段 **09:00–16:30**；它**不是**原要求的完整答案。只有用户同意拆分时，才另建一条 `0 17 * * 1-5`；也可让用户选一个可用的单条规则，不自行舍弃 17:00。

<!-- example: cron -->
```json
{"prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0,30 9-16 * * 1-5"}}
```

- 字段顺序：分钟 0–59、小时 0–23、日期 1–31、月 1–12、星期 0–7（`0`、`7` 都是周日）。月和星期也接受 `JAN`–`DEC`、`SUN`–`SAT`。
- 支持 `*`、逗号列表、递增范围（含两端）和 `/` 步长；`5/15` 从 5 开始步进到字段上限。星期或小时的范围不能跨末尾环绕；跨午夜时可用列表，但星期按每个时点的实际日期匹配，周五跨午夜那段已是周六。
- 日期和星期字段都不以 `*` 开头时，两者满足其一即可；任一以 `*` 开头时两者都要匹配（步进如 `*/2` 仍会筛选）。月字段仍须匹配。不支持秒、年份、`@daily`、`L`、`W`、`#` 等扩展。

仅在用户同意拆分之后，第二条才补上 17:00（两条计划有不同的 ID）。

<!-- example: cron-final -->
```json
{"prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 17 * * 1-5"}}
```

跨午夜例：「周日 23:30 和紧接着的周一 00:00 提醒我。」下面两条分别匹配周日（`7`）和周一（`1`），不能把分钟、小时、星期各列两个值塞进同一条。4 月 7 日 23:30、4 月 8 日 00:00 是这一组；周一 00:00 的计划从示例基准预览时，首个时点是 4 月 8 日 00:00。

<!-- example: cron-before-midnight -->
```json
{"prompt":"提醒我核对周末清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"30 23 * * 7"}}
```

<!-- example: cron-midnight -->
```json
{"prompt":"提醒我核对周末清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 0 * * 1"}}
```

同样需要先确认用户接受拆分。

### 简化 RRULE：`rrule`

「每周一、三 09:00 提醒我回顾。」前几次是 4 月 1、3、8 日 09:00。

<!-- example: rrule -->
```json
{"prompt":"提醒我回顾进度。","timeZone":"Asia/Shanghai","rule":{"type":"rrule","expression":"FREQ=WEEKLY;BYHOUR=9;BYMINUTE=0;BYDAY=MO,WE"}}
```

可带 `RRULE:` 前缀。`FREQ` 仅 `DAILY`、`WEEKLY`、`MONTHLY`；都要一个 `BYHOUR`（0–23）和一个 `BYMINUTE`（0–59），不是列表。`DAILY` 不加其他字段；`WEEKLY` 要不重复的 `BYDAY`（`SU,MO,TU,WE,TH,FR,SA` 中选）；`MONTHLY` 要单个 `BYMONTHDAY`（1–31）。不接受重复字段、其它字段或不匹配的组合，不支持倒数日期、第几个星期几、`INTERVAL`、`COUNT`、`UNTIL`、`DTSTART` 或例外日历。

## 边界和反例

墙钟规则遇夏令时前拨，跳过当天不存在的时点；遇回拨，重复的时点只取第一次。以下纽约示例分别从 2030-03-09 当天 02:30 之后和 2030-11-03 当天 01:30 之前预览：前者跳过 3 月 10 日、下次为 3 月 11 日 02:30；后者 11 月 3 日只执行第一次 01:30（05:30 UTC），随后是 11 月 4 日 01:30。

<!-- example: dst-gap -->
```json
{"prompt":"提醒我查看清单。","timeZone":"America/New_York","rule":{"type":"daily","time":"02:30"}}
```

<!-- example: dst-fold -->
```json
{"prompt":"提醒我查看清单。","timeZone":"America/New_York","rule":{"type":"daily","time":"01:30"}}
```

**不要照抄下面的反例。**

- 语法有效但不符合需求：以下规则会多出工作日 17:30；参见上面的时段拆分，不要静默扩大窗口。

<!-- example: cron-window-mismatch -->
```json
{"prompt":"提醒我核对待办清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"*/30 9-17 * * 1-5"}}
```

- 无未来触发：在 4 月 1 日 08:00 预览，以下 `once` 已过去。应确认新的日期，不自动滚到次日。

<!-- example: past-once -->
```json
{"prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"once","date":"2030-03-31","time":"09:00"}}
```

- 不支持的截止与次数：以下 `COUNT` 不会生效，整条规则被拒绝。一天内的窗口不等于整个计划的起止日期；没有通用的计划起止或最多执行 N 次字段。不要擅自去掉条件、用提示词模拟精确次数，或偷偷改成无限重复；说明差异并让用户选择可接受的方案。

<!-- example: invalid-rrule -->
```json
{"prompt":"提醒我核对清单。","timeZone":"Asia/Shanghai","rule":{"type":"rrule","expression":"FREQ=DAILY;BYHOUR=9;BYMINUTE=0;COUNT=3"}}
```

- 六字段 Cron 被拒绝；去掉秒字段（若用户接受分钟精度）。不满 1 分钟的延迟也不支持，不要擅自取整。

<!-- example: invalid-cron -->
```json
{"prompt":"提醒我查看清单。","timeZone":"Asia/Shanghai","rule":{"type":"cron","expression":"0 0 9 * * 1-5"}}
```

<!-- example: invalid-duration -->
```json
{"prompt":"提醒我休息。","timeZone":"Asia/Shanghai","rule":{"type":"delay","minutes":0.5}}
```

## 停止未来计划和报告本轮失败

- `end_schedule({})` 只列出**当前轮次参与**的计划（`planId`、名称、说明、状态），不等于任务页的完整列表；没有匹配时返回空列表。同一聊天、甚至同一轮可能涉及多个计划，不能凭名称、草案 ID 或“最早的那个”猜测归属。
- 已验证用户定义的停止条件，且确认了准确的 `planId`，才调用 `end_schedule({planId})`。成功只停止该计划的未来触发，不中断当前回复、不结束别的计划；在回复中交代是哪一个条件满足了。归属不清楚就不结束。
- 缺少访问、工具错误且无法恢复等导致**本轮无法完成**时，在自动运行中调用 `report_schedule_failure({planId, reason})`；`reason` 必须是 1–300 字符的简短原因，准确 ID 可先用 `end_schedule({})` 查。它只记录本次失败，未来触发不变；回复中解释障碍与下一步。成功检查后发现 CI 红了或没有变化，不是运行失败；用户人工停止当前轮次也不等同于 Agent 主动报告检查失败。
