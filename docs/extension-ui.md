# pi 扩展在 Percho 中的 UI 能力

SDK 契约以 [backend 锁定的 `@earendil-works/pi-coding-agent` 1.7.0](../packages/backend/package.json) 为基线。主会话和生产子会话各自绑定 UI 与对话框宿主，`mode: "rpc"` 表示非 TUI 宿主，不代表通过 stdio RPC 通信，也不承诺终端组件兼容。

## 支持与降级

| 能力 | GUI 行为 |
|---|---|
| `select` / `input` / `editor` / `confirm` | 在所属会话的交互停靠槽显示；取消返回 `undefined`，`confirm` 返回 `false` |
| `timeout` / `AbortSignal` | backend 处理 `select` / `input` / `confirm` 的这两项选项；`editor` 没有 `opts`，终端的 `blockedKind` 不改变 GUI 或权限语义 |
| `notify` | 应用内 Toast，限流并合并同源同文，不是系统通知 |
| `setEditorText` / `pasteToEditor` | 更新所属会话草稿并提示来源；两者行为相同，不是系统粘贴 |
| `getEditorText` | 返回空串，不跨进程同步读取草稿 |
| `theme` / `setTheme` | 提供真实 SDK Theme 用于格式化，不等于 GUI 当前主题；切换明确返回失败，GUI 主题由宿主管理 |
| `custom()` | 返回 `undefined`，不渲染 ANSI 或 TUI 组件 |
| 状态栏、Widget、页眉页脚、标题、工作指示器、工具展开、补全/编辑器替换、原始终端输入 | 无 GUI 桥接；空值或无操作的具体返回见 `makeUiContext` |

独立宿主没注入对应回调时，按契约取消或无操作，不默认选第一项、不伪造输入。Toast 和草稿提示的来源只从调用栈推测，归因失败不显示，不能当作可信扩展身份。

## 链路与所有权

- backend `session/ui-context.ts` 是 SDK UI 适配单源；`session/extension-dialog-host.ts` 以会话和请求 ID 管理待答。超时、取消与会话关闭由 backend 结算，不依赖 renderer 倒计时；应答与撤卡走 shared IPC 契约，renderer 用 `DockSlot` / `InteractionDock` 展示。扩展错误进日志和可用的 trace。
- 普通 `confirm` **不是工具授权**，不经 `PermissionGate`；工具审批仍走独立的 `ApprovalDock`。本机重载或远端恢复连接时，通过待处理快照补回仍有效的审批、对话框和信任请求，不能等事件重发。
- 内置 `ask_user` 复用停靠槽，但不属于 `ExtensionUIContext`，第三方扩展仍只有四种对话框，子代理不继承此工具。backend 校验答案，无效则保持待答；用户关闭与停止信号/会话关闭的系统取消分开结算。见 [SDK 集成](sdk.md#子代理开发能力与边界)。

## 未覆盖的内容

`appendEntry` 自定义持久化条目和 `sendMessage` 的 custom 消息没有通用 GUI 渲染；持久化或进入模型上下文不等于可见。GUI 不接 `registerMarkdownTransformer`，也不直接执行 `renderCall` / `renderResult` / `renderShell` 等 TUI 渲染器，使用结构化结果和自己的组件。

## 验证

先跑 backend 的 `ui-context.test.ts`、`extension-dialog-host.test.ts`。`scripts/smoke-extension-dialogs.mts` 是离线 **SDK → backend 对话框宿主**冒烟，验证请求形状、代答、超时/信号和 `mode` / `hasUI`；不经过 Electron、IPC 或 renderer。运行独立 SDK 检查须在新进程导入 SDK 前设置私有 `PI_CODING_AGENT_DIR`，冒烟脚本另用系统临时目录 API 创建 agent 与 cwd，需将 `TMPDIR` 指向本次仓库内的私有临时目录。

桌面桥接用[隔离实例](ui-debugging.md)验证真实回答、主动取消、超时/信号、关闭会话、重载恢复、后台会话归属，以及普通确认不能代替工具审批。SDK 升级核对已安装包的 `dist/core/extensions/types.d.ts`、`runner.js` 和 RPC 宿主实现，不依赖固定行号。
