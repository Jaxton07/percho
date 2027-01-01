# Percho UI 插件开发规范（SPEC）

> 本文件随 Percho 桌面端分发到当前实例的 `userData/ui-plugins/`，是 agent 编写 UI 插件的权威依据。以桌面会话提示里的 `SPEC.md` 绝对路径为准；其所在目录就是该实例的插件根。
> 配套类型声明：同目录 `percho-ui.d.ts`（与宿主 `window.PerchoUI` 暴露清单**逐名一致**）。完整示例在同目录的 `_examples/`。
> `~/.percho/ui-plugins` 只是兼容链接，可能不存在或指向其他实例。Beta 或设置了 `PERCHO_AGENT_DIR` 的实例不创建该链接；插件根由应用的 `userData` 决定，不由 Agent 数据目录决定。

## 1. 什么是 UI 插件

Percho 的某些前端组件是**可替换的命名槽位（Slot）**。插件 = `userData/ui-plugins/<name>/` 目录下的一个 TSX 包，构建在宿主 main 进程完成，产物在应用内运行，替换默认组件渲染。插件与宿主**共享同一个 React 实例**。

```
my-plugin/
├── plugin.json        # 清单（必需）
├── src/index.tsx      # 入口源码（agent 写的就是这个）
└── dist/index.js      # 构建产物（宿主生成，不要手改）
```

## 2. 槽位目录 v1 与 props 契约

| 槽位名 | props | 默认组件 |
|---|---|---|
| `chat.subagent-card` | `{ runs: SubagentRunUi[] }` | 子代理独立行（状态点 + 名称 + 点击打开子会话） |
| `chat.todo-panel` | `{}` | 任务列表面板（右上角胶囊，内部自行取数） |

```ts
interface SubagentRunSummary {
	changedFiles: Array<{ path: string; added: number; removed: number }>;
	/** 旧记录可能没有 outcome。仅 succeeded 表示已确认成功。 */
	commands: Array<{
		command: string;
		isError: boolean;
		outcome?: "succeeded" | "failed" | "interrupted" | "unknown";
	}>;
	failedCommands: number;
	durationMs: number;
}

interface SubagentRunUi {
	shortId?: string;
	title?: string;
	key: string;
	agent: string;
	task?: string;
	status:
		| "running"
		| "done"
		| "error"
		| "queued"
		| "aborted"
		| "starting"
		| "cancelling"
		| "interrupted"
		| "waiting"
		| "retrying";
	summary?: SubagentRunSummary;
	index?: number;
	model?: string;
	thinkingLevel?: string;
	tokens?: number;
	exitCode?: number;
	artifactsDir?: string;
	sessionFile?: string;
}
```

`manifest.slots` 的 value 是入口 bundle 的**具名导出名**（一个插件可覆盖多个槽位）：

```json
{
	"name": "my-subagent-card",
	"version": "0.1.0",
	"displayName": "子代理卡",
	"description": "自定义子代理运行摘要",
	"perchoUi": 1,
	"main": "src/index.tsx",
	"slots": { "chat.subagent-card": "SubagentCard" }
}
```

字段规则（任一不满足 → 插件标记「清单无效」，不加载）：
- `name`：必填，`/^[a-z0-9][a-z0-9-]*$/`，**必须与目录名一致**；
- `perchoUi`：必填，宿主契约版本，当前只接受 `1`；
- `main`：必填，插件目录内相对路径，**禁止 `..` 穿越**；后缀 `.ts/.tsx/.js/.jsx`；
- `slots`：替换组件时填写，key 必须是上表槽位名，value 是具名导出名；`slots`、`contributions` 或 `headless: true` 至少声明一类；
- `version` / `displayName` / `description`：可选展示字段；
- `settings`：可选的宿主编辑字段数组，见 §12；它不替代 `slots`、`contributions` 或 `headless`。

## 3. 可用导入（两个虚拟模块 + 静态图片资产）

只使用宿主支持的模块和插件目录内的相对导入：

```ts
import { useState, memo } from "react";                 // JSX 也会自动使用 react/jsx-runtime
import { components, hooks } from "@percho/plugin-api"; // Button 与 useT 分别在 components 与 hooks 中
import idleUrl from "./assets/idle.png";                // 插件目录内图片资产（见下）
```

