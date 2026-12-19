/**
 * UI 插件系统跨进程类型（manifest / 插件信息 / 配置 / 事件载荷）。
 * 设计规范见 .local/docs/design/spec/ui-plugin-system.md §5/§8/§9。
 */

/** 槽位/区域标识的唯一来源；renderer重导出，main manifest校验从值派生。 */
export const UI_SLOTS = {
	SubagentCard: "chat.subagent-card",
	TodoPanel: "chat.todo-panel",
} as const;
export type SlotName = (typeof UI_SLOTS)[keyof typeof UI_SLOTS];
export const KNOWN_UI_SLOTS: string[] = Object.values(UI_SLOTS);

export const UI_REGIONS = {
	AppBackground: "app.background",
	AppOverlay: "app.overlay",
	DesktopPet: "desktop.pet",
	CornerTopLeft: "chat.corner.top-left",
	CornerTopRight: "chat.corner.top-right",
	CornerBottomLeft: "chat.corner.bottom-left",
	CornerBottomRight: "chat.corner.bottom-right",
	/** 输入框底部工具行（ContextRing旁） */
	ComposerFooter: "composer.footer",
	SettingsPanel: "settings.panel",
} as const;
export type RegionName = (typeof UI_REGIONS)[keyof typeof UI_REGIONS];
export const KNOWN_UI_REGIONS: string[] = Object.values(UI_REGIONS);

/** app.overlay 的九宫格锚点枚举（spec §16） */
export const UI_PLUGIN_ANCHORS = [
	"top-left",
	"top-center",
	"top-right",
	"center-left",
	"center",
	"center-right",
	"bottom-left",
	"bottom-center",
	"bottom-right",
] as const;
export type UiPluginAnchor = (typeof UI_PLUGIN_ANCHORS)[number];

export const PET_SCALE = { min: 50, max: 150, step: 5, default: 100 } as const;

export function isPetScale(percent: unknown): percent is number {
	return (
		typeof percent === "number" &&
		percent >= PET_SCALE.min &&
		percent <= PET_SCALE.max &&
		(percent - PET_SCALE.min) % PET_SCALE.step === 0
	);
}

export interface DesktopPetSpec {
	width: number;
	height: number;
	padding: number;
	/** CSS polygon 的百分比顶点（不含外层 polygon）。 */
	hitArea: string;
}

export type DesktopPetProblem = {
	id: string;
	field: "id" | "pet" | "width" | "height" | "padding" | "hitArea";
};

export type DesktopPetCommand =
	| { kind: "prepare"; name: string; id: string; percent: number }
	| { kind: "resize"; token: string; percent: number; commit: boolean }
	| { kind: "hit"; token: string; active: boolean }
	| { kind: "menu"; token: string; labels: string[]; backLabel: string }
	| { kind: "start" | "move" | "drop"; token: string; x: number; y: number }
	| { kind: "show" | "close" | "cancel"; token: string };

/** 一条区域贡献声明（spec §16）：id 必填 slug（插件内唯一）；region 必须是已知区域 */
export interface UiPluginContribution {
	/** 必填：/^[a-z0-9][a-z0-9-]*$/，插件内唯一 */
	id: string;
	/** 必填：∈ KNOWN_UI_REGIONS（未知 region 校验报警告并忽略该条，不判 invalid） */
	region: string;
	/** 必填：入口 bundle 的具名导出名 */
	export: string;
	/** 仅 app.overlay 有意义：九宫格锚点，缺省 bottom-right；其他区域忽略 */
	anchor?: UiPluginAnchor;
	pet?: DesktopPetSpec;
	/** 可选展示名（settings.panel 用作分类标题） */
	title?: string;
}

/** 宿主编辑器的声明式字段；key 对应同名 usePluginState 状态。 */
export type UiPluginSettingField = {
	key: string;
	label: string;
	description?: string;
} & (
	| { type: "range"; min: number; max: number; step: number; default: number }
	| { type: "toggle"; default: boolean }
	| { type: "select"; options: { value: string; label: string }[]; default: string }
);

/** Check both manifest defaults and saved values (which may predate the current manifest). */
export function isUiPluginSettingValue(
	field: UiPluginSettingField,
	value: unknown,
): value is UiPluginSettingField["default"] {
	switch (field.type) {
		case "toggle":
			return typeof value === "boolean";
		case "select":
			return field.options.some((option) => option.value === value);
		case "range": {
			if (typeof value !== "number" || !Number.isFinite(value) || value < field.min || value > field.max) {
				return false;
			}
			const steps = (value - field.min) / field.step;
			const nearest = Math.round(steps);
			// Decimal steps (such as 0.1) can introduce floating-point rounding noise.
			return (
				(nearest > 0 || value === field.min) &&
				Number.isSafeInteger(nearest) &&
				Math.abs(steps - nearest) <= 1e-7
			);
		}
	}
}

export const UI_PLUGIN_MAX_FEEDS = 16;

export function isUiPluginFeedId(value: unknown): value is string {
	return typeof value === "string" && /^[a-z0-9][a-z0-9_-]{0,47}$/.test(value);
}

