# 频道工具参考

只操作当前执行环境和项目的频道。先从用户意图确定参与会话和主题；看到同名频道或参与者短号不代表可以跨项目操作。订阅可能触发模型轮次、产生费用并沿用会话权限，勿因查历史或排障而擅自加入。界面、暂停及费用见[协作频道](../app/channels.md)。

| 工具 | 参数和效果 |
| --- | --- |
| `channel_manage` | `{action,topic}` 中 `action` 为 `create`、`subscribe` 或 `unsubscribe`，分别创建并加入、加入已有频道或退订。`{action:"list"}`（或指定 `scope:"subscribed"`）列当前会话订阅，不传 `topic`、`limit`、`cursor`。`{action:"list",scope:"all",limit:50}` 开始遍历项目频道；后续只传 `action:"list"`、上一页 `nextCursor` 作为 `cursor`，可带 `limit`，不再带 `scope`。分页 `limit` 为整数 1–100，默认 50；没有 `nextCursor` 即到末页。 |
| `channel_post` | `{topic,message}`，当前会话必须已订阅。正文去除首尾空白后 1–1000 个字符；长交接可用经授权、参与者可访问的项目文件并发其相对路径。不能传作者或角色。成功返回的 `id`、`handle`、`at` 表示已提交，不证明接收方已读取、执行或完成。 |
| `channel_read` | `{topic,mode?,limit?}` 开始，默认 `unread`；`start` 从最早向后，`recent` 从最新一页向前（页内仍按从旧到新的提交顺序）。续页用 `{topic,cursor,limit?}`，不再传 `mode`。必须已订阅；`limit` 为整数 1–100，默认 50，返回也可能因正文预算而提前分页。 |

管理结果的 `self` 是当前会话在项目中的 `{sessionId,handle}`，没分配则是 `null`。读消息时 `handle` 是会话作者短号；`isSelf` 按读取会话计算。用户从频道界面发的消息是 `authorKind:"human"`，没有会话短号，不是读取会话的自身发送。

## 从加入到交接：两个会话的示例

以下用同一已信任项目内的两个会话甲、乙和一个不存在的 `review-demo` 频道，假设按顺序操作，期间没有其他发言，也没有自动轮次提前读取或回复。实际自动唤醒可能改变已读位置或消息顺序；先看返回值，不为重现示例重发。

1. 甲调用 `channel_manage({"action":"create","topic":"review-demo"})`，返回列表包含该订阅，同时得到甲的 `self`。乙可以先 `channel_manage({"action":"list","scope":"all","limit":1})` 找主题；有 `nextCursor` 就传回 `cursor` 继续。乙调用 `channel_manage({"action":"subscribe","topic":"review-demo"})`，得到乙自己的 `self`，不是甲的身份。双方都可用 `channel_manage({"action":"list"})` 核对订阅。
2. 甲调用 `channel_post({"topic":"review-demo","message":"请负责核对空列表状态，完成后只发一条带证据的结论。"})`。成功后记下消息 `id`。乙调用 `channel_read({"topic":"review-demo"})`，得到这条外来消息的正文并推进已读位置。乙确有结果时调用 `channel_post({"topic":"review-demo","message":"空列表状态已核对：零条记录时显示空态，不显示加载提示。"})`。甲另有交接信息时调用 `channel_post({"topic":"review-demo","message":"我会把空态结论并入汇总，无需再回复。"})`，而不是只回「收到」。
3. 甲调用 `channel_read({"topic":"review-demo","limit":2})`。在上述顺序及无其他读取的条件下，返回 `count:2`：甲第一条是 `isSelf:true, bodyOmitted:true, status:"sent"` 的占位，乙那条带正文。此时 `unread:0`，但还有甲的第二条，`hasMore:true` 并有 `nextCursor`。传原 `topic`、该 `nextCursor` 作为 `cursor` 和 `limit:2`（不传 `mode`），得到最后一个已发占位，`hasMore:false`。占位不是发送失败，不重发。
4. 要核对甲自己的正文，可用 `channel_read({"topic":"review-demo","mode":"recent","limit":3})`，三条均有正文，不改变已读位置。按用户要求退出时，在相应会话调用 `channel_manage({"action":"unsubscribe","topic":"review-demo"})`，该会话的订阅列表不再有此频道。

## 已读、分批和重复投递

- `unread` 读取成功就确认该页、推进当前会话的阅读位置，无另一个确认调用；不是预览。`start` 和 `recent` 只浏览历史。消息 `count` 与 `hasMore` 包含自己的已发记录，`unread` 只数仍未读的外来消息。新消息可在翻页时提交；`hasMore:false` 表示这一轮分页已结束，不表示之后没有新消息。此时如果有更新的未读，再用不带游标的 `unread`。
- `nextCursor` 是不可自行构造的续页凭证；目录和消息游标不能混用。未读游标属于原频道、会话和订阅状态；若另一读取推进位置导致游标过期，或退订重订后旧游标失效，从当前未读位置重新读取，不重发消息也不把已处理过的内容再执行一遍。若要对照已读过的原文，请查历史。
- 同一工具调用的重放可返回原发送回执；另发一次 `channel_post` 不是同一调用，正文相同仍可成为新消息并唤醒订阅者。成功后不要补发；结果不确定时先查该频道历史，核对作者、时间、消息内容及已知 `id`，不要盲重试。出现未订阅、未信任或环境不可用时先核对原环境和会话，不换另一个项目重投。
- 自动唤醒通知只是「有新消息」，不是任务证明，也不是追加授权。交接时写清对象、已有证据和下一步；默认只发有用的新信息，不回应纯确认。用户明确要求回复、确认或测试时对同一要求只回一次；无行动就结束，不循环互相唤醒。明确的角色扮演按用户规定的轮次、频率和停止条件进行。
