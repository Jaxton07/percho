# 开发导航

知道入口就直接读源码。表中按任务选一行，不是实施前的阅读清单。只有症状、还不知道查哪一层时，从[排障入口](PITFALLS.md)开始。

## 专题

| 正在解决的问题 | 查这里 |
|---|---|
| 哪一层拥有会话状态、历史或跨进程契约？ | [架构与数据边界](architecture.md) |
| Agent 如何按需了解产品和复杂工具？ | [随包手册](../packages/backend/agent-docs/overview.md)；分发见[构建边界](build-release.md#必须保留的构建边界) |
| SDK 如何绑定、关闭、压缩或升级？ | [SDK 集成](sdk.md)；扩展弹窗与终端能力降级另见[扩展 UI](extension-ui.md) |
| 界面该遵循哪些视觉和交互规则？如何复用图标？ | [UI 规范](ui.md) · [图标组件](ui.md#图标组件) |
| 要启动隔离实例、验证真实点击或截图？ | [桌面验收](ui-debugging.md)；比较性能或保留基线用[性能评测](performance-testing.md) |
| 数据属于哪个目录，能否迁移、备份或恢复？ | [本机数据隔离与迁移](local-agent-storage.md)；会话图片的归属见[会话图片](session-images.md) |
| 远端运行包、SSH 连接或断线如何恢复？ | [远端开发](ssh-remote.md) |
| 本机打包、公开发布或更新失败？ | [构建与验包](build-release.md) / [发版流程](release.md) / [Windows 更新恢复](WINDOWS-UPDATES.md) |
| 整理本地议题、统一术语或记录架构取舍？ | [议题与分类](agents/issue-tracker.md) / [领域约定](agents/domain.md) |

## 代码入口

下表的 backend、shared、desktop 路径相对各包的 `src/`；renderer 路径相对 `packages/desktop/src/renderer/src/`。

| 想改什么 | 从哪里跟调用链 |
|---|---|
| 跨进程调用与事件 | shared `ipc-channels.ts` → desktop `main/ipc/`、`preload/` |
| 创建、打开、卸载、归档会话 | backend `pi-backend.ts`、`session/`；renderer `stores/session-loading.ts`、`session-navigation.ts` |
| 会话目标（/goal） | backend `session/goal.ts`、`goal-model.ts`；renderer `components/composer/goal-start.ts`、`components/chat/GoalPanel.tsx`；[结算边界](sdk.md#运行结束与自动投递) |
| 目录、工作区、历史回放 | renderer `stores/session-catalog.ts`、`session-workspace.ts`、`transcript.ts`；回放来源在 backend `session/messages.ts` |
| 听写、朗读、识别效果与资源占用 | [本地语音安装与使用](local-speech.md)、[独立运行时和评测工具](https://github.com/Jaxton07/percho-audio)、[301 句评测报告](https://github.com/Jaxton07/percho-audio/blob/main/docs/local-tts-evaluation.md) |
| 输入与消息展示 | renderer `components/composer/`、`components/chat/`；消息派生共用 shared `transcript/` |
| 权限、信任、工具与协作 | backend `permissions/`、`project/`、`tools/`；频道及子代理自动投递看 `session/automatic-delivery.ts` |
| 本机长期记忆、管理员和历史回溯 | shared `memory.ts`、backend `memory/`、renderer `components/settings/MemoryPanel.tsx`，见[长期记忆验收](memory-evaluation.md) |
| 本机定时任务、运行历史 | shared `schedule-time.ts`、`scheduled-tasks.ts`；backend `schedule/`；renderer `stores/scheduled-tasks.ts`、`components/scheduled/`；桌面电源和通知看 `main/index.ts`、`main/task-notifications.ts` |
| 模型、登录、MCP 与设置 | backend `settings/`、`mcp/`；renderer `components/settings/` |
| 窗口、更新、界面插件 | desktop `main/window.ts`、`main/updater.ts`、`main/ui-plugins/`；插件渲染在 renderer `plugins/` |
| SSH 环境路由、局域网访问 | backend `runtime/`、`lan/`；desktop `main/environment-router.ts`、`main/lan.ts` |

专项脚本不是默认安全的测试入口：有的需要真实服务，有的连接固定调试端口。SDK 冒烟先隔离 agent 目录；桌面验收用上面的实例手册，不对任意已运行窗口取证。