**图片与音频资产**：相对路径导入图片（`.png` / `.webp` / `.gif` / `.jpg` / `.jpeg`）与音频（`.mp3` / `.m4a` / `.aac` / `.ogg` / `.wav`），构建器把文件内联为带媒体类型的 `data:` URL（默认导出 = URL），CSP `img-src` 与 `media-src` 均放行 `data:`（音频用 `new Audio(url)` 播放）。
适合桌宠立绘、雪碧图、语音提醒/音效等场景。纪律：
- 只接受插件目录内的**相对路径**（`./` 或 `../` 开头但不得穿出插件目录）；裸导入图片/音频包名仍失败；
- 体积即产物体积（base64 再 +33%）：图片先缩到实际显示尺寸的 2x（Retina）再导入，5 张 760px PNG ≈ 2MB 产物是可接受上限量级；音频建议有损格式（几秒语音的 mp3/m4a 约几十 KB，wav 动辄几 MB）；
- 资产改动同样触发热重载（watch 覆盖整个插件目录，除 dist/）。

**硬约束**：

- ❌ 禁止 import 任何其他 npm 包（构建器只重写上述四个 specifier，其余裸导入构建直接失败）；
- ❌ 禁止 Node API（`process`/`fs`/`path`/`require` 等都不存在——代码跑在浏览器沙箱渲染进程）；
- ❌ 禁止 `fetch`/网络请求、`localStorage`（宿主未授权，且 CSP 会拦）；需要跨重启记住的小状态用 `usePluginState`（见 §4）；
- ❌ 禁止直接访问 `window.pi` 做任何 IPC 调用（公开契约约定只使用 `window.PerchoUI`；这不是隔离沙箱，不能据此声称插件无法访问其他工作台数据）；
- ✅ 允许 `window.PerchoUI` 的 hooks 取宿主 store 数据（如 todo 面板替换）。

本机获准 UI 插件是整个工作台的受信代码，可读取本机与远端内容；项目切换不形成隔离。首次引入远端内容（含离线导航缓存）前，旧信任必须经用户确认扩大到整个工作台。只加载本机安装的 UI 代码，不从远端自动加载界面插件。LAN 仍只展示本机后端按既有规则允许的数据。

## 4. `@percho/plugin-api` 导出清单

```ts
export const version;                       // 宿主 API 版本（1）
export const components: {                  // 宿主精选组件（复用，不重造轮子）
	Button; Dropdown; Tooltip; Markdown; ImagePreview;
};
export const helpers: {
	summarizeArgs(args: string): string;    // 参数摘要（取 command/path/url，流式容错）
	displayToolName(name: string): string;  // 内置工具名跟随宿主语言，第三方工具名原样保留
	subscribeTaskOutcome(listener: (outcome: { source: "session" | "scheduled"; status: "completed" | "failed"; sessionId?: string }) => void): () => void;
};
export const hooks: {
	useT(): (key: string, params?) => string; // i18n（key 用宿主既有字典，如 "message.working"）
	useContextUsage(sessionId: string | null): ContextUsageInfo | null; // 上下文用量（圆环数据）
	useQuota(): QuotaInfo | null;      // opencode-go 套餐额度（全局；null = 无订阅，插件应隐藏）
	useLanguage(): "zh" | "en";       // 插件自有文案跟随中英
	// 持久化小状态（按插件名分区），用法同 useState
	usePluginState<T>(key: string, fallback: T): [T, (next: T | ((prev: T) => T)) => void, boolean /* ready */];
	usePluginFeed(feed: string): UiPluginFeedSnapshot;       // 当前插件声明的本机外部 JSON
	useHostData(source: "sessionUsage"): SessionUsageResult; // 当前活跃会话累计用量
};
export const stores: {                      // 宿主 zustand store（与宿主同一实例）
	useTranscriptStore; useSessionsStore; useUiStore; useProjectsStore; useSettingsStore;
	useUiPreferencesStore;                   // 应用级 UI 偏好（ui-state.json 持久化：轨道/中央动画等开关）
};
```

