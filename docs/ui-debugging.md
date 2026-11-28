# UI 调试与验收

适用于 Electron 实机交互、截图和渲染问题。用 **CDP 页面截图，不用系统截图**：不依赖录屏权限或窗口无遮挡，并可确定性复现动画。

交互和性能的批量评测、独立记录、基线及历史趋势统一使用[性能评测入口](performance-testing.md)；下文用于专项交互排查。

## 启动与确认实例

macOS 上优先使用项目入口。构建与启动分开，先明确准备，再用返回的准备句柄启动：

```bash
node scripts/desktop-verification.mjs prepare
node scripts/desktop-verification.mjs prepared <返回的preparation>
node scripts/desktop-verification.mjs start '{"preparation":"<返回的preparation>"}'
node scripts/desktop-verification.mjs status <返回的handle>
node scripts/desktop-verification.mjs stop <返回的handle>
```

`prepare` 执行真实 `npm run build`，成功后在同一输出锁内冻结产物；失败保留实际退出码、日志路径和失败阶段，不能拿旧产物继续。
`start` 不构建；不传准备句柄时只冻结已有输出，并明确标记未经本入口构建。准备与实例各有独立目录，
已运行实例不读取公共 `out`，后续准备不会改写它的版本证据。输出摘要可与准备结果核对，来源提交仍标为未知，不能据当前 HEAD 宣称最新版。
同一仓库的入口准备和旧输出冻结共用最小互斥，冲突返回 busy；它不控制入口之外的手工构建。进程被强杀留下的 `output.lock` 不会自动抢占，须核对其中的 owner 后再清理。

两种模式都用独立 DEV 外壳、私有 agent/userData 和项目。默认 `production-file` 启动冻结的真实 `file://` 页面；
开发模式显式选择，不会互相回退：

```bash
node scripts/desktop-verification.mjs prepare '{"mode":"development"}'
node scripts/desktop-verification.mjs start '{"mode":"development","preparation":"<返回的preparation>"}'
```

开发模式使用该次冻结的主进程和 preload，renderer 由当前源码的独立 Vite 服务提供（包括热更新）；不宣称整个页面由产物摘要固定。
服务只监听随机本机端口，缓存和环境文件目录也在实例私有目录。状态、检查与停止都核对服务和 Electron 的实际归属，停止同时关闭两者。
修改主进程或 preload 后应重新准备并启动，不依赖 renderer 热更新。

返回 JSON 包含模式、句柄、实际目录/端口、产物摘要、就绪状态和清理结果。准备默认10分钟、启动90秒、页面检查30秒，
可分别通过对应操作的 `timeoutMs` 调整（上限15分钟、120秒、90秒）。页面可操作只说明基础设施就绪，
不代表业务验收通过；启动失败也保留句柄和诊断，清理未完成时须按该句柄重试停止。
查询和停止只接受本入口句柄，不接受外部端口/PID。已有 Dev 与正式版继续使用自己的入口。
主进程退出后 Vite 可能仍运行；`partial` 会列出仍存活的本次资源。`unresponsive` 表示主进程归属可核对但检查超时，
`page-error` 表示已核对主进程而页面不可验证。这些查询不沿用旧的页面就绪信息；按同一句柄停止并核对 `cleanup.completed`。
启动时目标列表可能已报告预期地址，而执行上下文仍处于 `about:blank`，须在启动截止内等实际地址与就绪条件全部满足。
`npm run test:desktop-verification` 会启动并关闭真实私有 Electron，需桌面环境；这不等同安装包或其他平台验收。

对该句柄检查、截图和读取证据：

```bash
node scripts/desktop-verification.mjs check <handle> '{"reload":true,"viewport":{"width":720,"height":650},"theme":"dark","reducedMotion":true,"expression":"({title:document.title})"}'
node scripts/desktop-verification.mjs read <handle> <返回的evidence> 0 8000
```

