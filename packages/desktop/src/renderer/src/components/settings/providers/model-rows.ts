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
	/** 已有的 SDK 映射原样保留，只有主动选择思考上限时才替换 */
	thinkingLevelMap?: ModelThinkingLevelMap;
}

export const EMPTY_MODEL_ROW: ModelRow = {
	id: "",
	contextWindow: "",
	maxTokens: "",
	imageInput: false,
};

const isExtendedLevel = (level: ThinkingLevel) => level === "xhigh" || level === "max";

/** 按 SDK 的缺省规则识别连续档位；跳档、禁用 off 或自定义上游值不能当作普通上限。 */
export function rowThinkingLimit(row: ModelRow): ThinkingLevel | "custom" {
	if (!row.reasoning) return "off";
	let limit: ThinkingLevel = "off";
	let hasGap = false;
	for (const level of THINKING_LEVELS) {
		const mapped = row.thinkingLevelMap?.[level];
		if (mapped === null || (mapped === undefined && isExtendedLevel(level))) {
			hasGap = true;
			continue;
		}
		if (hasGap || (mapped !== undefined && mapped !== level)) return "custom";
		limit = level;
	}
	// reasoning:true 但只有 off（或无档位）也不是普通的 off 设定。
	return limit === "off" ? "custom" : limit;
}

/** 上限描述的是聊天可选档位，不是默认档；限制以上的档位，显式启用扩展档。 */
export function modelThinkingLimitPatch(
	limit: ThinkingLevel,
): Pick<ModelRow, "reasoning" | "thinkingLevelMap"> {
	if (limit === "off") return { reasoning: false, thinkingLevelMap: undefined };
	const end = THINKING_LEVELS.indexOf(limit);
	const thinkingLevelMap: ModelThinkingLevelMap = {};
	for (const [index, level] of THINKING_LEVELS.entries()) {
		if (index > end) thinkingLevelMap[level] = null;
		else if (isExtendedLevel(level)) thinkingLevelMap[level] = level;
	}
	return { reasoning: true, thinkingLevelMap };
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
		.map((row) => ({
			id: row.id.trim(),
			reasoning: row.reasoning,
			...(row.thinkingLevelMap ? { thinkingLevelMap: row.thinkingLevelMap } : {}),
			contextWindow: (row.contextWindow.trim() && parseTokenCount(row.contextWindow)) || undefined,
			maxTokens: (row.maxTokens.trim() && parseTokenCount(row.maxTokens)) || undefined,
			imageInput: row.imageInput || undefined,
		}));
}

/**
 * 所有 ctx/out 输入要么留空要么合法。
 * 不要求至少一行有 id：全空 = 共享该 provider 的内置模型列表（仅覆写 baseUrl，pi 官方语义）。
 */
export function rowsValid(rows: ModelRow[]): boolean {
	return rows.every(
		(row) =>
			(!row.contextWindow.trim() || parseTokenCount(row.contextWindow) !== null) &&
			(!row.maxTokens.trim() || parseTokenCount(row.maxTokens) !== null),
	);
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
