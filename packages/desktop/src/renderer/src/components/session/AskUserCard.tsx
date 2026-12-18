import type { AskUserAnswer, AskUserQuestion, ExtensionDialogRespond } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../i18n";
import { CheckIcon, ChevronRightIcon, CloseIcon, HelpIcon, PencilIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";

interface Draft {
	selected: string[];
	custom: string;
}

const EMPTY: Draft = { selected: [], custom: "" };
const answered = (draft: Draft | undefined) =>
	!!draft && (draft.selected.length > 0 || draft.custom.trim() !== "");

/** 被省略的文字（单行 truncate / 多行 line-clamp）：悬停时量一下，只有真的放不下才显示全文 */
function ClippedText({
	text,
	className,
	wrapperClassName,
}: {
	text: string;
	className: string;
	wrapperClassName: string;
}) {
	const ref = useRef<HTMLSpanElement>(null);
	const [open, setOpen] = useState(false);
	return (
		<Tooltip label={text} open={open} className={wrapperClassName}>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: 悬停只决定是否显示全文提示，不承载交互 */}
			<span
				ref={ref}
				onMouseEnter={() => {
					const el = ref.current;
					setOpen(!!el && (el.scrollWidth > el.clientWidth || el.scrollHeight > el.clientHeight));
				}}
				onMouseLeave={() => setOpen(false)}
				className={className}
			>
				{text}
			</span>
		</Tooltip>
	);
}

function IconButton({
	label,
	disabled,
	onClick,
	children,
}: {
	label: string;
	disabled?: boolean;
	onClick: () => void;
	children: React.ReactNode;
}) {
	return (
		<button
			type="button"
			aria-label={label}
			disabled={disabled}
			onClick={onClick}
			className="flex size-6 items-center justify-center rounded-md text-ink-faint transition-colors hover:bg-hover hover:text-ink-2 disabled:opacity-40 disabled:hover:bg-transparent"
		>
			{children}
		</button>
	);
}

/**
 * ask_user 提问卡片（停靠槽内，替换输入框）：题目标签 + 箭头翻页、序号选项、自行撰写回复 + 胶囊按钮。
 * 只收集答案；校验与结算在 backend。关闭（× / Esc）由外层停靠槽统一应答 cancelled。
 */