`check` 会重新核对所属页面；`reload` 等待新文档加载及真实可操作状态。`expression` 在该页面执行并等待异步结果，
只有显式返回 `{pass:true/false}` 才形成业务通过/失败结论，抛错记为业务失败。每次检查用 CDP 截图，返回本地 PNG 路径。
可选 `commands` 是最多 20 个 `{method,params}`，先于最终断言执行；仅支持 CDP `Input` 的输入/鼠标/键盘/触摸/滚动命令
和 `Runtime.evaluate`，不会接管外部目标。异步求值统一等待完成，不重试交互。

`theme` 设置颜色媒体偏好，实际页面主题、媒体偏好、视口及减少动画状态分别记录；显式选定主题的产品状态可能优先于媒体偏好。
网络证据来自本次检查启用的 CDP Network，控制台/异常也仅记录本次捕获范围；不覆盖连接前启动，不凭空列表宣称无外联。
每类诊断最多 128 项，URL 最多 512 字符，记录截断/省略；不采集请求头、响应正文、控制台参数或异常正文。
检查表达式主动返回的数据仍属于调用者选定的私有测试内容，勿返回凭据。

`read` 按 Unicode 字符偏移分段，默认 8000、最多 16000，返回 `next/hasMore`，停止后证据仍可读；不重跑检查。
证据内容超过上限会明确截断求值结果，不伪装完整。业务失败仍保留截图并允许查询/关闭；检查截止、取消或 CDP 请求超时则关闭自己，
避免未结束的交互继续运行。若清理失败，结果如实保留清理状态，仍应按句柄处理。

脚本直接复用同一入口，业务断言自行给出；不必重写外壳、端口、就绪和停止：

```js
import { start, stop } from "./scripts/desktop-verification/instance.mjs";
import { check, readEvidence } from "./scripts/desktop-verification/check.mjs";
const instance = await start(); // 只使用已有输出；更新源码后先显式 prepare
try {
  if (!instance.ok) throw new Error(JSON.stringify(instance.failure));
  const result = await check(instance.handle, { expression: "({pass:document.title.length>0})" });
  console.log(result, await readEvidence(instance.handle, result.evidence));
} finally {
  console.log(await stop(instance.handle)); // 核对 cleanup.completed，失败时保留句柄重试
}
```

完整图表业务示例：`node scripts/desktop-verification/chart-example.mjs`。它只创建自己的生产file实例和随机本机模型HTTP替身，
经真实SDK调用show_chart、读取真实会话文件、核验三根柱子的实际像素比例及图例点击，并关闭会话、重载页面、从搜索重开磁盘历史。
工具返回、保存、绘制分别验证；故意发送的混合类型四柱请求被拒绝，业务断言应失败，但仍保留真实截图与诊断。
最终JSON分别报告业务、证据引用和清理；证据可分段重读且停止后仍保留。脚本不构建、不收费、不复制凭据，
使用已有输出时仍只承诺该副本的摘要，不宣称对应当前源码、安装包/asar或其他平台原生通过。

在仓库根目录准备 `.local/tmp/<任务>/` 存日志、截图和夹具。启动：

```bash
node scripts/dev-desktop.mjs --remote-debugging-port=9224
```

该入口会使用带 DEV 角标、独立应用标识的开发外壳。不要改成根目录 `npm run dev -- --remote-debugging-port=9224`：嵌套 npm 会吞参数。需要 main inspector 的脚本还要按脚本头加入 `--inspect=9229`。

1. 启动前检查目标端口，记录本次进程 PID；启动后确认日志出现 DevTools listening、没有端口绑定失败。
2. CDP 连接后核对 `location.href` 与实际页面，`chrome-error://` 表示连到了错误页，不是业务组件不存在。
3. 测试结束关闭本次 Electron 及其 dev server，确认端口释放。只杀 electron-vite 包装进程可能留下 Electron；不要用宽泛的 `pkill -f Electron`，以免结束正式版。

开始输入前等待 `html[data-app-ready="true"]` 且 `#splash` 已移除。调用 `Page.reload` 后先等新页面的 `Page.loadEventFired`，再检查就绪标识；reload返回时旧文档可能仍然就绪，过早操作会被新页面启动恢复覆盖。开屏期间 React 节点已经存在，但 `#root` 的 `content-visibility: hidden` 会让焦点和输入无法到达；不能以查到按钮或输入节点作为可交互的证据。

