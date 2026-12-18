import { type AgentToolResult, defineTool } from "@earendil-works/pi-coding-agent";
import {
	ASK_USER_MAX_OPTIONS,
	ASK_USER_MAX_QUESTIONS,
	ASK_USER_MIN_OPTIONS,
	ASK_USER_TOOL_NAME,
	type AskUserAnswer,
	type AskUserQuestion,
} from "@percho/shared";
import { Type } from "typebox";
import type { ExtensionDialogHost } from "../session/extension-dialog-host";

const DESCRIPTION = `Ask the user 1-4 multiple-choice questions and wait for their answers. Use only when a decision belongs to the user and cannot be settled from the request, the code, or a sensible default: ambiguous requirements, preferences, or choosing between materially different approaches. Do not use it for facts you can look up, conventional defaults, easily reversible choices, or "should I continue?" confirmations.

Make each question stand alone; the dialog may be all the user sees. Put the recommended option first and append "(Recommended)" to its label; give each option a one-line trade-off. Set multiSelect when several options may apply. The user can always type a custom answer or skip a question, so never add an "Other" option.

Blocks until the user responds. A skipped question or dismissed dialog means proceed with your best judgment; do not immediately ask the same thing again.`;

const DISMISSED_TEXT =
	"User dismissed the questions without answering. Proceed with your best judgment or ask in chat; do not re-ask the same questions.";

const askUserParams = Type.Object({
	questions: Type.Array(
		Type.Object({
			header: Type.String({ description: "Very short label shown as a chip (12 characters or fewer)." }),
			question: Type.String({ description: "The complete question, understandable on its own." }),
			options: Type.Array(
				Type.Object({
					label: Type.String({ description: "User-facing choice (1-5 words)." }),
					description: Type.Optional(Type.String({ description: "One short sentence on the trade-off." })),
				}),
				{
					minItems: ASK_USER_MIN_OPTIONS,
					maxItems: ASK_USER_MAX_OPTIONS,
					description: '2-4 mutually exclusive choices, recommended first. Never include an "Other" option.',
				},
			),
			multiSelect: Type.Optional(Type.Boolean({ description: "True when several options may apply." })),
		}),
		{ minItems: 1, maxItems: ASK_USER_MAX_QUESTIONS, description: "1-4 questions; prefer fewer." },
	),
});

export type AskUserDetails =
	| { questions: AskUserQuestion[]; answers: AskUserAnswer[] }
	| { questions: AskUserQuestion[]; dismissed: true };

/** 去首尾空白后不能为空、同题标签不能重复；不合法直接报错让模型改正，不做修补 */
function normalizeQuestions(raw: AskUserQuestion[]): AskUserQuestion[] {
	return raw.map((question, index) => {
		const n = index + 1;
		const header = question.header.trim();
		const text = question.question.trim();
		if (!header) throw new Error(`Question ${n}: header must not be empty`);
		if (!text) throw new Error(`Question ${n}: question must not be empty`);
		const options = question.options.map((option) => {
			const label = option.label.trim();
			if (!label) throw new Error(`Question ${n}: option label must not be empty`);
			const description = option.description?.trim();
			return description ? { label, description } : { label };
		});
		if (new Set(options.map((option) => option.label)).size !== options.length)
			throw new Error(`Question ${n}: Duplicate option labels`);
		return { header, question: text, options, ...(question.multiSelect ? { multiSelect: true } : {}) };
	});
}

function formatAnswer(answer: AskUserAnswer): string {
	const parts = [...answer.selected];
	if (answer.custom) parts.push(`(custom) ${answer.custom}`);
	return parts.length > 0 ? parts.join(", ") : "(skipped)";
}

export function formatAskUserAnswers(questions: AskUserQuestion[], answers: AskUserAnswer[]): string {
	const lines = questions.map(
		(question, i) =>
			`${i + 1}. [${question.header}] ${question.question} → ${formatAnswer(answers[i] as AskUserAnswer)}`,
	);
	return `User answered:\n${lines.join("\n")}`;
}

/**
 * 内置 ask_user：在当前会话的停靠槽弹出提问卡片并阻塞等待回答。
 * getDialogs 按会话身份取该会话的弹窗宿主（取不到 = 非交互会话，直接报错）。
 */
export function makeAskUserTool(getDialogs: (sessionId: string) => ExtensionDialogHost | undefined) {
	return defineTool({
		name: ASK_USER_TOOL_NAME,
		label: "Ask user",
		// 只向用户提问、不动环境 → 只读，默认免审批
		annotations: { readOnlyHint: true },
		description: DESCRIPTION,
		promptSnippet: "ask_user({questions}) — ask the user multiple-choice questions and wait for answers",
		parameters: askUserParams,
		execute: async (
			_toolCallId,
			params,
			signal,
			_onUpdate,
			ctx,
		): Promise<AgentToolResult<AskUserDetails>> => {
			const questions = normalizeQuestions(params.questions);
			const dialogs = getDialogs(ctx.sessionManager.getSessionId());
			if (!dialogs) throw new Error("ask_user is not available in this session");
			const result = await dialogs.askQuestions(questions, signal);
			if (result.status === "cancelled")
				throw new Error("ask_user was cancelled before receiving a response");
			if (result.status === "dismissed")
				return { content: [{ type: "text", text: DISMISSED_TEXT }], details: { questions, dismissed: true } };
			return {
				content: [{ type: "text", text: formatAskUserAnswers(questions, result.answers) }],
				details: { questions, answers: result.answers },
			};
		},
	});
}