`react` 的完整导出（`Children`/`Component`/`memo`/`useEffect` 等全部 hooks）也可用，见 `percho-ui.d.ts`。

### `usePluginState`：记住位置、开关等小状态

```tsx
const [pos, setPos, ready] = usePluginState("position", { x: 0, y: 0 });
// 等 ready，校验读回的值并夹紧到当前视口，再显示并开放交互。
// 拖动中只更新本地画面，松手时 setPos(最终位置) 存一次。
```

- 公开 Hook 按宿主提供的插件名分区，保存到 `userData/ui-plugin-state/<插件名>.json`。主进程仅允许已启用且受信的有效插件读写状态；不满足时读到空、写入被拒。这是公开接口的分区约定，不是插件间的安全沙箱。
- key 必须以字母或数字开头，最长 64 个字符（`[A-Za-z0-9._-]`）；每个插件最多 64 个 key，整份 JSON 以 UTF-8 编码计最多 64 KiB。值遵循 `JSON.stringify` 的语义（如 Date 变为字符串，循环引用或 BigInt 不可序列化）。传 `undefined` 或让 updater 返回 `undefined` 删除该 key（类型应包含 `undefined`）；`null` 是会保存的 JSON 值。
- setter 乐观更新本地状态，渲染进程按 microtask 批次提交写入；主进程按插件缓存状态供读取，各插件的写入在 300 ms 内合并。应用正常退出时等待主进程已接收的写入；强制退出或写入尚未送达主进程时，不保证保存。
- `ready` 表示初始读取已结束，不是保存回执。读回缺失或读取失败时使用 fallback；不要把读回的旧值直接当成当前类型，应校验后再使用。保存失败时，当前页面可继续显示乐观值；手动修改状态文件要重启后才会重新读取。
- 只能在插件组件中调用（无头插件的 `activate()` 里不可用）。状态文件是明文 JSON，不得存密钥、会话内容或其他私密数据。

### `usePluginFeed`：显示外部程序状态

- 在 `plugin.json` 的 `feeds` 数组声明名称，例如 `["agents"]`。最多 16 个，不重复，名称匹配 `[a-z0-9][a-z0-9_-]{0,47}`。用 `usePluginFeed("agents")` 在组件内订阅，不传路径；无头插件不可用。
- 启用并授权后，插件卡片「编辑 → 外部数据 → 打开数据目录」显示宿主管理的**本机**目录及预期文件名（如 `feed-agents.json`）。不是源码目录，不跨 SSH。停用再启用、重启和热重载保留路径；从插件菜单删除后同名重装分配新目录，外部写入方需重新选路径，旧文件不会被删除。要重新分配目录，请使用插件菜单删除，不要用手动替换同名源码目录来重置安装。
- 外部程序应在同目录写临时文件，再重命名覆盖目标，发布一份完整 UTF-8 JSON **对象**（最大 64 KiB，嵌套深度不超过 32），不是事件队列。宿主只读预期的普通文件，不跟随链接，合并短时间内的更新；连续写入时仍会推进，不触发插件重建。业务字段由插件校验，外来文本不要当 HTML、代码或指令执行。
- `loading` 表示宿主正在核验订阅和读取初始快照；`waiting` 表示已确认没有文件；`ready` 带 `data` 和 `updatedAt`（文件最近写入时间，Unix 毫秒）；`unavailable` 带不可用原因（未声明、未启用/授权、监听异常或订阅达到上限）；`error` 带读失败、文件过大或 JSON 无效原因。只有 `ready` 带数据。有效快照恢复后自动更新；是否过期由插件按时间判断，别把空值或过期快照显示成「空闲」。参见 `_examples/external-agents/` 的角标和写入脚本。

### `subscribeTaskOutcome`：监听本次运行的结果

这是命令式订阅，无头插件也可使用；停用时应调用返回的退订函数。只收到已确认的完成或失败，不回放历史、不依赖系统通知偏好。`source` 区分普通会话和定时任务。不提供消息内容；失败发生在创建执行会话之前时可能没有 `sessionId`。

### `useHostData`：显示当前会话累计用量

