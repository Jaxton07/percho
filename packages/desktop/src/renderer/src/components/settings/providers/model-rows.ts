import {
	type CustomProviderModelInput,
	type ModelThinkingLevelMap,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@percho/shared";

/** 模型行编辑器的一行：数字字段保留原文（支持 k 后缀），提交时才解析 */
export interface ModelRow {
	id: string;
	contextWindow: string;
	maxTokens: string;
	reasoning?: boolean;
	imageInput: boolean;
	/** 逐档映射原样保留（目录带出的非连续映射也不丢），用户增删档位时在原映射上叠加 */
	thinkingLevelMap?: ModelThinkingLevelMap;
}

export const EMPTY_MODEL_ROW: ModelRow = {
	id: "",
	contextWindow: "",
	maxTokens: "",
	imageInput: false,
};

const isExtendedLevel = (level: ThinkingLevel) => level === "xhigh" || level === "max";

function withThinkingMap(row: ModelRow, map: ModelThinkingLevelMap): ModelRow {
	return { ...row, thinkingLevelMap: Object.keys(map).length > 0 ? map : undefined };
}

/** 编辑时保留空白；提交时使用缺省值（普通档不写，opt-in 档写同名），null 原样保留。 */
function serializeThinkingMap(map: ModelThinkingLevelMap | undefined): ModelThinkingLevelMap | undefined {
	if (!map) return undefined;
	const serialized: ModelThinkingLevelMap = {};
	for (const level of THINKING_LEVELS) {
		const value = map[level];
		if (value === null) serialized[level] = null;
		else if (value !== undefined) {
			const trimmed = value.trim();
			if (trimmed) serialized[level] = trimmed;
			else if (isExtendedLevel(level)) serialized[level] = level;
		}
	}
	return Object.keys(serialized).length > 0 ? serialized : undefined;
}

/**
 * 模型在聊天中实际可选的档位（与 SDK `getSupportedThinkingLevels` 同规则）：
 * reasoning 关闭只有 off；显式 null 的档不可用；xhigh/max 只有在映射里有值时才可用。
 * 编辑器据此决定展示哪些行（行 = 支持，删除 = 不支持）。
 */
export function supportedThinkingLevels(
	row: Pick<ModelRow, "reasoning" | "thinkingLevelMap">,
): ThinkingLevel[] {
	if (!row.reasoning) return ["off"];
	return THINKING_LEVELS.filter((level) => {
		const mapped = row.thinkingLevelMap?.[level];
		if (mapped === null) return false;
		if (isExtendedLevel(level)) return mapped !== undefined;
		return true;
	});
}

/** 未自定义时显示档位名；off 的缺省值由 SDK 按 API 决定，留空显示提示。 */
export function thinkingLevelValue(row: ModelRow, level: ThinkingLevel): string {
	const mapped = row.thinkingLevelMap?.[level];
	if (typeof mapped === "string") return mapped;
	return level === "off" ? "" : level;
}

/**
 * 启用一档（重新添加或从禁用恢复）。
 * off~high 删掉覆盖键即回到 SDK 默认支持；xhigh/max 必须显式写同名值，SDK 才认。
 */
export function enableThinkingLevel(row: ModelRow, level: ThinkingLevel): ModelRow {
	const map = { ...row.thinkingLevelMap };
	if (isExtendedLevel(level)) map[level] = level;
	else delete map[level];
	return withThinkingMap(row, map);
}

/** 禁用一档：off~high 必须显式写 null，否则 SDK 仍按「缺省支持」处理；扩展档删键即可 */
export function disableThinkingLevel(row: ModelRow, level: ThinkingLevel): ModelRow {
	const map = { ...row.thinkingLevelMap };
	if (isExtendedLevel(level)) delete map[level];
	else map[level] = null;
	return withThinkingMap(row, map);
}

export function setThinkingLevelValue(row: ModelRow, level: ThinkingLevel, value: string): ModelRow {
	return withThinkingMap(row, { ...row.thinkingLevelMap, [level]: value });
}

/** 只沿用非同名的别名。off 的关闭参数与其他档的强度参数不互通。 */
export function moveThinkingLevel(row: ModelRow, from: ThinkingLevel, to: ThinkingLevel): ModelRow {
	if (from === to) return row;
	const moved = enableThinkingLevel(disableThinkingLevel(row, from), to);
	const previous = row.thinkingLevelMap?.[from]?.trim();
	return from !== "off" && to !== "off" && previous && previous !== from
		? setThinkingLevelValue(moved, to, previous)
		: moved;
}

/**
 * 解析 token 数：支持裸数字与 k/K 后缀（256k = 256000，与 SDK 128000 约定同基）。
 * 返回 null = 非法；空串由调用方先判（表示「未设置」）。
 */
export function parseTokenCount(raw: string): number | null {
	const match = raw.trim().match(/^(\d+(?:\.\d+)?)\s*k?$/i);
	const numPart = match?.[1];
	if (numPart === undefined) return null;
	const value = Number.parseFloat(numPart) * (/k/i.test(raw.trim()) ? 1000 : 1);
	if (!Number.isInteger(value) || value <= 0) return null;
	return value;
}

/** 数字 → 行内显示：整千折叠为 k（256000 → "256k"），否则原样 */
export function formatTokenCount(value: number): string {
	return value >= 1000 && value % 1000 === 0 ? `${value / 1000}k` : String(value);
}

/**
 * 模型定义（ProviderInfo.models 或 models.json 回填的 CustomProviderModelInput）→ 行：
 * 保留「未设置」状态（ctx/out 显示占位）。编辑表单预填一律用 customModels（已落盘定义）
 * 而非 runtime 全量，防保存时全量落盘。
 */
export function modelsToRows(
	models: readonly {
		id: string;
		name?: string;
		reasoning?: boolean;
		thinkingLevelMap?: ModelThinkingLevelMap;
		contextWindow?: number;
		maxTokens?: number;
		imageInput?: boolean;
	}[],
): ModelRow[] {
	const rows = models.map((m) => ({
		id: m.id,
		contextWindow: m.contextWindow !== undefined ? formatTokenCount(m.contextWindow) : "",
		maxTokens: m.maxTokens !== undefined ? formatTokenCount(m.maxTokens) : "",
		reasoning: m.reasoning,
		imageInput: m.imageInput === true,
		...(m.thinkingLevelMap ? { thinkingLevelMap: { ...m.thinkingLevelMap } } : {}),
	}));
	return rows.length > 0 ? rows : [{ ...EMPTY_MODEL_ROW }];
}

/** 表单行 → CustomProviderModelInput（空 id 行丢弃；数字字段在此处已保证合法，见 rowsValid） */
export function rowsToModelInputs(rows: ModelRow[]): CustomProviderModelInput[] {
	return rows
		.filter((row) => row.id.trim())
		.map((row) => {
			const thinkingLevelMap = serializeThinkingMap(row.thinkingLevelMap);
			return {
				id: row.id.trim(),
				reasoning: row.reasoning,
				...(thinkingLevelMap ? { thinkingLevelMap } : {}),
				contextWindow: (row.contextWindow.trim() && parseTokenCount(row.contextWindow)) || undefined,
				maxTokens: (row.maxTokens.trim() && parseTokenCount(row.maxTokens)) || undefined,
				imageInput: row.imageInput || undefined,
			};
		});
}

/**
 * 数字输入须为空或合法；要保存的模型开启思考时，必须至少支持一个档位。
 * 不要求至少一行有 id：全空 = 共享该 provider 的内置模型列表（仅覆写 baseUrl，pi 官方语义）。
 */
export function rowsValid(rows: ModelRow[]): boolean {
	return rows.every(
		(row) =>
			(!row.contextWindow.trim() || parseTokenCount(row.contextWindow) !== null) &&
			(!row.maxTokens.trim() || parseTokenCount(row.maxTokens) !== null) &&
			(!row.id.trim() || supportedThinkingLevels(row).length > 0),
	);
}

/**
 * 模型 ID 自然排序（issue #280）：gpt-4 < gpt-5 < gpt-10，忽略大小写。
 * 空 ID 的草稿行统一排到末尾（它们不是模型，只是待填的新行）。
 */
const modelIdCollator = new Intl.Collator("en", { numeric: true, sensitivity: "base" });

export function compareModelRowsById(left: ModelRow, right: ModelRow): number {
	const a = left.id.trim();
	const b = right.id.trim();
	if (!a || !b) return a ? -1 : b ? 1 : 0;
	return modelIdCollator.compare(a, b);
}

/** 粘贴文本含逗号/换行时拆成模型 ID 列表（中转站文档常是列表，直接粘贴成多行） */
export function splitPastedModelIds(text: string): [string, ...string[]] | null {
	if (!/[,\n]/.test(text)) return null;
	const ids = text
		.split(/[,\n]/)
		.map((s) => s.trim())
		.filter(Boolean);
	const [first, ...rest] = ids;
	return first === undefined ? null : [first, ...rest];
}

/**
 * 上游模型（含 SDK 目录补全的能力）→ 行：ID 与 ctx/out/思考/图像一次填好。
 * 目录里查不到能力的字段留空，落盘时不写，跟随 SDK 默认（128k / 16k / 仅文本）。
 */
export function rowFromUpstreamModel(model: {
	id: string;
	reasoning?: boolean;
	thinkingLevelMap?: ModelThinkingLevelMap;
	contextWindow?: number;
	maxTokens?: number;
	imageInput?: boolean;
}): ModelRow {
	return {
		id: model.id,
		contextWindow: model.contextWindow === undefined ? "" : formatTokenCount(model.contextWindow),
		maxTokens: model.maxTokens === undefined ? "" : formatTokenCount(model.maxTokens),
		reasoning: model.reasoning,
		imageInput: model.imageInput === true,
		...(model.thinkingLevelMap ? { thinkingLevelMap: { ...model.thinkingLevelMap } } : {}),
	};
}
