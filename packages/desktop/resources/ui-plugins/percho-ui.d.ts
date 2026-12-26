/**
 * Percho UI 插件 API 类型声明。
 * ⚠️ 与宿主 `packages/desktop/src/main/ui-plugins/build.ts` 的 SHIMS、`plugins/host-api.ts`
 * 的挂载内容**逐名一致**（三处不可漂移）——agent 写代码时类型来源就是本文件，
 * 少一个名字 agent 就会写出跑不起来的插件。宿主侧新增暴露时同步本文件。
 */

/* ---------- react（虚拟模块，构建时重写到 window.PerchoUI.React） ---------- */

declare module "react" {
	export type ReactNode = unknown;
	export type ComponentType<P = Record<string, never>> = unknown;
	export type ReactElement = unknown;

	export const Children: unknown;
	export const Component: unknown;
	export const Fragment: unknown;
	export const PureComponent: unknown;
	export const StrictMode: unknown;
	export const Suspense: unknown;
	export const cloneElement: unknown;
	export const createContext: unknown;
	export const createElement: unknown;
	export const createRef: unknown;
	export const forwardRef: unknown;
	export const isValidElement: unknown;
	export const lazy: unknown;
	export const memo: <P>(component: (props: P) => ReactNode) => unknown;
	export const startTransition: unknown;
	export const use: unknown;
	export const useActionState: unknown;
	export const useCallback: <T extends (...args: never[]) => unknown>(fn: T, deps: unknown[]) => T;
	export const useContext: <T>(ctx: unknown) => T;
	export const useDebugValue: unknown;
	export const useDeferredValue: unknown;
	export const useEffect: (effect: () => unknown, deps?: unknown[]) => void;
	export const useId: () => string;
	export const useImperativeHandle: unknown;
	export const useInsertionEffect: unknown;
	export const useLayoutEffect: unknown;
	export const useMemo: <T>(factory: () => T, deps: unknown[]) => T;
	export const useOptimistic: unknown;
	export const useReducer: unknown;
	export const useRef: <T>(init: T) => { current: T };
	export const useState: <T>(init: T | (() => T)) => [T, (v: T | ((prev: T) => T)) => void];
	export const useSyncExternalStore: unknown;
	export const useTransition: unknown;
	export const version: string;
	const React: unknown;
	export default React;
}

declare module "react/jsx-runtime" {
	export const jsx: unknown;
	export const jsxs: unknown;
	export const Fragment: unknown;
}

declare module "react-dom" {
	export const createPortal: unknown;
	export const flushSync: unknown;
	const ReactDOM: unknown;
	export default ReactDOM;
}

/* ---------- @percho/plugin-api（虚拟模块，构建时重写到 window.PerchoUI） ---------- */

declare module "@percho/plugin-api" {
	export const version: number;

	/** 槽位 props 契约（与 SPEC §2 表一致） */
	export interface SlotProps {
		"chat.subagent-card": { runs: SubagentRunUi[] };
		"chat.todo-panel": Record<string, never>;
	}

	/** plugin.json 的可选 settings 条目（仅类型，无运行时导出）。详见 SPEC §12。 */
	export type UiPluginSettingField = {
		key: string;
		label: string;
		description?: string;
	} & (
		| { type: "range"; min: number; max: number; step: number; default: number }
		| { type: "toggle"; default: boolean }
		| { type: "select"; options: { value: string; label: string }[]; default: string }
	);

	/** desktop.pet 组件的呈现状态；位置、输入与比例由宿主管理。 */
	export interface DesktopPetProps {
		/** 活跃会话是否正在工作。 */
		working: boolean;
		/** 是否已跨过轻点阈值，进入拖动。 */
		dragging: boolean;
		/** 从 0 开始，每次轻点加一。 */
		clickCount: number;
		/** 每次指针移动的水平逻辑像素增量；手势结束时为 0。 */
		velocityX: number;
		cursor?: { x: number; y: number };
		lastClick?: { x: number; y: number };
		activity?: "idle" | "thinking" | "typing" | "waiting" | "retrying" | "done" | "error";
		setMenu?: (items: { label: string; run: () => void }[]) => void;
		/** 系统偏好减少动态效果，随偏好更新。 */
		reducedMotion: boolean;
	}

