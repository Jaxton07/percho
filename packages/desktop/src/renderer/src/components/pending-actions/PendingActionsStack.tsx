import { useEffect, useId, useRef, useState } from "react";
import { useI18nStore, useT } from "../../i18n";
import { errText } from "../../lib/error-text";
import {
	formatPendingAge,
	type PendingAction,
	type PendingActionsStackProps,
	type PendingItem,
} from "../../lib/pending-actions";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { pushToast } from "../../stores/toasts";
import { ArrowRightIcon, ChevronDownIcon, HelpIcon, InfoIcon, SparklesIcon, WarningIcon } from "../icons";

const MAX_VISIBLE_LAYERS = 3;

function Glyph({ item }: { item: PendingItem }) {
	if (item.glyph === "approval") return <WarningIcon size={16} />;
	if (item.glyph === "question") return <HelpIcon size={16} />;
	if (item.glyph === "memory") return <SparklesIcon size={16} />;
	return <InfoIcon size={16} />;
}

function toneClass(tone: PendingItem["tone"]): string {
	if (tone === "warning") return "text-warn";
	if (tone === "accent") return "text-accent";
	return "text-ink-dim";
}

function actionClass(tone: PendingAction["tone"]): string {
	return tone === "primary"
		? "pointer-events-auto inline-flex h-7 items-center whitespace-nowrap rounded-full bg-ink px-3.5 text-ui-11 font-medium text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-40 disabled:hover:bg-ink focus-visible:ring-2 focus-visible:ring-ink-faint focus-visible:outline-none"
		: "pointer-events-auto inline-flex h-7 items-center whitespace-nowrap rounded-full border border-border bg-surface px-3 text-ui-11 font-medium text-ink-2 transition-colors hover:bg-hover disabled:opacity-40 disabled:hover:bg-surface focus-visible:ring-2 focus-visible:ring-ink-faint focus-visible:outline-none";
}

function PendingCard({
	item,
	now,
	language,
	busyActionId,
	onOpen,
	onAction,
}: {
	item: PendingItem;
	now: number;
	language: ReturnType<typeof useI18nStore.getState>["language"];
	busyActionId?: string;
	onOpen: (item: PendingItem) => void;
	onAction: (item: PendingItem, action: PendingAction) => void;
}) {
	const t = useT();
	const openLabel = item.openLabel ?? t("pendingActions.openSession");
	const busy = busyActionId !== undefined;
	return (
		// biome-ignore lint/a11y/useKeyWithClickEvents: pointer shortcut; keyboard entry is the explicit open-session button
		<li
			data-pending-item={item.id}
			aria-label={t("pendingActions.itemAria", { source: item.source, title: item.title })}
			onClick={(event) => {
				if (event.target instanceof Element && event.target.closest("button")) return;
				onOpen(item);
			}}
			className="pending-card-enter pointer-events-auto relative z-30 flex h-[120px] w-full flex-col rounded-[18px] bg-surface/75 p-3 shadow-pop backdrop-blur-xl transition-colors duration-200 hover:bg-surface/85 motion-reduce:transition-none"
		>
			<div className="flex items-start gap-3">
				<span
					className={`flex size-8 shrink-0 items-center justify-center rounded-[10px] bg-surface/80 shadow-soft ${toneClass(item.tone)}`}
				>
					<Glyph item={item} />
				</span>
				<div className="min-w-0 flex-1">
					<div className="flex items-center gap-2 text-ui-11 leading-4">
						<span className="min-w-0 truncate font-medium text-ink-2">{item.source}</span>
						<span className="ml-auto shrink-0 text-ink-faint">
							{formatPendingAge(item.createdAt, now, language, t)}
						</span>
					</div>
					<h3 className="mt-0.5 truncate text-ui-13 leading-snug font-semibold text-ink">{item.title}</h3>
					{item.detail &&
						(item.detail.kind === "code" ? (
							<p className="mt-1 inline-block max-w-full truncate rounded-md bg-hover/70 px-1.5 py-0.5 font-mono text-ui-11 leading-4 text-ink-2">
								{item.detail.text}
							</p>
						) : (
							<p className="mt-1 truncate text-ui-11 leading-4 text-ink-dim">{item.detail.text}</p>
						))}
				</div>
			</div>
			<div className="mt-auto flex min-h-7 items-center gap-2">
				<button
					type="button"
					data-pending-open={item.id}
					aria-label={t("pendingActions.openActionAria", { label: openLabel, title: item.title })}
					onClick={(event) => {
						event.stopPropagation();
						onOpen(item);
					}}
					className="pointer-events-auto -ml-1.5 inline-flex h-7 items-center gap-1 whitespace-nowrap rounded-full px-2 text-ui-11 font-medium text-ink-2 transition-colors hover:bg-hover focus-visible:ring-2 focus-visible:ring-ink-faint focus-visible:outline-none"
				>
					<ArrowRightIcon size={12} />
					<span>{openLabel}</span>
				</button>
				{item.unavailableReason ? (
					<span className="ml-auto min-w-0 truncate text-right text-ui-11 text-ink-faint">
						{item.unavailableReason}
					</span>
				) : (
					<div className="ml-auto flex shrink-0 items-center gap-1.5">
						{item.actions.map((action) => {
							const active = busyActionId === action.id;
							return (
								<button
									key={action.id}
									type="button"
									disabled={busy}
									onClick={(event) => {
										event.stopPropagation();
										onAction(item, action);
									}}
									className={actionClass(action.tone)}
								>
									{active ? (
										<>
											<span className="mr-1.5 inline-block size-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent align-[-2px] motion-reduce:animate-none" />
											{t("pendingActions.processing")}
										</>
									) : (
										action.label
									)}
								</button>
							);
						})}
					</div>
				)}
			</div>
		</li>
	);
}

