# UI 调试与验收

实机交互与渲染用 **CDP 页面截图，不用系统截图**，不依赖录屏权限或窗口无遮挡。批量采样、基线和趋势用[性能评测入口](performance-testing.md)。

## 日常开发

手动调试优先使用已打开的 Percho Dev，否则在仓库根运行 `npm run dev`。开发版固定使用 [DEV 数据目录](local-agent-storage.md)，重启及切换 worktree 后仍可复用模型配置。不要给日常实例注入测试目录或写入测试夹具。

## 一次性验收

在 macOS 仓库根目录，用 `scripts/desktop-verification.mjs` 按五步操作。一次性验收不裸启动开发版、不复用正式或日常开发数据、不连固定端口。每步查看返回的 JSON，不把准备句柄、实例句柄和证据编号混用。

1. **准备产物。** 成功 (`ok: true`、`phase: "prepared"`) 后记录 `preparation` 和 `build.sha256`：

   ```bash
   node scripts/desktop-verification.mjs prepare
   ```

   这一步实际运行 `npm run build`，成功才在同一输出锁内冻结产物。失败查 `command`、日志和失败阶段，不回退旧产物。可用 `prepared "$PREPARATION"` 重读记录（同一入口）。锁不约束入口之外的手工构建；遇到 `busy` 等待，遗留锁先核对持有者，不直接抢占。

2. **启动并确认归属。** 用上一步的 `preparation` 启动，记录 `handle`（包括已分配句柄的失败）；确认 `phase: "ready"`、实际目录、页面与产物摘要符合预期：

   ```bash
   PREPARATION='填入 prepare 返回的 preparation'
   node scripts/desktop-verification.mjs start "{\"preparation\":\"$PREPARATION\"}"
   HANDLE='填入 start 返回的 handle'
   node scripts/desktop-verification.mjs status "$HANDLE"
   ```

   默认 `production-file` 运行冻结的 `file://` 页面。两种模式都用独立 DEV 外壳、私有项目、agent、userData 与随机本机端口。需热更新时，在 `prepare` 和 `start` 的 JSON 都显式传 `"mode":"development"`：冻结主进程和 preload，renderer 由实例自己的 Vite 服务从当前源码提供，不受产物摘要固定。改主进程或 preload 要重新准备和启动；最终验收用干净重启，不以 HMR 异常作产品结论。`start` 不构建；无准备句柄只冻结已有输出并标记未经本入口构建，摘要也不能证明来源是当前 HEAD。

3. **检查交互并采证。** 下例只截图，预期 `business: "not-checked"`。验功能时再加 `expression`，断言实际操作后的结果，不用页面存在或宽度非零充当成功条件：

   ```bash
   node scripts/desktop-verification.mjs check "$HANDLE" '{"reload":true,"viewport":{"width":720,"height":650},"theme":"dark","reducedMotion":true}'
   ```

   `check` 重新验明页面归属；`reload` 等新文档真正就绪。`commands` 可先执行至多 20 条白名单 `Input.*` 或 `Runtime.evaluate` 命令，不接管外部页面、不重试交互；求值会等待异步结果。`theme` 设的是媒体偏好，证据把它与实际主题分别记录。

4. **读取证据，分别下结论。** `check` 的 `ok` 表示本次检查与取证流程是否完成；CLI 退出码据 `ok`，不据业务结果。**仅 `ok: true` 且 `business: "passed"` 才算业务通过。** `{pass:true}` 得到 `passed`，`{pass:false}` 或最终断言抛错得到 `failed`（仍可 `ok: true` 并保留截图）；无布尔 `pass` 是 `not-checked`，文档变化使原断言失效也不能算通过。`start` / `status` 的就绪只证明基础设施可用。

   ```bash
   EVIDENCE='填入 check 返回的 evidence'
   node scripts/desktop-verification.mjs read "$HANDLE" "$EVIDENCE" 0 8000
   ```

   `check` 返回 CDP PNG 路径；`read` 按 Unicode 字符和 `next` / `hasMore` 分段读取，不重跑检查，停机后仍可读。网络、控制台和异常只覆盖本次连接后的捕获范围，空列表不证明无外联；记录有上限，不采集请求头、响应正文、控制台参数或异常正文。截图与表达式返回值仍可能包含私有内容，不使用真实凭据或正文作夹具。

5. **停止并核对清理。** 只关闭本次实例。停止成功后会自动移除实例内的应用副本、临时项目、用户数据和缓存。需要保留的结果请提前放入实例的 `evidence/` 目录。实例根目录的日志、状态和验收证据会保留，准备产物仍可供同轮其他实例复用。

   ```bash
   node scripts/desktop-verification.mjs stop "$HANDLE"
   ```

   核对 `cleanup.completed: true`；未完成时保留原句柄重试，不按端口/PID 接管进程、不宽泛杀 Electron。`partial` 表示还有进程（如 Vite）存活，`unresponsive` / `page-error` 不能沿用旧的页面就绪。检查取消、截止或 CDP 请求超时时入口会尝试停止；启动失败或中断也要核对清理结果。

`npm run test:desktop-verification` 会启动真实私有 Electron，须桌面环境；不等同于安装包、签名或其他平台验收。

## 隔离与 seed