	/** 上下文使用量（useContextUsage 返回值；percent/tokens 为 null 表示未知） */
	export interface ContextUsageInfo {
		tokens: number | null;
		contextWindow: number;
		percent: number | null;
	}

	/** opencode-go 套餐额度窗口 key（5h 滚动 / 日历周 / 计费月） */
	export type QuotaWindowKey = "rolling" | "weekly" | "monthly";

	/** opencode-go 套餐额度单窗口 */
	export interface QuotaWindow {
		key: QuotaWindowKey;
		/** 短标签（5h / week / month，插件按需本地化） */
		label: string;
		/** 已用百分比（0-100） */
		percent: number;
		/** ISO 重置时间，无则 null */
		resetsAt: string | null;
		/** 估算已用美元（percent × limit），未知为 null */
		usedUsd: number | null;
		/** 窗口上限美元（rolling 12 / weekly 30 / monthly 60） */
		limitUsd: number;
		status: "ok" | "rate-limited";
	}

	/**
	 * opencode-go 套餐额度（main 进程拉官方 API，5 分钟 TTL）。
	 * null = 无 key/无订阅（插件应隐藏）；error 非空 = 拉取失败（插件可展示错误态）。
	 */
	export interface QuotaInfo {
		windows: QuotaWindow[];
		updatedAt: number;
		error?: string;
	}

	export interface SubagentRunSummary {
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

	export interface SubagentRunUi {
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

	/** 宿主精选组件 props（宽松化：与宿主内部类型同构，不逐字段绑定） */
	export interface PluginButtonProps {
		children?: unknown;
		onClick?: () => void;
		disabled?: boolean;
		className?: string;
		title?: string;
	}
	export interface PluginTooltipProps {
		label: string;
		children: unknown;
	}
	export interface PluginMarkdownProps {
		text: string;
		streaming?: boolean;
	}
	export interface PluginImagePreviewProps {
		image: { data: string; mimeType: string };
		onClose: () => void;
	}

	export const components: {
		Button: (props: PluginButtonProps) => unknown;
		Dropdown: (props: { trigger: unknown; children: (close: () => void) => unknown }) => unknown;
		Tooltip: (props: PluginTooltipProps) => unknown;
		Markdown: (props: PluginMarkdownProps) => unknown;
		ImagePreview: (props: PluginImagePreviewProps) => unknown;
	};
	export const helpers: {
		summarizeArgs(args: string): string;
		displayToolName(name: string): string;
		/** Live settled outcomes only; does not replay history or depend on system notifications. */
		subscribeTaskOutcome(
			listener: (outcome: {
				source: "session" | "scheduled";
				status: "completed" | "failed";
				sessionId?: string;
			}) => void,
		): () => void;
	};
	export type UiPluginFeedSnapshot =
		| Readonly<{ status: "loading" }>
		| Readonly<{ status: "waiting" }>
		| Readonly<{ status: "ready"; data: Readonly<Record<string, unknown>>; updatedAt: number }>
		| Readonly<{
				status: "unavailable";
				reason: "undeclared" | "inactive" | "watchUnavailable" | "subscriptionLimit";
		  }>
		| Readonly<{ status: "error"; reason: "readFailed" | "tooLarge" | "invalidJson" }>;

	export interface SessionUsage {
		readonly inputTokens: number;
		readonly outputTokens: number;
		/** null means the current backend does not provide the field. */
		readonly cacheReadTokens: number | null;
		readonly cacheWriteTokens: number | null;
		/** Estimated cost recorded in the session, in USD. */
		readonly cost: number;
	}
	export type SessionUsageResult =
		| Readonly<{ status: "loading" }>
		| Readonly<{ status: "ready"; data: SessionUsage; updatedAt: number; refreshing?: boolean }>
		| Readonly<{ status: "unavailable" }>
		| Readonly<{ status: "error" }>;

