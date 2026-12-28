import { type AudioReference, formatSkillCommand } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { audioTime } from "../../lib/audio";
import { withdrawPendingMessage } from "../../lib/pending-queue";
import {
	goalPanelContentId,
	goalPanelKey,
	isCompletedGoalPreview,
	toggleGoalSubmission,
	useGoalDraftStore,
} from "../../stores/goal";
import { useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { type UIMessage, useTranscriptStore } from "../../stores/transcript";
import { ReferenceText } from "../composer/ReferenceText";
import { PlayCircleIcon, TargetIcon } from "../icons";
import { HistoryImage } from "./history-image/HistoryImage";
import { ATTACHMENT_IMAGE_MODE } from "./history-image-layout";
import { ImagePreviewOverlay } from "./ImagePreview";
import { Player } from "./media/Player";
import { CopyButton, RecallButton } from "./message-actions";
import { UserMessageText } from "./UserMessageText";

/**
 * 用户消息气泡：缩略图 + skill 调用气泡 + 文本气泡 + 操作行（目标/复制/撤回）+ 全屏预览。
 * `steering` 存在时是“引导中”状态：顶部一行小字说明生效时机、气泡内一道横向高光，可撤回成排队。
 */
const bubbleClass =
	"rounded-2xl rounded-br-md bg-user-bubble px-4 py-2.5 text-ui-15 leading-[1.7] text-ink shadow-soft select-text";

/** 引导中的横向高光：白色叠加（浅灰底用 ink 只会变脏），深色主题压到 14% */
function SteeringSweep() {
	return <span aria-hidden="true" className="queue-sweep pointer-events-none absolute inset-0" />;
}

function AudioAttachment({ clip, sessionId }: { clip: AudioReference; sessionId?: string | null }) {
	const t = useT();
	const [opened, open] = useState(false);
	if (opened && sessionId)
		return (
			<Player inline showAudioName asset={clip.digest} target={clip.name} sessionId={sessionId} cwd={null} />
		);
	return (
		<button
			type="button"
			disabled={!sessionId}
			className="inline-flex max-w-full items-center gap-1.5 rounded-2xl bg-user-bubble px-4 py-2 align-middle text-ink"
			onClick={() => open(true)}
		>
			<PlayCircleIcon className="shrink-0" />
			<span className="sr-only">{t("media.play")} </span>
			<span className="truncate">{clip.name}</span>
			<span className="shrink-0 tabular-nums">· {audioTime(clip.duration)}</span>
		</button>
	);
}

export function UserMessage({
	message,
	sessionId,
}: {
	message: Extract<UIMessage, { kind: "user" }>;
	sessionId?: string | null;
}) {
	const t = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);
	const steeringId = message.steering?.itemId;
	const submissionId = message.goalSubmissionId;

	return (
		<div className="group flex justify-end">
			<div className="max-w-[85%]">
				{message.fromParentAgent && (
					<div className="mb-1 text-right text-ui-11 text-ink-faint">{t("message.fromParentAgent")}</div>
				)}
				{steeringId && (
					<div className="mb-1 flex items-center justify-end gap-2 text-ui-11 text-ink-faint">
						<span>{t("composer.steering")}</span>
						<button
							type="button"
							className="rounded-md px-1 py-0.5 text-ink-faint opacity-0 transition-opacity group-hover:opacity-100 hover:bg-hover hover:text-ink-2 focus-visible:opacity-100"
							onClick={() => {
								if (!sessionId) return;
								void withdrawPendingMessage(sessionId, steeringId).catch((error) =>
									pushToast("warning", "toast.queueActionFailed", String(error)),
								);
							}}
						>
							{t("composer.steeringWithdraw")}
						</button>
					</div>
				)}
				{message.images.length > 0 && (
					<div className="mb-1.5 flex flex-wrap justify-end gap-1.5">
						{message.images.map((image, index) => (
							<HistoryImage
								// biome-ignore lint/suspicious/noArrayIndexKey: 缩略图列表不可变（删除为整列表替换）
								key={index}
								image={image}
								boxClass={ATTACHMENT_IMAGE_MODE.box}
								imgClass={ATTACHMENT_IMAGE_MODE.img}
								extraClass="rounded-lg border border-border"
								alt={`${t("composer.previewImage")} ${index + 1}`}
								onOpen={() => setPreviewIndex(index)}
							/>
						))}
					</div>
				)}
				{message.document?.audio?.map((clip, index) => (
					<div
						className="my-1 text-ui-13"
						key={
							clip.batch +
							":" +
							clip.digest +
							":" +
							message.document?.audio?.slice(0, index).filter((a) => a.digest === clip.digest).length
						}
					>
						<AudioAttachment clip={clip} sessionId={steeringId ? null : sessionId} />
					</div>
				))}
				{message.document && !message.text && message.document.audio?.length ? null : message.document ? (
					<div className={`${bubbleClass}${steeringId ? " relative overflow-hidden" : ""}`}>
						{steeringId && <SteeringSweep />}
						<span className={steeringId ? "relative" : undefined}>
							<UserMessageText key={message.id}>
								<ReferenceText document={message.document} />
							</UserMessageText>
						</span>
					</div>
				) : message.skill ? (
					<div className={`${bubbleClass}${steeringId ? " relative overflow-hidden" : ""}`}>
						{steeringId && <SteeringSweep />}
						<div className={`relative ${message.text ? "mb-1" : ""} font-mono text-ui-12 text-ink-dim`}>
							{t("message.skillInvocation", { name: message.skill.name })}
						</div>
						{message.text && (
							<span className="relative">
								<UserMessageText key={message.id}>{message.text}</UserMessageText>
							</span>
						)}
					</div>
				) : (
					message.text && (
						<div className={`${bubbleClass}${steeringId ? " relative overflow-hidden" : ""}`}>
							{steeringId && <SteeringSweep />}
							<span className={steeringId ? "relative" : undefined}>
								<UserMessageText key={message.id}>{message.text}</UserMessageText>
							</span>
						</div>
					)
				)}
				{(submissionId !== undefined ||
					message.skill ||
					message.text ||
					message.document?.audio?.length ||
					message.images.length > 0) && (
					<div className="mt-1 flex items-center justify-end gap-1">
						{submissionId !== undefined && (
							<GoalSubmissionButton sessionId={sessionId ?? undefined} submissionId={submissionId} />
						)}
						{(message.skill || message.text) && (
							<CopyButton text={message.skill ? formatSkillCommand(message.skill) : message.text} />
						)}
						{/* 乐观回显、主代理消息和目标提交都不是可撤回的 SDK 输入。 */}
						{submissionId === undefined && !message.pending && !message.fromParentAgent && (
							<RecallButton
								entryId={message.entryId}
								matchText={message.sourceText ?? message.text}
								timestamp={message.timestamp}
							/>
						)}
					</div>
				)}
			</div>
			{previewIndex !== null && (
				<ImagePreviewOverlay
					images={message.images}
					initialIndex={previewIndex}
					onClose={() => setPreviewIndex(null)}
				/>
			)}
		</div>
	);
}

