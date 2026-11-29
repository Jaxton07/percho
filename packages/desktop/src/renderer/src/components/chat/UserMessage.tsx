import { formatSkillCommand } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import type { UIMessage } from "../../stores/transcript";
import { ReferenceText } from "../composer/ReferenceText";
import { HistoryImage } from "./history-image/HistoryImage";
import { ATTACHMENT_IMAGE_MODE } from "./history-image-layout";
import { ImagePreviewOverlay } from "./ImagePreview";
import { CopyButton, RecallButton } from "./message-actions";
import { UserMessageText } from "./UserMessageText";

/** 用户消息气泡：缩略图 + skill 调用气泡 + 文本气泡 + 操作行（复制/撤回）+ 全屏预览 */
export function UserMessage({ message }: { message: Extract<UIMessage, { kind: "user" }> }) {
	const t = useT();
	const [previewIndex, setPreviewIndex] = useState<number | null>(null);

	return (
		<div className="group flex justify-end">
			<div className="max-w-[85%]">
				{message.fromParentAgent && (
					<div className="mb-1 text-right text-ui-11 text-ink-faint">{t("message.fromParentAgent")}</div>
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
				{message.document ? (
					<div className="rounded-2xl rounded-br-md bg-user-bubble px-4 py-2.5 text-ui-15 leading-[1.7] text-ink shadow-soft select-text">
						<UserMessageText key={message.id}>
							<ReferenceText document={message.document} />
						</UserMessageText>
					</div>
				) : message.skill ? (
					<div className="rounded-2xl rounded-br-md bg-user-bubble px-4 py-2.5 text-ui-15 leading-[1.7] text-ink shadow-soft select-text">
						<div
							className={
								message.text ? "mb-1 font-mono text-ui-12 text-ink-dim" : "font-mono text-ui-12 text-ink-dim"
							}
						>
							{t("message.skillInvocation", { name: message.skill.name })}
						</div>
						{message.text && <UserMessageText key={message.id}>{message.text}</UserMessageText>}
					</div>
				) : (
					message.text && (
						<div className="rounded-2xl rounded-br-md bg-user-bubble px-4 py-2.5 text-ui-15 leading-[1.7] text-ink shadow-soft select-text">
							<UserMessageText key={message.id}>{message.text}</UserMessageText>
						</div>
					)
				)}
				{(message.skill || message.text || message.images.length > 0) && (
					<div className="mt-1 flex items-center justify-end gap-1">
						{(message.skill || message.text) && (
							<CopyButton text={message.skill ? formatSkillCommand(message.skill) : message.text} />
						)}
						{/* pending（乐观回显、权威消息未到）时不给「撤回」：后端还没这条消息，点了只会报错 */}
						{!message.pending && !message.fromParentAgent && (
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