function ExpandedPendingList({
	listId,
	items,
	now,
	language,
	busyById,
	onOpen,
	onAction,
}: {
	listId: string;
	items: PendingItem[];
	now: number;
	language: ReturnType<typeof useI18nStore.getState>["language"];
	busyById: Record<string, string>;
	onOpen: (item: PendingItem) => void;
	onAction: (item: PendingItem, action: PendingAction) => void;
}) {
	const listRef = useRef<HTMLUListElement>(null);
	useEdgeFade(listRef);
	return (
		<ul
			ref={listRef}
			id={listId}
			className="edge-fade m-0 flex min-h-0 w-full list-none flex-col gap-2 overflow-y-auto overscroll-contain p-0 [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
		>
			{items.map((item) => (
				<PendingCard
					key={item.id}
					item={item}
					now={now}
					language={language}
					busyActionId={busyById[item.id]}
					onOpen={onOpen}
					onAction={onAction}
				/>
			))}
		</ul>
	);
}

export function PendingActionsStack({
	items,
	onOpen,
	offsetBelowBackButton = false,
}: PendingActionsStackProps & { offsetBelowBackButton?: boolean }) {
	const t = useT();
	const language = useI18nStore((state) => state.language);
	const [expanded, setExpanded] = useState(false);
	const [busyById, setBusyById] = useState<Record<string, string>>({});
	const [now, setNow] = useState(() => Date.now());
	const listId = useId();
	const containerRef = useRef<HTMLElement>(null);
	const expandButtonRef = useRef<HTMLButtonElement>(null);
	const collapseButtonRef = useRef<HTMLButtonElement>(null);
	const toggleFocusRef = useRef<"expand" | "collapse" | null>(null);
	const lastFocusedIdRef = useRef<string | null>(null);
	const previousIdsRef = useRef<string[]>([]);

	useEffect(() => {
		if (!items.length) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		return () => clearInterval(timer);
	}, [items.length]);

	useEffect(() => {
		if (items.length <= 1) setExpanded(false);
	}, [items.length]);

	useEffect(() => {
		const clearFocus = (event: PointerEvent) => {
			if (containerRef.current?.contains(event.target as Node)) return;
			lastFocusedIdRef.current = null;
		};
		document.addEventListener("pointerdown", clearFocus, true);
		return () => document.removeEventListener("pointerdown", clearFocus, true);
	}, []);

	useEffect(() => {
		const target = toggleFocusRef.current;
		if (!target) return;
		toggleFocusRef.current = null;
		if (expanded && items.length > 1) {
			collapseButtonRef.current?.focus({ preventScroll: true });
			return;
		}
		const expand = expandButtonRef.current;
		if (expand) {
			expand.focus({ preventScroll: true });
			return;
		}
		containerRef.current?.querySelector<HTMLButtonElement>("[data-pending-open]")?.focus({
			preventScroll: true,
		});
	}, [expanded, items.length]);

	useEffect(() => {
		const currentIds = items.map((item) => item.id);
		const previousIds = previousIdsRef.current;
		previousIdsRef.current = currentIds;
		const focusedId = lastFocusedIdRef.current;
		if (!focusedId) return;
		const container = containerRef.current;
		const active = document.activeElement;
		const activeInside =
			active instanceof HTMLElement && active !== document.body && Boolean(container?.contains(active));
		const removed = !currentIds.includes(focusedId);
		if (!removed && activeInside) return;
		lastFocusedIdRef.current = null;
		if (!currentIds.length || !container || activeInside) return;
		const removedIndex = previousIds.indexOf(focusedId);
		const nextId = removed
			? currentIds[Math.min(Math.max(removedIndex, 0), currentIds.length - 1)]
			: currentIds[0];
		const button = Array.from(container.querySelectorAll<HTMLButtonElement>("[data-pending-open]")).find(
			(candidate) => candidate.closest<HTMLElement>("[data-pending-item]")?.dataset.pendingItem === nextId,
		);
		button?.focus({ preventScroll: true });
	}, [items]);

	if (!items.length) return null;
	const topItem = items[0];
	if (!topItem) return null;

	const showExpanded = expanded && items.length > 1;
	const behind = Math.min(items.length - 1, MAX_VISIBLE_LAYERS - 1);
	const runAction = async (item: PendingItem, action: PendingAction) => {
		if (busyById[item.id]) return;
		setBusyById((current) => ({ ...current, [item.id]: action.id }));
		try {
			await action.run();
		} catch (error) {
			pushToast("warning", "interaction.responseFailed", errText(error));
		} finally {
			setBusyById((current) => {
				if (current[item.id] !== action.id) return current;
				const next = { ...current };
				delete next[item.id];
				return next;
			});
		}
	};

	return (
		<section
			ref={containerRef}
			aria-label={t("pendingActions.ariaLabel")}
			onFocusCapture={(event) => {
				const card = (event.target as Element | null)?.closest?.<HTMLElement>("[data-pending-item]");
				lastFocusedIdRef.current = card?.dataset.pendingItem ?? null;
			}}
			onBlurCapture={(event) => {
				const next = event.relatedTarget;
				if (next instanceof Node && !event.currentTarget.contains(next)) lastFocusedIdRef.current = null;
			}}
			className={`pointer-events-none absolute left-4 z-30 flex w-[372px] max-w-[calc(100%-2rem)] flex-col ${
				offsetBelowBackButton ? "top-12 max-h-[calc(100%-4rem)]" : "top-4 max-h-[calc(100%-2rem)]"
			}`}
		>
			<span className="sr-only" role="status" aria-live="polite">
				{t("pendingActions.status", { count: items.length })}
			</span>
			{showExpanded ? (
				<div className="flex min-h-0 w-full flex-col items-start gap-2">
					<ExpandedPendingList
						listId={listId}
						items={items}
						now={now}
						language={language}
						busyById={busyById}
						onOpen={onOpen}
						onAction={(target, action) => void runAction(target, action)}
					/>
					<button
						ref={collapseButtonRef}
						type="button"
						aria-expanded={true}
						aria-controls={listId}
						onClick={() => {
							toggleFocusRef.current = "expand";
							setExpanded(false);
						}}
						className="pointer-events-auto inline-flex shrink-0 items-center gap-1 rounded-full bg-surface/80 px-2.5 py-1 text-ui-11 text-ink-dim shadow-soft backdrop-blur-xl transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-ink-faint focus-visible:outline-none"
					>
						<span>{t("pendingActions.collapse")}</span>
						<span className="rotate-180 transition-transform duration-200 motion-reduce:transition-none">
							<ChevronDownIcon size={10} />
						</span>
					</button>
				</div>
			) : (
				<div className="flex w-full flex-col items-start">
					<ul id={listId} className="relative m-0 w-full list-none p-0" style={{ paddingBottom: behind * 9 }}>
						{Array.from({ length: behind }, (_, index) => {
							const layer = index + 1;
							return (
								<li
									key={layer}
									aria-hidden="true"
									className="pointer-events-none absolute top-0 left-1/2 h-[120px] list-none rounded-[18px] bg-surface/70 shadow-pop backdrop-blur-xl transition-transform duration-200 ease-out motion-reduce:transition-none"
									style={{
										width: `calc(100% - ${layer * 12}px)`,
										transform: `translate(-50%, ${layer * 9}px)`,
										zIndex: 30 - layer * 10,
									}}
								/>
							);
						})}
						<PendingCard
							key={topItem.id}
							item={topItem}
							now={now}
							language={language}
							busyActionId={busyById[topItem.id]}
							onOpen={onOpen}
							onAction={(target, action) => void runAction(target, action)}
						/>
					</ul>
					{items.length > 1 && (
						<button
							ref={expandButtonRef}
							type="button"
							aria-expanded={false}
							aria-controls={listId}
							onClick={() => {
								toggleFocusRef.current = "collapse";
								setExpanded(true);
							}}
							className="pointer-events-auto mt-1 inline-flex items-center gap-1 rounded-full bg-surface/80 px-2.5 py-1 text-ui-11 text-ink-dim shadow-soft backdrop-blur-xl transition-colors hover:text-ink focus-visible:ring-2 focus-visible:ring-ink-faint focus-visible:outline-none"
						>
							<span>{t("pendingActions.more", { count: items.length - 1 })}</span>
							<span className="transition-transform duration-200 motion-reduce:transition-none">
								<ChevronDownIcon size={10} />
							</span>
						</button>
					)}
				</div>
			)}
		</section>
	);
}