- `useHostData("sessionUsage")` 只读取工作台活跃且可用的会话，随本机/SSH 路由切换。不接受会话 ID，不主动打开历史，不查询其他项目。多个组件共用查询；工作结束或单独执行的手动压缩完成后刷新，轮内自动压缩并入轮末，流式输出不刷新。
- `ready` 的 `data` 包含 `inputTokens`、`outputTokens`、`cacheReadTokens`、`cacheWriteTokens`、`cost`。缓存字段为 `null` 表示后端未提供，不是零；`cost` 是会话记录的估算美元费用，不是实付账单。外层 `updatedAt` 为本次成功查询时间（Unix 毫秒），`refreshing` 表示同一会话正在刷新。其他状态为 `loading`、`unavailable`（无可用会话或环境）、`error`（查询失败）；均不携带旧值。
- 这是**累计用量**，不是 `useContextUsage` 的上下文占用，也不是 `useQuota` 的套餐额度。参见 `_examples/session-usage/`。两个新 hook 都是工作台插件的只读契约，不新增通用 IPC、任意文件访问或安全沙箱。

## 5. 样式纪律（强制）

- **一律语义 token**：`bg-canvas` / `bg-surface` / `bg-hover` / `text-ink` / `text-ink-2` / `text-ink-dim` / `text-ink-faint` / `border-border` / `shadow-soft` / `shadow-pop` / `text-accent` 等（宿主 Tailwind 已全局注册）。**禁写死 zinc/white/black 等裸色值**——深浅主题都要检查一遍，插件必须两态可读；
- 动画：加 `motion-reduce:` 退化（如 `motion-reduce:transition-none`），尊重系统减少动态；
- 圆角/字号跟随宿主既有组件习惯（`rounded-lg`、`text-[13px]` 等），不要引入突兀的大块面；
- 状态色（成功/失败/进行中）用宿主既有语义（`text-green-500` / `text-red-500` / `text-accent`）。

## 6. 性能

- 导出的组件**必须 `React.memo` 包裹**（槽位在每条消息的热路径上渲染，memo 可跳过无关注入重渲）；
- 不要在渲染里做重计算（`useMemo` 缓存派生值）；流式输出更新频繁，保持组件轻量。

## 7. 热重载流程

启用受信插件时宿主会构建源码；注册但未启用的插件不会自动构建。已启用、受信的插件保存 `src/` 或 `plugin.json` 后自动重建并热更新，无需重启。构建失败时设置面板显示错误，并在有旧产物时继续使用旧版。

## 8. 完整示例

`_examples/token-meter/`、`_examples/overlay-pet/` 与 `_examples/desktop-pet/` 随包分发（下划线开头不被当插件扫描），演示状态订阅、语义样式和区域贡献。工具卡使用内置展示，不提供替换槽位；未知槽位使整个清单无效，不部分加载，也不改写用户插件文件。

## 9. 交付闭环（agent 标准流程）

1. 按桌面会话提示的绝对路径读取本 SPEC 和同目录的 `percho-ui.d.ts`；若没有可核实的路径，请用户在当前桌面的「设置 → 外观 → UI 插件」点「打开目录」确认，勿猜测路径或用其他实例副本。
2. 在插件根下新建 `<name>/plugin.json` 和入口源码（如 `<name>/src/index.tsx`），不要在 `_examples/` 下直接开发。
3. 保存清单和源码。插件根之外的本地目录可点「注册插件」选择；宿主会复制目录，不自动启用。第三方插件可从插件菜单删除；
4. **引导用户去「设置 → 外观 → UI 插件」启用该插件**，第三方插件首次启用时确认工作台级信任，agent 无权代劳。宿主在启用时构建，若失败按错误修正语法或导入；
5. 用户确认替换生效后，迭代样式时直接改宿主插件目录中的 `src/index.tsx`，保存即可热更新。

## 10. Region/Contribution：往页面加挂新组件（Phase 3）

Slot 是「替换」，Region/Contribution 是「新增」：插件可以在宿主界面的固定区域加挂组件，或声明独立的桌面桌宠。一个区域可挂多个贡献，同一插件可同时声明 `slots` 与 `contributions`。应用内贡献无 props，从 `window.PerchoUI.stores` / `hooks` 取数据；`desktop.pet` 的 props 见 §10.5。