- 本入口把实例及证据放在 `.local/tmp/desktop-verification/`，不继承用户配置或凭据。其他专项若必须自启，按[数据隔离](local-agent-storage.md#自定义路径与隔离测试)同时指定绝对 `PERCHO_AGENT_DIR` 和独立 `--user-data-dir`；写夹具前核对实际 agent、会话保存目录和 userData 都在本次实例内，无法核实则停止。不绕过首次采用确认，不写正式或共享开发数据。
- `ui-state.json` 只能在实例停机时 seed，运行中的持久化会覆盖；会话目录夹具也应在冷启动前准备。工作区使用 `sessionWorkspace`，冷启动恢复成员但不自动打开旧 `activeFile`；应保留新会话页，旧会话仍可手动打开。优先走真实 UI，不用夹具替代被测链路。

## 现成工具

- `node scripts/desktop-verification/chart-example.mjs` 用已有构建快照、私有实例和本机模型替身，经真实 SDK 分别核对图表工具结果、落盘、图例点击、像素和搜索重开。非法混合值的反例应得到 `business: "failed"`；示例总结果单独报告证据和清理。不构建、不复制凭据，不证明安装包或其他平台通过。
- 自写专项复用 `scripts/desktop-verification/instance.mjs` 的 `openPage` 等按句柄接口；不要照搬旧脚本的固定端口或默认数据目录。离线重放用 `scripts/replay-trace.mts` 显式传本次私有 trace 路径，不用 `--last` 查正式历史。
- 开始输入前确认实际 `location.href`（目标列表可能先于执行上下文更新）、`html[data-app-ready="true"]` 且 `#splash` 已移除；只查到 React 节点不算可交互。自己发 `Page.reload` 时先等新文档加载再等就绪，不操作即将被替换的旧文档。首次数据准备专项要在工作台就绪前观察 `html[data-startup-view="setup"] .startup-layout`，常规 `check` 等工作台，不适用；已迁移路径从首帧确认不挂载设置，两条路径均应只有一个窗口和一次页面导航。

## 确定性截图

1. 触发状态后等 React 提交和布局稳定；合成 DOM 鼠标事件不能建立真实 `:hover`。窗口隐藏时 rAF 可能停顿；自写 CDP 检查可先设 `Emulation.setFocusEmulationEnabled` 并为等待加截止。
2. 动画尽量按起止值、时长和缓动计算目标时刻，临时关闭过渡并写入该帧样式。不要通用暂停 WAAPI，后台合成器可能返回旧帧或空白。
3. `Page.captureScreenshot` 的 clip 单位是 CSS px，通常 `scale: 1`，别重复乘 DPR。裁剪偶发空白先核对全窗；headless 像素不能证明无滚动条。
4. 在 `finally` 只恢复本次改过的窗口、夹具和样式，关闭连接；不用 `cssText = ""` 清掉 React 管理的变量。

## 交互不能只靠截图证明

- **悬停、点击与拖动**：用真实 CDP 鼠标、`elementFromPoint` 和点击结果核对命中，rect 正确仍可能被透明层覆盖。截图可能清 hover，移开再移回；拖动途中不截图，松手在视口内。
- **滚动归属**：发真实 wheel，核对目标容器 `scrollTop`；直接赋值不能证明滚轮路径，嵌套滚动或 `overscroll-behavior` 可能吞事件。
- **原生窗口**：CDP 鼠标不驱动 `-webkit-app-region: drag`，需人工验证。`Browser.setWindowBounds` 不可用时，可用 `window.resizeTo` 调页面尺寸。
- **状态和断言**：注入状态须用完整对象并在 `finally` 恢复；`window.pi` 只读。异步操作等真实完成，不靠固定 sleep 断言落盘。性能按[评测口径](performance-testing.md)分阶段；两次 rAF 不证明图片解码或 OS 呈现，共享报告不带正文、图片、凭据或本机路径。

## 原生窗口的特殊边界

- 持久化位置/尺寸用 `getNormalBounds()`，退出前同步兜底。macOS 首次 `show` 可能改写 x 坐标，恢复后核对实际位置；用现有 `resize` / `move` 接线，不等 `resized` / `moved`。
- macOS 关窗隐藏，退出才释放应用；Windows 退出确认保留超时放行，避免 renderer 卡死时不能退出。

## 常见定位入口

| 现象 | 先看 |
|---|---|
| 流式白屏或卡死 | console、renderer-watchdog、事件 trace；检查稳定 selector 和导入环 |
| 切会话卡顿或上滑被拉回 | `MessageList.tsx`、`mount-window.ts` 和滚动锚点，别叠加补偿 |
| 浮层位置正确却显示不全 | mask 裁剪和 portal，见 [UI 规范](ui.md) |
| 带图发送短暂空白、历史图占位跳动 | 先区分[发送时的真实附件与历史展示](session-images.md#模型输入与历史展示分开)；历史图还要验收构建版 `file://` 的 worker 链路 |

## 原生输入菜单

编辑菜单需将 renderer 请求与 Electron 原生 context-menu 的 frame、位置、editFlags 配对。原生菜单不在 CDP 页面树中；用 macOS 辅助功能实际选菜单项，页面内容与选区由 CDP 核对。测试剪贴板前备份原格式，完成后恢复、删除备份，不打印内容。

Cocoa 可能先回调菜单关闭、再执行所选项的 click，不能在关闭回调立即撤掉编辑目标；目标切换、只读变化、导航和新右键上下文须各自使旧目标失效。