验收首次数据准备时，等待 `html[data-startup-view="setup"] .startup-layout`，这时工作台尚未就绪，不能等 `data-app-ready`。已迁移用户应始终没有 `.startup-layout`；验证无闪屏须从首帧观察，而非只看启动完成后的截图。两种路径都应只有一个窗口和一次业务页面导航。

main 修改没有生效时先核对 `packages/desktop/out/main/index.js` 是否重建；改 store 后 HMR 可能留下旧订阅或实例。**最终验收用干净重启，不把 HMR 异常当产品结论。**

## 隔离与 seed

- dev agent dir：`~/.percho/agent-dev/`。
- 当前开发 userData：`~/Library/Application Support/@percho/desktop-dev/`；不要使用改名前的 `percho-dev/`。
- 路径逻辑以 `main/dev-agent-dir.ts` 为准；自定义隔离使用绝对 `PERCHO_AGENT_DIR` 和独立 `--user-data-dir`，脚本跟随同一根。首次未标记目标需明确采用；不能绕过启动页直接 seed 正式数据。详见[迁移与恢复](local-agent-storage.md)。
- `ui-state.json` 必须在实例停止后 seed，否则运行中的 persist 会覆盖。会话目录夹具通常也需重启才能读入。
- 工作区快照使用 `sessionWorkspace`，不再有 `tabs.json`；冷启动只恢复成员，不自动打开保存的 `activeFile`。验收时应确认新会话页持续保留，旧对话仍可手动打开。
- 尽量通过真实 UI 进入目标状态；不得直接修改正式配置、会话或凭证来凑验收场景。

## 现成工具

在仓库根目录执行：

```bash
node scripts/cdp-eval.mjs "location.href"
node scripts/shoot-sidebar.mjs both .local/tmp/ui-review
```

`cdp-shot.mjs` 用于页面截图；`shoot-sidebar.mjs` 是动画逐帧模板。专项脚本查 `scripts/check-*`、`verify-*`、`shoot-*` 的文件头，那里定义参数、退出码、夹具清理与安全前提。

对话导航和流式对照使用 `scripts/check-conversation-minimap.mjs --help`；固定合成历史在 `scripts/fixtures/conversation-minimap.mjs`，汇总用 `scripts/report-conversation-minimap.mjs`（只合并同版本、同构建模式的样本）。采集器先校验 `MINIMAP_OWNER`、agent/userData、源码目录与调试端口，不拥有也不关闭外部启动的 Electron，调用方必须负责清理。主进程合成事件经真实 preload/事件桥，不包括模型或网络耗时；切换动作到两次 rAF 不是 OS 最终呈现时间。

构建版使用 `scripts/prepare-conversation-minimap-host.mjs --help` 冻结到任务目录，再以采集器 `--module` 连接。诊断导出只追加到复制的 JS，不修改发布产物；当前外壳复制仅支持 macOS，结果属于 built-renderer，不等同签名安装包、Windows 或真实 SSH 验收。准备脚本也不拥有运行中的实例。

窗口被遮挡/最小化时 `document.hidden` 可能为 true，rAF 与滚动事件会停摆。脚本连接后先调用 `Emulation.setFocusEmulationEnabled({ enabled: true })`，不要让等待 rAF 的脚本无限挂住。

## 确定性截图

1. 触发目标状态，等 React 提交及布局稳定。合成 MouseEvent 可以触发 React 委托事件，但不能建立浏览器真实 `:hover`。
2. 动画优先按 CSS 两端取值、时长和缓动函数计算目标时刻，关闭过渡后写成 inline style 再截图。参考 `shoot-sidebar.mjs`；不要把全量 pause WAAPI 当通用办法，后台合成器可能不产新帧，截到旧图或空白。
3. 用 `Page.captureScreenshot`，clip 单位为 CSS px；输出像素 = clip × scale × DPR，通常 `scale: 1`，不要重复乘 Retina 倍率。
4. 复位只删除本脚本写入的 inline 属性，不用 `cssText = ""` 清掉 React 管理的变量；finally 恢复窗口、夹具、样式并关闭调试连接。

