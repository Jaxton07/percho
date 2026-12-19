# 外部 Agent 角标 / External agent badge

1. 将此示例复制到 Percho 插件管理目录以外。在「设置 → 外观 → UI 插件」注册复制后的目录，并启用插件。打开聊天，角标应显示「等待数据」。
2. 在插件卡片的「编辑 → 外部数据」点击「打开数据目录」。复制打开的路径（不是插件源码目录）。
3. 在终端运行下方命令。角标会显示「正在运行」，约 3 秒后显示「已完成」。等待 30 秒不写新快照，角标会显示「快照已过期」。

Copy this example to a folder outside Percho's managed plugin directory. In **Settings → Appearance → UI Plugins**, register that copy and enable the plugin. Open a chat to see **Waiting for data**. Use **Edit → External data → Open data folder** and pass that folder (not the source folder) to the script. The badge goes from **Running** to **Completed** after about three seconds. After 30 seconds without a new snapshot, it shows **Stale snapshot**.

```sh
node write-feed.mjs "<plugin data folder>"
```

Run the command from the example folder, or use the full path to `write-feed.mjs`. The writer needs Node.js and replaces `feed-agents.json`; it does not launch an Agent.

写入方应先在同一数据目录写好临时文件，再重命名覆盖 `feed-agents.json`。每次发布完整的 UTF-8 JSON 对象（最多 64 KiB），不是增量事件。请勿写到源码目录，无须重建或重新加载插件。

Publish a full UTF-8 JSON object (up to 64 KiB) each time. Write a temporary file in the same data folder, then rename it over `feed-agents.json`. These are snapshots, not incremental events. No build or reload is needed.

```json
{
  "agents": [
    { "name": "Reviewer", "task": "Check proposed changes", "status": "running" }
  ]
}
```

The badge expects 1–8 agents, each with a unique nonblank `name` (up to 40 characters), a nonblank `task` (up to 160), and a `status` of `running` or `completed`. Names and tasks are rendered as plain text. The update time is the file's last write time, not a payload field.