	export const hooks: {
		useT(): (key: string, params?: Record<string, string | number>) => string;
		/** 上下文使用量（事件驱动刷新；sessionId 为 null/draft 时返回 null）——token 仪表盘用 */
		useContextUsage(sessionId: string | null): ContextUsageInfo | null;
		/** opencode-go 套餐额度（全局；无 key/无订阅返回 null，插件应隐藏；turn 结束刷新 + 60s 轮询）——额度圆环用 */
		useQuota(): QuotaInfo | null;
		/** 当前界面语言（"zh" | "en"）——插件自有文案跟随中英 */
		useLanguage(): "zh" | "en";
		/**
		 * 插件持久化状态（重启 Percho 后仍在），用法同 useState：
		 * `const [pos, setPos, ready] = usePluginState("position", { x: 0, y: 0 })`。
		 * - 按宿主提供的插件名分区（并非安全沙箱）；只允许已启用且受信的有效插件读写。
		 * - plugin.json 中 settings 条目的 key 与此 Hook 共享状态；组件应使用同一默认值并校验读回的旧值。
		 * - key 以字母或数字开头、最长 64（`[A-Za-z0-9._-]`）；每个插件最多 64 个 key、整份 JSON 最多 64 KiB。
		 * - 遵循 JSON 序列化语义；传入或返回 undefined（类型应包含 undefined）删除键，null 是值。不得存私密数据。
		 * - renderer 按 microtask 批次提交，main 提供缓存读并按插件合并写入（300 ms）。
		 * - 正常退出等待 main 已接收的写入；强制退出或尚未送达 main 的写入不保证。
		 * - ready 表示初始读取结束，不代表已经保存；读回缺失或失败时使用 fallback。
		 * - 只能在插件组件中调用（无头插件的 activate() 里不可用）。
		 */
		usePluginState<T>(key: string, fallback: T): [T, (next: T | ((prev: T) => T)) => void, boolean];
		/** Read a declared JSON feed for the enclosing plugin component. updatedAt is file write time in ms. */
		usePluginFeed(feed: string): UiPluginFeedSnapshot;
		/** Read the active session only, routed to its actual execution environment. */
		useHostData(source: "sessionUsage"): SessionUsageResult;
	};
	export const stores: {
		useTranscriptStore: unknown;
		useSessionsStore: unknown;
		useUiStore: unknown;
		useProjectsStore: unknown;
		useSettingsStore: unknown;
		/** 应用级 UI 偏好（ui-state.json 持久化）：barSessionsVisible / sidebarCollapsed 等 */
		useUiPreferencesStore: unknown;
	};
	// 具名便捷导出复用分组声明，不另写一套props/签名。
	export const Button: typeof components.Button;
	export const Dropdown: typeof components.Dropdown;
	export const Tooltip: typeof components.Tooltip;
	export const Markdown: typeof components.Markdown;
	export const ImagePreview: typeof components.ImagePreview;
	export const summarizeArgs: typeof helpers.summarizeArgs;
	export const displayToolName: typeof helpers.displayToolName;
	export const subscribeTaskOutcome: typeof helpers.subscribeTaskOutcome;
	export const useT: typeof hooks.useT;
	export const useContextUsage: typeof hooks.useContextUsage;
	export const useQuota: typeof hooks.useQuota;
	export const useLanguage: typeof hooks.useLanguage;
	export const usePluginState: typeof hooks.usePluginState;
	export const usePluginFeed: typeof hooks.usePluginFeed;
	export const useHostData: typeof hooks.useHostData;
	// store hooks 顶层便捷导出（与 shim 解构一致，例：import { useSessionsStore } from "@percho/plugin-api"）
	export const useTranscriptStore: unknown;
	export const useSessionsStore: unknown;
	export const useUiStore: unknown;
	export const useProjectsStore: unknown;
	export const useSettingsStore: unknown;
	export const useUiPreferencesStore: unknown;
	const api: unknown;
	export default api;
}

/* ---------- 静态资产（构建器内联为 data: URL，SPEC §3/§11） ---------- */

/* 图片：CSP img-src data: */
declare module "*.png" {
	const url: string;
	export default url;
}
declare module "*.webp" {
	const url: string;
	export default url;
}
declare module "*.gif" {
	const url: string;
	export default url;
}
declare module "*.jpg" {
	const url: string;
	export default url;
}
declare module "*.jpeg" {
	const url: string;
	export default url;
}

/* 音频：CSP media-src data:，new Audio(url) 播放（语音提醒/音效类插件用） */
declare module "*.mp3" {
	const url: string;
	export default url;
}
declare module "*.m4a" {
	const url: string;
	export default url;
}
declare module "*.wav" {
	const url: string;
	export default url;
}
declare module "*.ogg" {
	const url: string;
	export default url;
}
declare module "*.aac" {
	const url: string;
	export default url;
}