function GoalSubmissionButton({ sessionId, submissionId }: { sessionId?: string; submissionId: string }) {
	const t = useT();
	const goal = useTranscriptStore((state) => (sessionId ? state.bySession[sessionId]?.goal : undefined));
	const readOnly = useSessionsStore(
		(state) => state.sessions.find((session) => session.sessionId === sessionId)?.readOnly === true,
	);
	const draft = useGoalDraftStore((state) => state.panels[goalPanelKey(sessionId)]);
	const available = !readOnly && goal?.submissionId === submissionId;
	const completed = goal?.status === "completed";
	const expanded = available && (completed ? isCompletedGoalPreview(goal, draft) : !!draft?.open);
	const label = t(expanded ? "goal.collapse" : "goal.expand");
	const unavailable = available ? undefined : t("goal.submissionUnavailable");
	return (
		<button
			type="button"
			aria-label={label}
			aria-description={unavailable}
			aria-disabled={!available || undefined}
			aria-expanded={available ? expanded : undefined}
			aria-controls={
				sessionId && available && (!completed || expanded) ? goalPanelContentId(sessionId) : undefined
			}
			title={unavailable ?? label}
			className={`flex h-6 w-6 items-center justify-center rounded-md text-ink-faint transition-colors duration-150 ${available ? "hover:bg-border/70 hover:text-ink-2 aria-expanded:text-ink-2" : "cursor-not-allowed opacity-50"}`}
			onClick={() => {
				if (sessionId && available) toggleGoalSubmission(sessionId, submissionId);
			}}
		>
			<TargetIcon size={16} />
		</button>
	);
}