export function uiPluginFeedFilename(feed: string): string {
	return `feed-${feed}.json`;
}

export type UiPluginFeedSnapshot =
	| { status: "loading" }
	| { status: "waiting" }
	| { status: "ready"; data: Record<string, unknown>; updatedAt: number }
	| { status: "unavailable"; reason: "undeclared" | "inactive" | "watchUnavailable" | "subscriptionLimit" }
	| { status: "error"; reason: "readFailed" | "tooLarge" | "invalidJson" };

export interface UiPluginFeedEvent {
	subscriptionId: string;
	snapshot: UiPluginFeedSnapshot;
}

/** 插件清单（userData/ui-plugins/<name>/plugin.json） */
export interface UiPluginManifest {
	/** 必填：/^[a-z0-9][a-z0-9-]*$/ 且必须与目录名一致 */
	name: string;
	/** 必填：宿主契约版本，当前只接受 1 */
	perchoUi: number;
	/** 必填：插件目录内相对路径，禁止 .. 穿越；后缀 .ts/.tsx/.js/.jsx */
	main: string;
	/** 槽位 → 入口 bundle 的具名导出名（key 必须是已知槽位名）；slots 与 contributions 至少其一非空 */
	slots?: Record<string, string>;
	/** 区域贡献（往页面加挂组件，一区域可多个堆叠）；slots 与 contributions 至少其一非空 */
	contributions?: UiPluginContribution[];
	/** 无头插件（spec §11）：不提供任何组件，加载时调用入口导出 `activate()`（可返回清理函数，禁用/热重载时调用）。slots / contributions / headless 至少其一 */
	headless?: boolean;
	/** 非空时提供宿主渲染的编辑字段。 */
	settings?: UiPluginSettingField[];
	/** 可由组件读取的独立外部 JSON feed 名单。 */
	feeds?: string[];
	/** 仅随包内置插件可声明默认开启，用户的显式选择优先。 */
	defaultEnabled?: boolean;
	/** 可选展示字段 */
	version?: string;
	displayName?: string;
	description?: string;
}

/** 扫描合成的插件运行时信息（设置面板展示 + 加载筛选） */
export interface UiPluginInfo {
	name: string;
	displayName?: string;
	description?: string;
	version?: string;
	perchoUi?: number;
	/** manifest 声明的槽位 → 导出名 */
	slots: Record<string, string>;
	/** manifest 声明的区域贡献（未知 region 条目已过滤） */
	contributions: UiPluginContribution[];
	/** 无头插件（声明 headless，无槽位/贡献，仅 activate 副作用） */
	headless?: boolean;
	/** 校验通过的编辑字段。 */
	settings?: UiPluginSettingField[];
	feeds?: string[];
	enabled: boolean;
	trusted: boolean;
	/** manifest 校验失败原因（invalid 时不参与加载） */
	invalidReason?: string | DesktopPetProblem;
	/** 最近一次构建错误（有旧产物时旧版仍生效） */
	buildError?: string;
	/** dist 产物是否存在 */
	built: boolean;
	/** 内置插件只从随包源码构建到内存，不允许本地同名插件覆盖 */
	builtin?: boolean;
	desktopPetUnsupported?: boolean;
}

/** 持久化配置（userData/ui-plugins.json） */
export interface UiPluginsConfig {
	plugins: Record<
		string,
		{
			/** 单个插件启用（默认 false） */
			enabled: boolean;
			/** Explicit workbench-wide trust, including local and remote content. Legacy trust does not imply this. */
			workbenchTrusted?: boolean;
			/** 已信任（启用即置 true：启用动作 = 信任动作） */
			trusted: boolean;
		}
	>;
	/** 槽位 → 指派的插件名（多插件争同一槽位时用户在设置面板选；单插件覆盖时自动指派） */
	assignments: Record<string, string>;
}

/** 按插件名分区的小状态变更；省略 json 表示删除，"null" 表示 JSON null。 */
export interface UiPluginStateChange {
	key: string;
	json?: string;
}

export function isValidUiPluginStateKey(key: unknown): key is string {
	return typeof key === "string" && /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(key);
}

/** main → renderer 事件载荷 */
export type UiPluginsEventPayload =
	| { kind: "changed"; name: string }
	| { kind: "config"; deactivated?: string };

export const UI_WORKBENCH_TRUST_COPY: Record<
	"zh" | "en",
	{ title: string; detail: string; allow: string; cancel: string }
> = {
	zh: {
		title: "允许 UI 插件访问整个工作台？",
		detail:
			"以下本机 UI 插件可访问本机与远端的项目、会话和配置，并调用宿主 API。关闭插件不能撤销已执行代码。只对信任的代码继续；拒绝后本机继续可用，远端内容暂不接入。",
		allow: "信任整个工作台",
		cancel: "暂不允许",
	},
	en: {
		title: "Trust UI plugins across the workbench?",
		detail:
			"These locally installed UI plugins can access local and remote projects, sessions and settings, and call host APIs. Disabling a plugin cannot revoke code already executed. Continue only for trusted code. Declining keeps local work available and pauses remote content access.",
		allow: "Trust across workbench",
		cancel: "Not now",
	},
};
