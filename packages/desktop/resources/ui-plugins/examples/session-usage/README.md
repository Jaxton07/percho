# 会话用量 / Session usage

将 `_examples/session-usage/` 复制到 Percho 插件管理目录之外。在「设置 → 外观 → UI 插件」注册这份外部副本并启用，在聊天区右上角查看当前会话的累计用量。不要直接注册或修改 `_examples/` 中由宿主维护的原件。示例只读取 `useHostData("sessionUsage")`，不传会话 ID，也不读取插件 store。

缓存读取或写入显示「—」表示旧后端未提供该值，和真实的 0 不同。费用是会话中记录的美元估算值，不是账单。这里的累计量与当前上下文窗口占用（`useContextUsage`）、套餐额度（`useQuota`）分别计算。

Copy `_examples/session-usage/` to a folder outside Percho’s managed plugins directory. Register and enable the copy in **Settings → Appearance → UI Plugins** to see cumulative usage for the active session in the upper-right corner of the chat. Do not register the host-managed original. A dash means the backend did not report that cache metric. The USD amount is the estimate recorded by the session, not an invoice.