### 10.1 区域目录 v1 与 manifest

| 区域 | 挂载点 | 定位语义 | 典型用途 |
|---|---|---|---|
| `app.background` | App 根、内容列之前 | 绝对填充 z-0 | 动态背景 |
| `app.overlay` | App 根、内容列之后、弹窗之前 | 每贡献一个 `fixed inset-0 z-20` 容器 + anchor 九宫格对齐 | 应用内悬浮物 |
| `desktop.pet` | 独立透明桌面窗口 | 宿主管理命中、拖放、缩放与位置记忆 | 系统桌面上的桌宠 |
| `chat.corner.top-left` / `top-right` / `bottom-left` / `bottom-right` | 聊天区 main 内 | `absolute z-20` 同角纵向堆叠（顺序=启用先后） | 小部件 |
| `composer.footer` | 输入框底部工具行（ContextRing 旁） | 行内横向排列（宿主 flex 行内，不包定位容器） | 额度圆环等行内小部件 |
| `settings.panel` | 设置弹窗 | 独立分类页（分类标题 = `title`） | 插件配置页 |

应用内 z 序：背景 0 < 内容 10 < overlay 20 < 设置弹窗 40 < 信任弹窗/全屏预览 50。**应用内插件层永在弹窗之下**。

```json
{
	"name": "my-pet",
	"perchoUi": 1,
	"main": "src/index.tsx",
	"contributions": [
		{ "id": "pet", "region": "app.overlay", "anchor": "bottom-right", "export": "Pet", "title": "桌宠" }
	]
}
```

字段规则（`slots`、`contributions` 或 `headless: true` 至少声明一类）：
- `id`：必填 slug（`/^[a-z0-9][a-z0-9-]*$/`），插件内唯一；
- `region`：必填，∈ 上表区域；未知区域由宿主告警并忽略该条（不判无效）；
- `export`：必填，入口 bundle 的具名导出名；
- `anchor`：仅 `app.overlay` 有意义，九宫格枚举 `top-left/top-center/top-right/center-left/center/center-right/bottom-left/bottom-center/bottom-right`，缺省 `bottom-right`；其他区域忽略该字段；
- `title`：可选展示名（`settings.panel` 用作设置分类标题，`desktop.pet` 用于区分桌宠）；
- `pet`：仅 `desktop.pet` 必填，其他区域忽略。

### 10.2 三条硬纪律

1. **pointer-events**：overlay / background / corner 容器一律 `pointer-events-none`（不挡宿主交互）；插件需要交互的子树自己开 `pointer-events-auto`（如宠物本体）；
2. **性能**：常驻动画只走 CSS transform/opacity（合成器线程）；`prefers-reduced-motion` 必须退化（如 `@media (prefers-reduced-motion: reduce) { … animation: none }`）；禁主线程重计算；
3. **可见性**：`app.background` 在默认不透明界面下**不可见**（与自定义背景图同规则）——氛围光效请走 `app.overlay` + 半透明渐变 / `mix-blend-mode`，不要写看不见的插件。

### 10.3 其他约定

- `chat.corner.top-right` 与任务列表面板（TodoPanel）同角：宿主容器已预留 `pt-12` 偏移，贡献堆在面板下方；面板展开（完整列表）时可能遮挡贡献，属预期；
- 同角多贡献纵向堆叠，顺序 = 启用先后（先启用的在上）；
- `settings.panel` 贡献渲染为设置弹窗的独立分类（分类 id `plugin:<name>:<cid>`，标题 = `title`），仍只在插件受信且启用后可用，也会出现在该插件卡片的编辑页。它与 `settings` 声明式编辑字段相互独立；
- 排查：贡献根元素外层的宿主容器挂 `data-plugin="<name>"` 属性（插件无需自己做）；
- **内置插件**：仅宿主随包目录中的插件免工作台信任确认，直接从随包源码构建到内存，不运行用户目录中的同名源码或 `dist`。旧版导出的同名副本保留但不生效；定制时复制到新目录并更改清单 `name`，作为第三方插件启用。仅随包清单可用 `defaultEnabled: true` 指定默认开启，用户手动开关优先。
- 新 hooks（`percho-ui.d.ts` 已声明）：`useContextUsage(sessionId)` 返回 `{ tokens, contextWindow, percent }`（事件驱动刷新，token 仪表盘用）；`useQuota()` 返回 `{ windows, updatedAt, error? }`（全局额度，无 key/无订阅返回 null，turn 结束刷新 + 60s 轮询，额度圆环用）；`useLanguage()` 返回 `"zh" | "en"`（插件自有文案跟随中英）。
- `composer.footer` 行内区域：挂在 ContextRing 旁的 flex 行内，贡献组件无 props；需要悬停交互的子树自己开 `pointer-events-auto`（Tooltip 内部已处理）。

