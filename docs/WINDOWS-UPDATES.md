# Windows 更新诊断与恢复

适用于 Windows 安装或更新失败。常规打包见[构建与验包](build-release.md)，已发布版本的处理见[发版流程](release.md)。

## 先保留证据，再恢复

1. 保存弹窗、原版本与目标版本、安装范围（当前用户/所有用户）、完整安装目录和 TEMP 路径；保存下述现有日志后取消本次安装，不反复重试。
2. 退出应用和安装器，重启 Windows，再从官方 Release 选**同一通道**的安装包并保持原安装范围。Beta 不连接正式更新源，须手动选对应 Beta 包，“关于”的最新 Release 链接不能代替通道核对。
3. 仍失败时，先备份[该通道的 agent 根](local-agent-storage.md)和实际 Electron userData，再通过 Windows 设置正常卸载、重装。不要手删用户数据或卸载登记、强制覆盖文件、强杀进程或绕过旧卸载器。已恢复的用户不为调查降级现有环境；复现用隔离设备或 VM。

## 日志在哪里

| 来源 | 路径与含义 |
|---|---|
| 应用 | 实际 Electron `userData` 下的 `update-diagnostics`，不是 agent 根。正式版沿用原 userData，Beta 默认用 `%APPDATA%\Percho Beta`；导出文件中的 `environment.userData` 是实际路径。`updater.jsonl` 同步记录检查、下载、交接、退出等事件，按 512 KiB 阈值轮转，留一份 `.1`。同目录的 `install-attempt.json` 记录安装交接；下次启动只观察运行版本，**未观察到目标版本不等于安装失败**。 |
| 正式版 NSIS | `%LOCALAPPDATA%\Percho\update-diagnostics\nsis.log` |
| Beta NSIS | `%LOCALAPPDATA%\Percho Beta\update-diagnostics\nsis.log` |

NSIS 日志为 UTF-16LE，按安装器产品名和运行账户写入；换管理员账号提权时按失败弹窗显示的路径取文件。目录不可写或旧包不带诊断时可能没有日志。日志记录阶段、安装范围与目录、旧卸载器启动错误或返回码及其登记路径；安装器初始化的目录和范围并非向导最终值。

能打开应用时，优先用 **设置 → 关于 → 导出更新诊断**；由用户选择 JSON 保存位置，不上传。正式版会尝试合并本账户的 NSIS 日志；Beta 导出不含 NSIS 日志，须另取。Windows 还会只读采集相关进程（名称、PID、父 PID、可执行路径）、名为 `Percho` 的卸载登记（不含 `Percho Beta`），以及安装目录最多 10,000 个文件的长路径样本。不采集进程命令行、环境、认证文件或会话。策略拒绝、权限不足或超时只记录采集错误，不调整系统策略；快照只代表导出当时。路径可能含用户名，分享前请检查。

## 如何解读

- “Percho 无法关闭”也可能是 electron-builder 在重试旧卸载器失败时复用的文案，不证明主进程仍存活。旧卸载器的返回码 2 不是 Windows 系统错误 2；卸载结果在重试循环结束后才记入，循环中可能没有结果行。
- 带诊断的新安装器能记录旧卸载器的最终结果，不能补写不含诊断的旧包日志，也不能据此定位旧卸载器内部失败文件。应用退出后看不到外部 NSIS 弹窗，只能记录 updater 已上报的错误；异常退出还可能让 updater 跳过自动安装。
- 要定位具体文件，可在隔离 Windows 环境用 Microsoft Process Monitor 捕获一次同通道“旧包 → 新包”更新，按新安装器 PID 和 `old-uninstaller.exe` 过滤，查看重命名、删除与进程退出。保留失败前后的成功操作，不把正常探测失败当根因；能打开文件不代表能重命名或删除。分享 PML 前检查个人路径。

## 工程验证

- 入口：`packages/desktop/src/main/updater.ts`、同目录的 `update-diagnostics.ts`、`packages/desktop/build/update-diagnostics.nsh` 和 `packages/desktop/resources/update-diagnostics/collect.ps1`。
- 在装好项目依赖的仓库根运行 `node scripts/check-windows-update-diagnostics.mjs`（无参数）。脚本用打包工具的 NSIS 编译隔离验证程序，只在 Windows 执行并检查只读 PowerShell 采集，不安装/卸载应用或修改注册表；产物在 `.local/tmp/windows-update-hook-check/`。非 Windows 不做执行验收；Windows CI 另走生产安装器打包。两项都不能证明原始升级故障已解决。
- 升级 electron-builder 时重核其卸载结果 hook：保留原错误标志、寄存器和退出语义。诊断失败不得改变安装决策。
