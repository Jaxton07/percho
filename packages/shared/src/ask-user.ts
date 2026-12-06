/**
 * 内置 ask_user 工具的跨进程契约：题目、答案形状与答案校验（后端裁决，renderer 只负责收集）。
 * 题目经工具参数校验规整后原样随「提问」卡片请求下发；答案按题目顺序一一对应。
 */
export const ASK_USER_TOOL_NAME = "ask_user";
export const ASK_USER_MAX_QUESTIONS = 4;
export const ASK_USER_MIN_OPTIONS = 2;
export const ASK_USER_MAX_OPTIONS = 4;

export interface AskUserOption {
	label: string;
	description?: string;
}

export interface AskUserQuestion {
	/** 短标签：卡片顶部与聊天记录回执里显示 */
	header: string;
	question: string;
	options: AskUserOption[];
	multiSelect?: boolean;
}

/** 一道题的答案：selected 与 custom 都空 = 跳过 */
export interface AskUserAnswer {
	selected: string[];
	custom?: string;
}

/** 聊天记录里的问答回执：只保留回执要显示的字段（短标签、问题、答案） */
export type AskUserReceipt =
	| { dismissed: true }
	| { rows: Array<{ header: string; question: string } & AskUserAnswer> };

const isStrings = (value: unknown): value is string[] =>
	Array.isArray(value) && value.every((item) => typeof item === "string");

/** 从 ask_user 的 details 白名单提取回执；形状不对返回 null（不显示） */
export function readAskUserReceipt(details: unknown): AskUserReceipt | null {
	if (!details || typeof details !== "object") return null;
	const d = details as { questions?: unknown; answers?: unknown; dismissed?: unknown };
	if (!Array.isArray(d.questions)) return null;
	if (d.dismissed === true) return { dismissed: true };
	if (!Array.isArray(d.answers) || d.answers.length !== d.questions.length) return null;
	const rows: Array<{ header: string; question: string } & AskUserAnswer> = [];
	for (const [i, raw] of d.questions.entries()) {
		const q = raw as { header?: unknown; question?: unknown } | null;
		const a = d.answers[i] as { selected?: unknown; custom?: unknown } | null;
		if (typeof q?.header !== "string" || typeof q.question !== "string" || !isStrings(a?.selected))
			return null;
		rows.push({
			header: q.header,
			question: q.question,
			selected: [...a.selected],
			...(typeof a.custom === "string" && a.custom ? { custom: a.custom } : {}),
		});
	}
	return { rows };
}

/**
 * 校验并规整用户应答：标签必须来自该题且不重复，单选题选项与自定义合计最多一项，
 * 自定义去首尾空白后为空视同未填，条数与题目一致。不合法时抛错（请求保持待回答）。
 */
export function normalizeAskUserAnswers(
	questions: AskUserQuestion[],
	answers: AskUserAnswer[],
): AskUserAnswer[] {
	if (answers.length !== questions.length) throw new Error("Answer count does not match the questions");
	return questions.map((question, index) => {
		const answer = answers[index] as AskUserAnswer;
		const labels = new Set(question.options.map((option) => option.label));
		if (
			new Set(answer.selected).size !== answer.selected.length ||
			answer.selected.some((l) => !labels.has(l))
		)
			throw new Error(`Invalid selection for question ${index + 1}`);
		const custom = answer.custom?.trim();
		if (!question.multiSelect && answer.selected.length + (custom ? 1 : 0) > 1)
			throw new Error(`Question ${index + 1} accepts a single answer`);
		return custom ? { selected: answer.selected, custom } : { selected: answer.selected };
	});
}