小区域 clip 偶发空白可用全窗截图核对；不要对已暂停动画的陈旧帧无休止重试。headless 截图可能不绘制滚动条，不能凭像素断言“没有滚动条”。

## 交互不能只靠截图证明

- **hover 与点击**：使用 CDP 真实鼠标。截图可能清 hover；下一次移动先离开一点再回来，同坐标 mouseMoved 不保证重算。拖动途中不要截图打断指针捕获，松手坐标保持在视口内。
- **点击命中**：用 `elementFromPoint`、实际点击结果与可交互元素边界验证；rect 看似正确不代表没有透明元素覆盖。
- **滚动归属**：发真实 wheel，核对哪个容器 scrollTop 变化；直接赋值 scrollTop 不能证明真实滚轮路径。嵌套滚动与 overscroll-behavior 可能吞掉事件。
- **窗口行为**：CDP 鼠标不驱动 `-webkit-app-region: drag` 的原生拖窗；人工确认。当前 Electron 不支持 `Browser.setWindowBounds` 时可用页面 `window.resizeTo` 调整尺寸。
- **状态夹具**：注入 store 使用完整对象形状，并在 finally 恢复；不能靠夹具绕过被测生产链路。contextBridge 的 `window.pi` 只读，不要指望赋值替换 IPC 来注入失败。
- **断言有效性**：异步操作等待实际完成屏障，不用固定 sleep 判断落盘；断言应能被反例击穿。环境不满足和业务断言失败分开报告。
- **性能**：固定样本、窗口和阶段，区分首次挂载、切会话、真实滚动补挂、图片解码；不要把模块基建堆占用全部算成会话成本。GC重开不等于物理冷盘，两次rAF不等于图片已解码或OS已呈现，包含关系的阶段不能相加。可分享报告不包含正文、图片、凭证或本机路径；专项复现步骤和阶段验收记录放对应change，不放长期文档。

## 原生窗口的特殊边界

- 持久化窗口位置/尺寸用 `getNormalBounds()`，不要把最大化尺寸写成下次普通窗口尺寸；退出前需同步兜底保存。
- macOS 首次 show 可能改写 x 坐标，恢复位置后要核对实际 bounds；窗口事件使用现有 `resize` / `move` 接线，不假设 macOS 会发 `resized` / `moved`。
- macOS 关窗是隐藏，退出才释放应用；Windows 退出确认不能无限依赖 renderer 应答，保留超时放行，防止页面卡死后无法退出。

## 常见定位入口

| 现象 | 先看 |
|---|---|
| 流式白屏/卡死 | console、renderer-watchdog、事件 trace；稳定 selector 与导入环 |
| 页面状态难复现 | `scripts/replay-trace.mts`，需要 UI 时用 `repro-full.mjs` |
| 切会话卡顿或上滑被拉回 | `MessageList.tsx`、`mount-window.ts`、浏览器滚动锚定；不要叠加多套补偿 |
| 浮层 rect 正确但显示不全 | mask 裁绘与 portal，见 [UI 规范](ui.md) |
| 带图发送后短暂空白 | 乐观用户气泡与附件预缩放，见 [SDK 集成](sdk.md) |
| 历史图成本或占位跳动 | `check-history-images.mjs`、历史图片资源层；必须覆盖 build 的 file:// 与 worker 链路 |

## 原生输入菜单

对话编辑菜单需将 renderer 本次请求与 Electron 原生 context-menu 的 frame、位置、editFlags 配对，不能只用合成 DOM 事件验证。原生菜单不在 CDP 页面树中；用 macOS 辅助功能实际选择菜单项，页面内容和选区仍由 CDP 核对，不使用系统截图。测试剪贴板前保存原始格式，结束恢复并删除备份，不打印内容。

Cocoa 可能先调用 popup 关闭回调，再派发所选菜单项的 click。菜单关闭不能立即撤销当前编辑目标；目标切换、只读变化、导航或新右键上下文必须独立失效。否则菜单看似可用但复制/粘贴会被关闭回调提前拦掉。
