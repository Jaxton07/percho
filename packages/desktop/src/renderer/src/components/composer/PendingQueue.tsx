import type { PendingMessage } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { audioTime } from "../../lib/audio";
import { ArrowUpIcon, ChevronRightIcon, TrashIcon, UndoIcon } from "../icons";

/** 卡高 / 收起时每张错开 / 展开时卡间距 / 收起时逐级内缩（设计稿定的四个数） */
const CARD_H = 36;
const PEEK = 12;
const GAP = 6;
const INSET = 6;

/** 收起与展开共用的过渡：位置、高度、底色、投影、箭头旋转同一条曲线 */
const MOTION = "duration-300 ease-[cubic-bezier(.22,1.12,.36,1)] motion-reduce:transition-none";

interface PendingQueueProps {
	/** 只含排队项（引导项在对话区做气泡，不在这里） */
	items: readonly PendingMessage[];
	/** 执行端不支持逐条操作（旧远端运行时）时不传，整组操作区都不出现 */
	onRestore?: (item: PendingMessage) => void;
	onDelete?: (item: PendingMessage) => void;
	/** 运行中才给「引导」；暂停/停止/压缩中没有可介入的步骤，传 undefined 即留空位 */
	onSteer?: (item: PendingMessage) => void;
}

/**
 * 输入框上方的待发送区：一条消息一张悬浮卡。
 * 收起时只显示顶层整张、后面几张露出一条边；顶层行首的箭头在收起 / 展开之间切换。
 * 条数不上文字，靠叠层表达；读屏由箭头名称报出总数。
 */
export function PendingQueue({ items, onRestore, onDelete, onSteer }: PendingQueueProps) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const count = items.length;
	if (count === 0) return null;
	// 只剩一条时展开没有意义，按收起处理，避免出现看不到内容的展开态
	const open = expanded && count > 1;
	const height = open ? count * CARD_H + (count - 1) * GAP : CARD_H + (count - 1) * PEEK;

	return (
		<ul
			className={`relative mb-1.5 list-none transition-[height] ${MOTION}`}
			style={{ height }}
			aria-label={t("composer.pendingQueue")}
		>
			{items.map((item, index) => {
				const top = open ? index * (CARD_H + GAP) : index * PEEK;
				const inset = open ? 0 : index * INSET;
				// 收起时只有顶层可交互：后面的卡不接收指针、也不进 Tab 顺序
				const interactive = open || index === 0;
				const scheduled = item.source === "scheduled";
				const restore = scheduled ? undefined : onRestore;
				const steer = scheduled ? undefined : onSteer;
				const tone = open
					? "bg-surface shadow-soft"
					: index === 0
						? "bg-surface shadow-pop"
						: "bg-bubble shadow-soft pointer-events-none";
				return (
					<li
						key={item.id || index}
						data-card
						aria-hidden={interactive ? undefined : true}
						className={`group/card absolute flex h-9 items-center overflow-hidden rounded-xl pl-2.5 pr-3 transition-[top,left,right,background-color,box-shadow] ${MOTION} ${tone}`}
						style={{ top, left: inset, right: inset, zIndex: 50 - index }}
					>
						<span className="mr-1 grid h-3.5 w-3.5 shrink-0 place-items-center">
							{index === 0 && count > 1 && (
								<button
									type="button"
									data-stack-toggle
									className="flex h-3.5 w-3.5 items-center justify-center rounded text-ink-faint transition-colors hover:text-ink-2"
									aria-expanded={open}
									aria-label={t(open ? "composer.pendingCollapse" : "composer.pendingExpand", {
										count,
									})}
									onClick={() => setExpanded((value) => !value)}
								>
									<span
										className={`flex h-3.5 w-3.5 items-center justify-center transition-transform ${MOTION} ${open ? "rotate-90" : "rotate-180"}`}
									>
										<ChevronRightIcon size={14} />
									</span>
								</button>
							)}
						</span>
						{/* 收起时后面几张只露出底边：文字不画，否则会把半截字透出来 */}
						{interactive && (
							<span className="min-w-0 flex-1 truncate text-ui-13 text-ink-2">
								{scheduled && <span className="mr-2 text-ink-faint">{t("composer.pendingScheduled")}</span>}
								{item.document?.audio?.map((a) => `${a.name} · ${audioTime(a.duration)}`).join(", ")}{" "}
								{item.text}
							</span>
						)}
						{interactive && (restore || onDelete || steer) && (
							<div className="pointer-events-none absolute inset-y-0 right-0 flex items-center gap-0.5 pr-0.5 opacity-0 transition-opacity group-hover/card:opacity-100 group-focus-within/card:opacity-100">
								{/* 渐变遮罩压住文字；不用 backdrop-blur（遮罩边缘会露出直角） */}
								<span
									aria-hidden="true"
									className="absolute inset-0 bg-gradient-to-l from-surface via-surface/90 to-transparent [mask-image:linear-gradient(to_left,black_50%,transparent)]"
								/>
								{restore && (
									<PendingAction
										label={t("composer.pendingRestore")}
										onClick={() => restore(item)}
										icon={<UndoIcon size={14} />}
									/>
								)}
								{steer && (
									<PendingAction
										label={t("composer.pendingSteer")}
										onClick={() => steer(item)}
										icon={<ArrowUpIcon size={14} />}
									/>
								)}
								{onDelete && (
									<PendingAction
										label={t("composer.pendingDelete")}
										onClick={() => onDelete(item)}
										icon={<TrashIcon size={14} />}
									/>
								)}
							</div>
						)}
					</li>
				);
			})}
		</ul>
	);
}

function PendingAction({
	label,
	onClick,
	icon,
}: {
	label: string;
	onClick: () => void;
	icon: React.ReactNode;
}) {
	return (
		<button
			type="button"
			className="pointer-events-auto relative grid h-6 w-6 place-items-center rounded-md text-ink-faint transition-colors hover:text-ink-2"
			aria-label={label}
			onClick={onClick}
		>
			{icon}
		</button>
	);
}