export function AskUserCard({
	questions,
	queueCount,
	disabled,
	onRespond,
	onClose,
}: {
	questions: AskUserQuestion[];
	queueCount: number;
	disabled: boolean;
	onRespond: (answer: ExtensionDialogRespond) => void;
	onClose: () => void;
}) {
	const t = useT();
	const [current, setCurrent] = useState(0);
	const [drafts, setDrafts] = useState<Draft[]>(() => questions.map(() => EMPTY));
	const [highlight, setHighlight] = useState(0);
	const rootRef = useRef<HTMLDivElement>(null);
	const question = questions[current] as AskUserQuestion;
	const draft = drafts[current] ?? EMPTY;
	const multi = questions.length > 1;
	const last = current === questions.length - 1;

	useEffect(() => {
		if (!disabled) rootRef.current?.focus();
	}, [disabled]);

	const go = (index: number) => {
		setCurrent(index);
		setHighlight(0);
	};

	const submit = (next: Draft[]) => {
		const answers: AskUserAnswer[] = next.map((d) => {
			const custom = d.custom.trim();
			return custom ? { selected: d.selected, custom } : { selected: d.selected };
		});
		onRespond({ answers });
	};

	/** 本题已定：中间题翻到下一题，最后一题（或单题）提交整张卡 */
	const advance = (next: Draft[]) => {
		if (multi && !last) go(current + 1);
		else submit(next);
	};

	const update = (value: Draft) => {
		const next = drafts.map((d, i) => (i === current ? value : d));
		setDrafts(next);
		return next;
	};

	const choose = (index: number) => {
		const label = question.options[index]?.label;
		if (label === undefined) return;
		setHighlight(index);
		if (question.multiSelect) {
			const selected = draft.selected.includes(label)
				? draft.selected.filter((l) => l !== label)
				: question.options.map((o) => o.label).filter((l) => l === label || draft.selected.includes(l));
			update({ ...draft, selected });
			return;
		}
		advance(update({ selected: [label], custom: "" }));
	};

	const primary = () => {
		if (answered(draft)) advance(drafts);
	};

	const skip = () => advance(update(EMPTY));

	const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
		if (disabled || e.key === "Escape") return;
		const typing = e.target instanceof HTMLInputElement;
		if (typing) {
			if (e.key === "Enter" && !e.nativeEvent.isComposing) {
				e.preventDefault();
				primary();
			}
			return;
		}
		if (/^[1-9]$/.test(e.key) && Number(e.key) <= question.options.length) {
			e.preventDefault();
			choose(Number(e.key) - 1);
		} else if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			const n = question.options.length;
			setHighlight((h) => (h + (e.key === "ArrowDown" ? 1 : n - 1)) % n);
		} else if (e.key === "Enter" && e.target === e.currentTarget) {
			// 焦点在按钮上（Tab 到关闭 / 跳过 / 翻页）时 Enter 交给按钮本身
			e.preventDefault();
			choose(highlight);
		} else if (multi && e.key === "ArrowLeft" && current > 0) {
			e.preventDefault();
			go(current - 1);
		} else if (multi && e.key === "ArrowRight" && !last) {
			e.preventDefault();
			go(current + 1);
		}
	};

	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: 聚焦容器吃键盘（数字直选 / 方向键 / 翻页），Esc 冒泡给停靠槽
		<div
			ref={rootRef}
			tabIndex={-1}
			onKeyDown={onKeyDown}
			className="flex min-h-0 flex-col gap-2.5 outline-none"
		>
			<div className="flex min-h-6 items-center gap-2">
				<span className="flex-none text-ink-faint" aria-hidden="true">
					<HelpIcon size={14} />
				</span>
				{multi ? (
					<div className="-my-0.5 flex min-w-0 flex-1 items-center gap-0.5 overflow-hidden">
						{questions.map((q, i) => (
							<button
								// biome-ignore lint/suspicious/noArrayIndexKey: 题目无稳定 id，顺序即身份
								key={i}
								type="button"
								onClick={() => go(i)}
								aria-current={i === current ? "step" : undefined}
								className={`flex max-w-[140px] shrink-0 items-center gap-1 rounded-[7px] px-2 py-0.5 text-ui-12 transition-colors ${
									i === current
										? "bg-hover font-medium text-ink"
										: answered(drafts[i])
											? "text-ink-dim hover:bg-hover hover:text-ink-2"
											: "text-ink-faint hover:bg-hover hover:text-ink-2"
								}`}
							>
								<ClippedText text={q.header} wrapperClassName="min-w-0" className="min-w-0 truncate" />
								{i !== current && answered(drafts[i]) && (
									<span className="flex-none text-ink-faint">
										<CheckIcon size={9} />
									</span>
								)}
							</button>
						))}
					</div>
				) : (
					<ClippedText
						text={question.header}
						wrapperClassName="min-w-0 flex-1"
						className="min-w-0 truncate text-ui-13 text-ink-dim"
					/>
				)}
				{queueCount > 0 && (
					<span className="shrink-0 text-ui-11 text-ink-faint">
						{t("interaction.queueMore", { count: queueCount })}
					</span>
				)}
				{multi && (
					<div className="flex items-center gap-0.5">
						<IconButton
							label={t("interaction.askUser.previous")}
							disabled={current === 0}
							onClick={() => go(current - 1)}
						>
							<span className="flex rotate-180">
								<ChevronRightIcon size={14} />
							</span>
						</IconButton>
						<span className="min-w-9 text-center text-ui-12 text-ink-faint tabular-nums">
							{current + 1} / {questions.length}
						</span>
						<IconButton label={t("interaction.askUser.next")} disabled={last} onClick={() => go(current + 1)}>
							<ChevronRightIcon size={14} />
						</IconButton>
					</div>
				)}
				<IconButton label={t("interaction.askUser.close")} onClick={onClose}>
					<CloseIcon size={10} />
				</IconButton>
			</div>
			{/* 卡片限高时问题与选项在这里内部滚动；顶部行和底部回复行固定 */}
			<div className="-mx-2 flex min-h-0 flex-col gap-2.5 overflow-y-auto px-2">
				<div className="flex items-baseline gap-2">
					<p className="min-w-0 flex-1 text-ui-14 font-medium leading-relaxed tracking-[-0.01em] break-words whitespace-pre-wrap text-ink">
						{question.question}
					</p>
					{question.multiSelect && (
						<span className="shrink-0 text-ui-11 text-ink-faint">{t("interaction.askUser.multiSelect")}</span>
					)}
				</div>
				<div className="-mx-2 flex flex-col gap-px">
					{question.options.map((option, i) => {
						const selected = draft.selected.includes(option.label);
						return (
							<button
								key={option.label}
								type="button"
								aria-pressed={selected}
								onClick={() => choose(i)}
								onMouseEnter={() => setHighlight(i)}
								className={`flex items-start gap-2.5 rounded-[9px] px-2 py-1.5 text-left transition-colors ${
									i === highlight ? "bg-hover" : ""
								}`}
							>
								<span
									className={`mt-px flex h-5 w-5 flex-none items-center justify-center rounded-[5px] text-ui-11 tabular-nums transition-colors ${
										selected ? "bg-ink text-canvas" : "border-[0.5px] border-border bg-hover text-ink-dim"
									}`}
								>
									{i + 1}
								</span>
								<span className="min-w-0 flex-1">
									<span
										className={`block text-ui-13 leading-5 break-words ${selected ? "font-medium text-ink" : "text-ink-2"}`}
									>
										{option.label}
									</span>
									{option.description && (
										<ClippedText
											text={option.description}
											wrapperClassName="w-full"
											className="line-clamp-2 text-ui-12 leading-snug text-ink-faint"
										/>
									)}
								</span>
							</button>
						);
					})}
				</div>
			</div>
			<div className="flex items-center gap-2 pt-0.5">
				<span className={`flex-none ${draft.custom ? "text-ink-dim" : "text-ink-faint"}`}>
					<PencilIcon size={14} />
				</span>
				<input
					type="text"
					value={draft.custom}
					placeholder={t("interaction.askUser.customPlaceholder")}
					onChange={(e) => {
						const custom = e.currentTarget.value;
						update({
							custom,
							selected: question.multiSelect || custom.trim() === "" ? draft.selected : [],
						});
					}}
					className="min-w-0 flex-1 border-none bg-transparent text-ui-13 text-ink outline-none placeholder:text-ink-faint"
				/>
				<button
					type="button"
					onClick={skip}
					className="shrink-0 rounded-full border border-border px-3.5 py-1.5 text-ui-115 text-ink-2 transition-colors hover:bg-hover"
				>
					{t("interaction.askUser.skip")}
				</button>
				<button
					type="button"
					onClick={primary}
					disabled={!answered(draft)}
					className="shrink-0 rounded-full bg-ink px-3.5 py-1.5 text-ui-115 text-canvas disabled:opacity-30"
				>
					{multi && !last ? t("interaction.askUser.next") : t("interaction.submit")}
				</button>
			</div>
		</div>
	);
}
