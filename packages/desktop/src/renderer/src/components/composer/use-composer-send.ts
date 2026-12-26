import {
	type ComposerDocument,
	composerDocumentFromText,
	composerDocumentText,
	isComposerCommand,
	normalizeComposerDocument,
	type PendingMessage,
	type QueuedInput,
} from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { useT } from "../../i18n";
import { steerPendingMessage } from "../../lib/pending-queue";
import { RemoteOperationBlocked } from "../../lib/remote-operation-feedback";
import { scheduleDiagnostic } from "../../lib/scheduled-display";
import {
	appendDraftInput,
	type DraftEntry,
	draftText,
	EMPTY_DRAFT,
	newSessionDraftKey,
	restoreRejectedDraft,
	takeDraft,
	useDraftStore,
} from "../../stores/drafts";
import { notifyConversationSend } from "../../stores/session-reading-position";
import { selectAudioModel, selectTargetModel, useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { ensureComposerSession, isRetiredComposerSession } from "./composer-session";
import { assertGoalSupported, GoalStartError, openComposerGoal, startGoal } from "./goal-start";
import { buildQuoteBlock } from "./quote";
import { buildSendUiError } from "./send-error";
import { createSendGuard } from "./send-guard";

/** 运行中最多同时等待投递的条数（排队与引导合并计算） */
export const PENDING_LIMIT = 3;

/**
 * 本地立即执行、不进入模型队列的命令名（与 runSlashCommand 的分支保持一致）。
 * 这类命令不占名额；带附件或作为普通文本时仍按消息处理。
 */
const LOCAL_SLASH_COMMANDS = new Set(["compact", "name", "export", "settings"]);

function localSlashCommand(input: { content: string; hasDocument: boolean; hasImages: boolean }): boolean {
	if (input.hasDocument || input.hasImages || !input.content.startsWith("/")) return false;
	const name = input.content.slice(1).split(/\s+/)[0] ?? "";
	return LOCAL_SLASH_COMMANDS.has(name);
}

export interface UseComposerSendOptions {
	draftKey: string;
	activeSessionId: string | null;
}

/**
 * 发送域：会话确保/建链、发送（含斜杠命令分发）、停止、排队取回。
 * sending/error/feedback 状态也在此（与发送动作同生命周期）。
 */
export function useComposerSend(options: UseComposerSendOptions) {
	const t = useT();
	const sending = useDraftStore((s) => s.pendingBySession[options.draftKey] === true);
	const error = useDraftStore((s) => s.errorsBySession[options.draftKey] ?? null);
	const [feedback, setFeedback] = useState<{ message: string; tone: "info" | "warn" } | null>(null);
	const feedbackTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
	/** 发送的同步锁（见 send-guard.ts：state 挡不住 await 窗口里的重复触发） */
	const sendGuard = useRef(createSendGuard());

	/** 统一信封：发送失败也走 UiError（内联条 + 与消息流错误卡同语言）；传 null 清除 */
	const setError = (
		message: string | RemoteOperationBlocked | GoalStartError | null,
		key = options.draftKey,
	) =>
		useDraftStore.setState((s) => ({
			errorsBySession: {
				...s.errorsBySession,
				[key]:
					message instanceof RemoteOperationBlocked || message instanceof GoalStartError
						? {
								severity: "warning",
								source: "session",
								titleKey: message instanceof GoalStartError ? message.key : message.feedbackKey,
								actions: [],
								timestamp: Date.now(),
							}
						: message
							? buildSendUiError(message)
							: undefined,
			},
		}));
	const setAudioError = (reason: string, key = options.draftKey) =>
		useDraftStore.setState((s) => ({
			errorsBySession: {
				...s.errorsBySession,
				[key]: {
					severity: "warning",
					source: "session",
					titleKey: "composer.audioProblem",
					titleParams: { reason },
					actions: [],
					timestamp: Date.now(),
				},
			},
		}));
	const setOperationError = (error: unknown, key: string) => {
		if (error instanceof RemoteOperationBlocked || error instanceof GoalStartError)
			return setError(error, key);
		const message = error instanceof Error ? error.message : String(error);
		if (message.includes("audio_invalid")) return setAudioError(t("composer.audioInvalid"), key);
		if (message.includes("audio_too_large")) return setAudioError(t("composer.audioTotal"), key);
		if (message.includes("audio_unsupported")) return setAudioError(t("composer.audioUnsupported"), key);
		setError(scheduleDiagnostic(t, message) ?? message, key);
	};
	const setPending = (key: string, pending: boolean) =>
		useDraftStore.setState((s) => {
			const next = { ...s.pendingBySession };
			if (pending) next[key] = true;
			else delete next[key];
			return { pendingBySession: next };
		});

	const showFeedback = (message: string, tone: "info" | "warn" = "info") => {
		setFeedback({ message, tone });
		if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
		feedbackTimer.current = setTimeout(() => setFeedback(null), 2500);
	};

	const ensureSession = () => ensureComposerSession(options.activeSessionId);

	/** 执行内置命令（发送以 / 开头文本时的分发；未匹配则透传给 SDK 原生处理模板/skill/扩展命令） */
	const runSlashCommand = async (content: string, sessionId: string): Promise<boolean> => {
		if (isRetiredComposerSession(sessionId)) throw new Error(t("toast.remoteDailyUnavailable"));
		const [name, ...rest] = content.slice(1).split(/\s+/);
		// 名额判断与这里共用同一份「本地命令」清单：不在清单里的命令一律透传给 SDK（照常排队）
		if (!name || !LOCAL_SLASH_COMMANDS.has(name)) return false;
		const arg = rest.join(" ").trim();
		const pi = getExecutionApi(sessionId);
		switch (name) {
			case "compact":
				// 输入框上方不提醒（成功/失败都不提醒）：对话区的压缩分割线已经把「在干什么、成没成」说全了
				try {
					await pi.compact({ sessionId, customInstructions: arg || undefined });
				} catch {
					// 静默，理由见上
				}
				return true;
			case "name":
				if (arg) {
					await pi.setSessionName({ sessionId, name: arg });
					showFeedback(t("slash.feedback.renamed", { name: arg }));
					return true;
				}
				showFeedback(t("slash.feedback.noName"), "warn");
				return true;
			case "export": {
				const format = arg === "html" ? "html" : arg === "jsonl" ? "jsonl" : "jsonl";
				const contentOut = await pi.exportSession({ sessionId, format });
				const path = await getPi().saveFileDialog({
					defaultName: `pi-session-${Date.now()}.${format}`,
					content: contentOut,
				});
				showFeedback(path ? t("slash.feedback.exported", { path }) : t("slash.feedback.exportCancelled"));
				return true;
			}
			case "settings":
				useSettingsStore.getState().openWith();
				return true;
			default:
				// 模板/skill/扩展命令由 SDK 原生处理，原样透传
				return false;
		}
	};

	/**
	 * 真正的一轮发送（同步锁内）。从「确保有会话」到 prompt 落地都可能 await，
	 * 调用方必须先抢 `sendGuard` 再进来（见 handleSend 尾部的注释）。
	 */
	const sendNow = async (sent: {
		content: string;
		document?: ComposerDocument;
		goalText?: string;
		draft: DraftEntry;
		generation: number | undefined;
	}): Promise<void> => {
		const { content, document, goalText, draft, generation } = sent;
		let sessionId = options.activeSessionId;
		let recoveryKey = options.draftKey;
		let optimisticId: string | null = null;
		let rollback: (() => void) | undefined;
		setPending(options.draftKey, true);
		setError(null);
		try {
			if (!sessionId) {
				const target = useSessionsStore.getState().newSessionDraft;
				if (
					target?.generation !== generation ||
					newSessionDraftKey(target?.environment, target?.cwd) !== options.draftKey
				) {
					throw new Error(t("composer.targetChanged"));
				}
				sessionId = await ensureSession();
				if (!sessionId) throw new Error(t("slash.feedback.noSession"));
				recoveryKey = sessionId;
				setPending(recoveryKey, true);
			}
			if (goalText !== undefined) {
				await startGoal(sessionId, goalText, "composer");
				return;
			}
			if (isRetiredComposerSession(sessionId)) throw new Error(t("toast.remoteDailyUnavailable"));
			if (
				!document &&
				content.startsWith("/") &&
				draft.images.length === 0 &&
				(await runSlashCommand(content, sessionId))
			)
				return;
			rollback = useTranscriptStore.getState().reserveSend(sessionId);
			optimisticId =
				!rollback || (!document && content.startsWith("/"))
					? null
					: useTranscriptStore
							.getState()
							.appendOptimisticUser(sessionId, { text: content, images: draft.images, document });
			if (useSessionsStore.getState().activeSessionId === sessionId) notifyConversationSend(sessionId);
			await getExecutionApi(sessionId).prompt({
				sessionId,
				text: content,
				document,
				images: draft.images.length ? draft.images : undefined,
				...(draft.audio?.length ? { audio: draft.audio } : {}),
			});
		} catch (error) {
			if (sessionId && rollback) {
				if (optimisticId) useTranscriptStore.getState().removeOptimisticUser(sessionId, optimisticId);
				rollback();
			}
			const newGeneration = useSessionsStore.getState().newSessionDraft?.generation;
			restoreRejectedDraft(
				recoveryKey,
				draft,
				!options.activeSessionId && recoveryKey === options.draftKey && generation !== newGeneration,
			);
			setOperationError(error, recoveryKey);
		} finally {
			setPending(options.draftKey, false);
			if (recoveryKey !== options.draftKey) setPending(recoveryKey, false);
		}
	};

	const handleSend = async () => {
		// 图片准备可能跨越导航或一轮运行结束；发送检查读取原目标的当前状态。
		const current = options.activeSessionId
			? useTranscriptStore.getState().bySession[options.activeSessionId]
			: undefined;
		const pendingMessages = current?.pendingMessages ?? [];
		const compacting = current?.compacting ?? false;
		const agentActive = current?.agentActive ?? false;
		const currentDraft = useDraftStore.getState().bySession[options.draftKey] ?? EMPTY_DRAFT;
		const { images, quotes, slashCommand } = currentDraft;
		const text = draftText(currentDraft);
		// 选区引用置于正文前；文件和 skill 保留在正文原位置。
		const quoteBlock = buildQuoteBlock(quotes);
		const body = text.trim();
		let content = [quoteBlock, slashCommand ? `/${slashCommand}${body ? ` ${body}` : ""}` : body]
			.filter(Boolean)
			.join("\n\n");
		const hasReferences = currentDraft.document.parts.some((p) => p.type !== "text");
		const prefix = [quoteBlock ? `${quoteBlock}\n\n` : "", slashCommand ? `/${slashCommand} ` : ""].join("");
		const document = hasReferences
			? normalizeComposerDocument({
					version: 1,
					parts: [{ type: "text", text: prefix }, ...currentDraft.document.parts],
				})
			: undefined;
		if (document) content = composerDocumentText(document);
		// 运行中（streaming）不拦截：prompt 走 followUp 排队；仅防双击重发（sending）
		if (currentDraft.audio?.length) {
			if (!selectAudioModel(useSessionsStore.getState(), options.activeSessionId))
				return setAudioError(t("composer.audioUnsupported"));
			if (slashCommand || isComposerCommand(content)) return setAudioError(t("composer.audioCommand"));
		}
		if (
			(!content && images.length === 0 && !currentDraft.audio?.length) ||
			useDraftStore.getState().pendingBySession[options.draftKey]
		)
			return;
		if (options.activeSessionId && isRetiredComposerSession(options.activeSessionId)) {
			setError(t("toast.remoteDailyUnavailable"));
			return;
		}
		// Unlike ordinary slash arguments, preserve goal text verbatim after the first separator.
		const goalInvocation = slashCommand ? `/${slashCommand} ${text}` : text.trimStart();
		const goalPrefix = !currentDraft.extensionPrefillSource ? /^\/goal(?:\s|$)/.exec(goalInvocation) : null;
		const goalText = goalPrefix ? goalInvocation.slice(goalPrefix[0].length) : undefined;
		if (goalText !== undefined) {
			if (images.length > 0 || quotes.length > 0 || document) {
				setError(new GoalStartError("goal.attachments"));
				return;
			}
			try {
				const sessionId = options.activeSessionId ?? undefined;
				if (!goalText.trim()) {
					// A completed command pill is still a draft, not a request to open the goal panel.
					if (slashCommand === "goal") return;
					openComposerGoal(sessionId);
					setError(null);
					takeDraft(options.draftKey);
					return;
				}
				// If the target doesn't expose the operation, reject before creating a session.
				assertGoalSupported(sessionId);
			} catch (error) {
				setOperationError(error, options.draftKey);
				return;
			}
		}
		// 压缩中禁发普通消息；目标交给执行端在可引导时接入。
		if (goalText === undefined && compacting) {
			showFeedback(t("composer.compacting"), "warn");
			return;
		}
		// 图片门控：草稿残留图 + 当前模型不支持（如多模态切纯文本后）→ toast 提醒不发送，保住草稿
		if (
			images.length > 0 &&
			selectTargetModel(useSessionsStore.getState(), options.activeSessionId)?.imageInput === false
		) {
			pushToast("warning", "composer.imageUnsupported");
			return;
		}
		// 名额只约束会进入模型队列的消息：本地立即执行的命令不占名额、也不排队。
		// 暂停/停止后没有在跑的一轮，agentActive 为 false，天然不受名额限制（旧队列仍可携带恢复）。
		if (
			goalText === undefined &&
			agentActive &&
			!localSlashCommand({ content, hasDocument: Boolean(document), hasImages: images.length > 0 }) &&
			pendingMessages.length >= PENDING_LIMIT
		) {
			// toast 的第三参是详情正文，不做模板插值：标题只给固定文案
			pushToast(
				"warning",
				"composer.queueFullTitle",
				t("composer.queueFullDetail", { count: PENDING_LIMIT }),
			);
			return;
		}
		// 同步锁：`sending` 下一帧才生效，挡不住「draft 页要先 await 转正」这个窗口里的第二次触发
		// （两次 Enter 会共享同一次 createSession，然后各自 prompt 一遍 = 同一句话发两次）
		if (!sendGuard.current.tryAcquire()) return;
		try {
			const generation = useSessionsStore.getState().newSessionDraft?.generation;
			const draft = takeDraft(options.draftKey);
			await sendNow({ content, document, goalText, draft, generation });
		} finally {
			sendGuard.current.release();
		}
	};

	/**
	 * 整组回填（停止时用）：清空队列并把每条内容按原顺序追加到草稿末尾。
	 * 引导先于排队（生效顺序），两条队列都要回填——只回填 followUp 会把已引导的内容丢掉。
	 */
	const restoreQueue = async (sessionId: string) => {
		const cleared = await getExecutionApi(sessionId).clearQueue({ sessionId });
		const asInputs = (inputs: QueuedInput[] | undefined, texts: string[]) =>
			inputs ?? texts.map((text) => ({ document: composerDocumentFromText(text), images: [] }));
		const inputs = [
			...asInputs(cleared.steeringInputs, cleared.steering),
			...asInputs(cleared.followUpInputs, cleared.followUp),
		];
		useDraftStore.getState().updateDraft(sessionId, (d) => inputs.reduce(appendDraftInput, d));
	};

	/** 清队列成功后才回填，保留新编辑；所有异步结果都绑定原会话。 */
	const handleStop = async () => {
		const sessionId = options.activeSessionId;
		if (!sessionId) return;
		try {
			const abort = () => getExecutionApi(sessionId).abort({ sessionId });
			const goalActive = useTranscriptStore.getState().bySession[sessionId]?.goal?.status === "active";
			// abort first for a goal, so a pending queue round-trip can't race the next automatic wake.
			if (goalActive) await abort();
			await restoreQueue(sessionId);
			if (!goalActive) await abort();
		} catch (error) {
			setOperationError(error, sessionId);
		}
	};

	/** 逐条取回：只动这一条，其余留在队列里；回填规则与停止一致（追加到草稿末尾）。 */
	const handleRestoreItem = async (item: PendingMessage, focus: () => void) => {
		const sessionId = options.activeSessionId;
		if (!sessionId) return;
		try {
			const result = await getExecutionApi(sessionId).queueAction({
				sessionId,
				itemId: item.id,
				action: "restore",
			});
			if (result.restored)
				useDraftStore
					.getState()
					.updateDraft(sessionId, (d) => appendDraftInput(d, result.restored as QueuedInput));
			requestAnimationFrame(() => {
				if (useSessionsStore.getState().activeSessionId === sessionId) focus();
			});
		} catch (error) {
			setOperationError(error, sessionId);
		}
	};

	/** 引导：让这条在当前步骤结束后生效；成功后排到对话区，排队区不再显示它。 */
	const handleSteerItem = async (item: PendingMessage) => {
		const sessionId = options.activeSessionId;
		if (!sessionId) return;
		try {
			await steerPendingMessage(sessionId, item);
		} catch (error) {
			setOperationError(error, sessionId);
		}
	};

	/** 逐条删除：连同该条的图片与引用一起丢弃。 */
	const handleDeleteItem = async (item: PendingMessage) => {
		const sessionId = options.activeSessionId;
		if (!sessionId) return;
		try {
			await getExecutionApi(sessionId).queueAction({ sessionId, itemId: item.id, action: "delete" });
		} catch (error) {
			setOperationError(error, sessionId);
		}
	};

	// 卸载时清反馈计时器，防 setState on unmounted
	useEffect(() => {
		return () => {
			if (feedbackTimer.current) clearTimeout(feedbackTimer.current);
		};
	}, []);

	return {
		sending,
		error,
		setError,
		setAudioError,
		feedback,
		showFeedback,
		ensureSession,
		runSlashCommand,
		handleSend,
		handleStop,
		handleRestoreItem,
		handleDeleteItem,
		handleSteerItem,
	};
}