### 10.4 示例

`_examples/overlay-pet/` 演示应用内悬浮物，`_examples/desktop-pet/` 演示系统桌面桌宠，`_examples/token-meter/` 演示 `useContextUsage` + `chat.corner.top-right`。要试用示例，复制到插件根下的新目录，并让清单 `name` 与目录名一致，再按 §9 启用。

### 10.5 桌面桌宠

`desktop.pet` 不在工作台中重复显示，也不回退到 `app.overlay`。每个获授权且启用的贡献对应一个不抢焦点的透明小窗；宿主管理拖拽、点击、穿透、缩放、跨屏和位置记忆。宿主会为每个受支持的桌宠自动提供大小控件；无需在 `settings` 重复声明。用户可在启用后通过「设置 → 外观 → UI 插件」的插件卡片编辑页调整大小；无法可靠放置桌宠的平台会在该条目提示。

```json
{
	"name": "desktop-pet",
	"perchoUi": 1,
	"main": "src/index.tsx",
	"contributions": [
		{
			"id": "pet",
			"region": "desktop.pet",
			"export": "Pet",
			"title": "小菱",
			"pet": {
				"width": 72,
				"height": 72,
				"padding": 16,
				"hitArea": "50% 0%, 100% 50%, 50% 100%, 0% 50%"
			}
		}
	]
}
```

- `id` 最长 48 字符；位置和尺寸按插件及贡献 ID 记忆，请保持 ID 稳定。
- `width`、`height` 是角色在默认比例下的逻辑宽高，均为 32–640 的整数。`padding` 是四边等宽的动画留白，数值 0–96；不计入角色宽高或交互区。
- `hitArea` 是角色矩形内的百分比坐标对，以逗号分隔，不写外层 `polygon(...)`。须有 3–64 个不同顶点，各坐标在 0–100% 内，不能自交、重叠或退化。按角色稳定轮廓取点，装饰和透明留白不应拦截输入。
- `export` 指向具名 React 组件。可从 `@percho/plugin-api` 导入其 props 类型：

```ts
export interface DesktopPetProps {
	working: boolean;
	dragging: boolean;
	clickCount: number;
	velocityX: number;
	cursor?: { x: number; y: number };
	lastClick?: { x: number; y: number };
	activity?: "idle" | "thinking" | "typing" | "waiting" | "retrying" | "done" | "error";
	setMenu?: (items: { label: string; run: () => void }[]) => void;
	reducedMotion: boolean;
}
```

`reducedMotion` 跟随系统减少动态效果的偏好。`working` 表示工作台当前活跃会话正在工作；没有活跃会话时为 `false`。`dragging` 表示手势已越过 5 DIP 的轻点阈值。`clickCount` 初始为 0，每次轻点加 1，拖动结束不会计作轻点。`velocityX` 是逐次指针移动的水平 DIP 增量（向右为正），手势结束归 0。

可选字段兼容旧插件。`cursor` 是角色内的悬停位置，离开或开始拖动后清空。`lastClick` 随轻点计数更新，键盘触发时为空。两者均以角色左上角为原点，宽高归一化到 0–1，与缩放无关。`activity` 仅提供当前会话的状态，不含消息内容，完成与出错短暂呈现。用 effect 调用 `setMenu` 注册最多 12 个右键动作，每项标签限 80 字符，传空数组可撤销。宿主只将标签交给系统菜单。

