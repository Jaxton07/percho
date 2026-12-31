import { memo, useState } from "react";
import { useT } from "../../i18n";
import { Slot } from "../../plugins/Slot";
import { UI_SLOTS } from "../../plugins/slots";
import { useSessionsStore } from "../../stores/sessions";
import type { UIMessage } from "../../stores/transcript";
import { AssistantMessage } from "./AssistantMessage";
import { ErrorNote } from "./ErrorNote";
import { HistoryImage } from "./history-image/HistoryImage";
import { modeForImageCount } from "./history-image-layout";
import { ImagePreviewOverlay } from "./ImagePreview";
import { SavedPictures } from "./media/MediaMessage";
import { CopyButton, ForkButton } from "./message-actions";
import { ReadAloudButton } from "./ReadAloudButton";
import { SubagentRunCard } from "./SubagentRunCard";
import { SystemMessage } from "./SystemMessage";
import { UserMessage } from "./UserMessage";

/** 单条消息：按类型分发（用户气泡 / 图片块 / 子代理卡 / 错误卡 / 系统分割线 / 助手消息体） */
export const MessageItem = memo(function MessageItem({
	message,
	streaming,
	metaInGroup,
	showActions = true,
	sessionId = null,
}: {
	message: UIMessage;
	streaming?: boolean;
	/** 思考/工具已并入上方合并组，不再自行包裹（正文消息由 MessageList 调用） */
	metaInGroup?: boolean;
	/** 是否渲染操作行：仅轮次最后一段正文为 true（中间自言自语不挂复制/fork，减少噪音） */
	showActions?: boolean;
	/** 当前会话（错误卡重试/压缩动作需要） */
	sessionId?: string | null;
}) {
	const t = useT();
	const cwd = useSessionsStore(
		(s) => s.sessions.find((session) => session.sessionId === sessionId)?.cwd ?? null,
	);
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);

	if (message.kind === "user") {
		return <UserMessage message={message} sessionId={sessionId} />;
	}

	if (message.kind === "image") {
		const mode = modeForImageCount(message.images.length);
		return (
			<div>
				<div className={message.images.length <= 3 ? "flex gap-2" : "grid grid-cols-3 gap-2"}>
					{message.images.map((image, index) => (
						<HistoryImage
							// biome-ignore lint/suspicious/noArrayIndexKey: 图片列表不可变
							key={index}
							image={image}
							boxClass={mode.box}
							imgClass={mode.img}
							extraClass="rounded-xl border border-border"
							alt={t("message.image")}
							onOpen={() => setPreviewIndex(index)}
						/>
					))}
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

	if (message.kind === "subagent") {
		return <Slot name={UI_SLOTS.SubagentCard} props={{ runs: message.runs }} fallback={SubagentRunCard} />;
	}

	if (message.kind === "error") {
		// 统一报错卡（v2 无边框悬浮卡片；旧大红底纯文本分支已被替换）
		return <ErrorNote sessionId={sessionId} cardId={message.id} error={message.error} />;
	}

	if (message.kind === "system") {
		return <SystemMessage message={message} />;
	}

	return (
		<div className="group">
			<SavedPictures.Provider value={message.markdownImages}>
				<AssistantMessage
					sessionId={sessionId}
					cwd={cwd}
					text={message.text}
					thinking={message.thinking}
					tools={message.tools}
					streaming={streaming}
					metaInGroup={metaInGroup}
				/>
			</SavedPictures.Provider>
			{/* 操作行（仅轮次最后一段正文）：复制正文 + 本地朗读 + 从此处分叉；agent 回复结束后出现 */}
			{!streaming && message.text && showActions && (
				<div className="mt-0.5 flex items-center gap-1">
					<CopyButton text={message.text} />
					<ReadAloudButton text={message.text} />
					<ForkButton entryId={message.entryId} matchText={message.sourceText ?? message.text} />
				</div>
			)}
		</div>
	);
});