组件使用宿主提供的相对定位容器（默认角色宽高），用 `width: 100%` / `height: 100%` 填充；宿主统一缩放角色与留白。组件通过 React portal 挂载到独立窗口，用内联 style 或命名隔离的 `<style>`；不要依赖 Tailwind、工作台全局样式或 CSS 变量。可以用 `useLanguage()`，工作状态直接消费 props。宿主捕获所有指针，呈现子树是 `pointer-events: none`；不要开启子树指针事件、自行监听输入、定位系统窗口或记录桌宠位置。动画应尊重 `prefers-reduced-motion`。

## 11. 无头插件（Phase 4）：不渲染任何组件的常驻副作用

Slot 是「替换组件」，Contribution 是「加挂组件」，Headless 是「零组件」：插件只提供一段常驻逻辑（订阅宿主 store、定时器、播放音频……），适合语音提醒、状态监控、通知桥接类功能。manifest 声明 `"headless": true`（与 slots/contributions 至少其一，可并存——同一插件既替换组件又跑副作用）：

```json
{
	"name": "voice-alerts",
	"perchoUi": 1,
	"main": "src/index.ts",
	"headless": true
}
```

入口导出 `activate(): (() => void) | void`：插件加载（含热重载重载）时调用；返回的清理函数在**禁用/卸载/热重载替换**时调用（无返回值则无清理）：

```ts
import { stores } from "@percho/plugin-api";

export function activate() {
	// 命令式访问宿主 store（无头插件没有组件，不用 hook）
	const unsub = stores.useTranscriptStore.subscribe(() => { /* ... getState() 取最新 ... */ });
	return () => unsub(); // 清理：解订阅/关定时器，别留泄漏
}
```

纪律：
- `activate` 抛错或缺导出 → 该插件记为加载失败（等同槽位导出缺失），不炸宿主；清理函数抛错只告警；
- 与组件插件同一条启用/信任/热重载路径，面板中「无槽位/无贡献」即无头插件；
- 参考实现：随包 `voice-alerts`（内置语音提醒）：全局安静检测 + `new Audio(dataUrl)` 播放，开关即插件启用开关（规范要求禁用时清理自身监听与定时器；不能撤销已经执行的代码）。

## 12. 声明式设置：`plugin.json` 的 `settings`

声明非空 `settings` 后，宿主在 UI 插件卡片的编辑页按数组顺序渲染控件。省略或填写空数组即不添加自定义字段，不影响宿主自动提供的桌面桌宠大小控件。编辑器不需要插件导出设置组件；已启用且受信时才可读写编辑值。

```json
{
	"settings": [
		{ "type": "range", "key": "size", "label": "大小", "min": 32, "max": 80, "step": 4, "default": 48 },
		{ "type": "toggle", "key": "breathe", "label": "呼吸动画", "default": true },
		{
			"type": "select",
			"key": "look",
			"label": "外观",
			"options": [{ "value": "paw", "label": "爪印" }, { "value": "star", "label": "星星" }],
			"default": "paw"
		}
	]
}
```

- 最多 64 个字段。`key` 遵循 `usePluginState` 的键规则，在插件内唯一；`pet-size.` 和 `pet-position.` 前缀为宿主保留。每项的 `label` 必须是非空字符串，`description` 为可选说明文字。
- `range`：`min`、`max`、`step`、`default` 均为有限数值；`min < max`、`step > 0`；`max` 和 `default` 必须是从 `min` 起按 `step` 递增的可选值，且默认值在边界内。
- `toggle`：`default` 为布尔值；`select`：`options` 有 1–64 个 `{ value, label }`，都是非空字符串，`value` 不重复，`default` 是其中一个 `value`。
- 清单不合规则标记无效。存量状态若不符合当前字段声明，编辑器显示默认值，不会自动覆盖存量值。
- 设置与插件组件共享同一个 `usePluginState` 键。例如组件用 `const [size] = usePluginState("size", 48)` 订阅，宿主编辑后可立即重新渲染。保持键和默认值一致，并校验读回的存量状态。`_examples/overlay-pet/` 提供完整示例。
