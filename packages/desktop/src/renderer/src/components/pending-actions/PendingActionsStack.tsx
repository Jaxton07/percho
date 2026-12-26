import {
	type MouseEvent,
	type RefObject,
	useCallback,
	useEffect,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { createPortal } from "react-dom";
import perchoIcon from "../../../../../build/icon.svg?url";
import perchoCapsuleIcon from "../../assets/icons/percho-capsule.svg?url";
import { useI18nStore, useT } from "../../i18n";
import { errText } from "../../lib/error-text";
import {
	formatPendingAge,
	type PendingAction,
	type PendingActionsStackProps,
	type PendingItem,
} from "../../lib/pending-actions";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { ChevronRightIcon, ErrorCircleIcon, HelpIcon, InfoIcon, SparklesIcon, WarningIcon } from "../icons";
import type { DesktopPendingActions } from "./useDesktopPendingActions";
import "./pending-actions.css";

function PendingAppIcon({ item }: { item?: PendingItem }) {
	const Glyph = item
		? {
				approval: WarningIcon,
				question: HelpIcon,
				failure: ErrorCircleIcon,
				memory: SparklesIcon,
				generic: InfoIcon,
			}[item.glyph]
		: null;
	return (
		<span
			aria-hidden="true"
			className={`pending-actions-app-icon relative shrink-0 ${item ? "size-9" : "size-5"}`}
		>
			<img src={item ? perchoIcon : perchoCapsuleIcon} alt="" draggable={false} className="size-full" />
			{Glyph && (
				<span
					data-tone={item?.tone}
					className="pending-actions-glyph absolute right-0 bottom-0 grid size-4 place-items-center rounded-full"
				>
					<Glyph size={10} />
				</span>
			)}
		</span>
	);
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
		<li
			data-pending-item={item.id}
			aria-label={t("pendingActions.itemAria", { source: item.source, title: item.title })}
			className="pending-actions-card pending-actions-material relative flex w-full shrink-0 flex-col gap-1.5 px-3 py-1.5"
		>
			<div className="pointer-events-none flex items-start gap-2.5">
				<PendingAppIcon item={item} />
				<div className="min-w-0 flex-1">
					<div className="pending-actions-muted flex items-center gap-2 text-ui-11 leading-4">
						<span className="min-w-0 truncate font-medium">{item.source}</span>
						<span className="ml-auto shrink-0">{formatPendingAge(item.createdAt, now, language, t)}</span>
					</div>
					<h3 className="mt-0.5 truncate text-ui-13 leading-snug font-semibold">{item.title}</h3>
					{item.detail && (
						<p
							className={`pending-actions-muted mt-0.5 truncate text-ui-11 leading-4 ${item.detail.kind === "code" ? "font-mono" : ""}`}
						>
							{item.detail.text}
						</p>
					)}
				</div>
			</div>
			<button
				type="button"
				data-pending-open={item.id}
				aria-label={t("pendingActions.openActionAria", { label: openLabel, title: item.title })}
				onClick={() => onOpen(item)}
				className="pending-actions-card-target absolute inset-0 rounded-[inherit]"
			/>
			{(item.unavailableReason || item.actions.length > 0) && (
				<div className="pointer-events-none relative flex min-h-6 items-center justify-end gap-1.5">
					{item.unavailableReason ? (
						<span className="pending-actions-muted min-w-0 truncate text-right text-ui-11">
							{item.unavailableReason}
						</span>
					) : (
						item.actions.map((action) => (
							<button
								key={action.id}
								type="button"
								disabled={busy}
								onClick={() => onAction(item, action)}
								data-tone={action.tone}
								className="pending-actions-control pending-actions-response pointer-events-auto inline-flex h-6 items-center whitespace-nowrap rounded-full px-2.5 text-ui-11 font-medium"
							>
								{busyActionId === action.id ? (
									<>
										<span className="mr-1.5 inline-block size-3 animate-spin rounded-full border-[1.5px] border-current border-t-transparent align-[-2px] motion-reduce:animate-none" />
										{t("pendingActions.processing")}
									</>
								) : (
									action.label
								)}
							</button>
						))
					)}
				</div>
			)}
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
			data-pending-hit
			className="pending-actions-list edge-fade m-0 flex min-h-0 w-full list-none flex-col gap-2 overflow-y-auto overscroll-contain [scrollbar-width:none] [&::-webkit-scrollbar]:hidden"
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

type SurfaceError = { id: string; kind: "response" | "restore"; detail?: string };

function useWindowLayout({ mount, layout }: DesktopPendingActions, enabled: boolean) {
	const sent = useRef<{ mount: HTMLElement; width: number; height: number }>(undefined);
	const measure = useCallback(() => {
		if (!enabled) return;
		const rect = mount.getBoundingClientRect();
		const width = Math.ceil(rect.width);
		const height = Math.ceil(rect.height);
		const previous = sent.current;
		if (
			!width ||
			!height ||
			(previous?.mount === mount && previous.width === width && previous.height === height)
		)
			return;
		sent.current = { mount, width, height };
		layout(width, height);
	}, [mount, layout, enabled]);
	// The opener may be inactive while React commits a change to the popup. Do not
	// wait for a background ResizeObserver tick to resize the native window.
	useLayoutEffect(measure);
	useLayoutEffect(() => {
		const view = mount.ownerDocument.defaultView as (Window & typeof globalThis) | null;
		if (!enabled || !view?.ResizeObserver) return;
		const observer = new view.ResizeObserver(measure);
		observer.observe(mount, { box: "border-box" });
		return () => observer.disconnect();
	}, [mount, measure, enabled]);
}

function fitsViewport(mount: HTMLElement, view: Window): boolean {
	const { width, height } = mount.getBoundingClientRect();
	// Tiny work areas are clamped by the native host (16px screen inset).
	const clampToWorkArea = (value: number, available: number) =>
		available ? Math.min(Math.ceil(value), Math.max(1, available - 32)) : Math.ceil(value);
	return (
		view.innerWidth >= clampToWorkArea(width, view.screen.availWidth) &&
		view.innerHeight >= clampToWorkArea(height, view.screen.availHeight)
	);
}

function useCapsuleEntrance(mount: HTMLElement, entering: boolean): boolean {
	const [entered, setEntered] = useState(false);
	useLayoutEffect(() => {
		const view = mount.ownerDocument.defaultView;
		if (!entering || entered || !view) return;
		let frame = 0;
		const reveal = () => {
			if (frame || !fitsViewport(mount, view)) return;
			if (view.matchMedia("(prefers-reduced-motion: reduce)").matches) setEntered(true);
			else frame = view.requestAnimationFrame(() => setEntered(true));
		};
		view.addEventListener("resize", reveal);
		reveal();
		return () => {
			view.removeEventListener("resize", reveal);
			if (frame) view.cancelAnimationFrame(frame);
		};
	}, [mount, entering, entered]);
	return entered;
}

function usePanelDisclosure(mount: HTMLDivElement) {
	const [expanded, setExpanded] = useState(false);
	const [present, setPresent] = useState(false);
	const [shown, setShown] = useState(false);
	const panel = useRef<HTMLDivElement>(null);
	const label = useRef<HTMLSpanElement>(null);
	const summaryText = useRef<HTMLSpanElement>(null);
	const collapseText = useRef<HTMLSpanElement>(null);
	const view = mount.ownerDocument.defaultView;

	const collapse = useCallback(() => {
		setExpanded(false);
		setShown(false);
	}, []);
	const toggle = () => {
		if (expanded) collapse();
		else {
			setPresent(true);
			setExpanded(true);
		}
	};

	const measureLabels = useCallback(() => {
		const element = label.current;
		const summarySpan = summaryText.current;
		const collapseSpan = collapseText.current;
		if (!element || !summarySpan || !collapseSpan) return;
		element.style.setProperty("--summary-width", `${summarySpan.getBoundingClientRect().width}px`);
		element.style.setProperty("--collapse-width", `${collapseSpan.getBoundingClientRect().width}px`);
	}, []);
	useLayoutEffect(measureLabels);
	useLayoutEffect(() => {
		const summarySpan = summaryText.current;
		const collapseSpan = collapseText.current;
		const Observer = (view as (Window & typeof globalThis) | null)?.ResizeObserver;
		if (!Observer || !summarySpan || !collapseSpan) return;
		const observer = new Observer(measureLabels);
		observer.observe(summarySpan);
		observer.observe(collapseSpan);
		return () => observer.disconnect();
	}, [view, measureLabels]);

	useLayoutEffect(() => {
		if (!expanded || !view) return;
		const reveal = () => {
			if (fitsViewport(mount, view)) setShown(true);
		};
		// IPC returning does not mean Chromium has painted the new viewport.
		// Reserve the larger rectangle while the capsule and cards still look collapsed.
		view.addEventListener("resize", reveal);
		reveal();
		return () => view.removeEventListener("resize", reveal);
	}, [expanded, mount, view]);

	useLayoutEffect(() => {
		if (expanded || !present || shown) return;
		const moving = [...(label.current?.getAnimations?.() ?? []), ...(panel.current?.getAnimations?.() ?? [])];
		if (!view || moving.length === 0) {
			setPresent(false);
			return;
		}
		let active = true;
		let frame = 0;
		void Promise.allSettled(moving.map((animation) => animation.finished)).then(() => {
			// Leave one paint at the settled capsule size before moving the native frame.
			if (active) frame = view.requestAnimationFrame(() => setPresent(false));
		});
		return () => {
			active = false;
			if (frame) view.cancelAnimationFrame(frame);
		};
	}, [expanded, present, shown, view]);
	return { expanded, present, shown, panel, label, summaryText, collapseText, toggle, collapse };
}

const CAPSULE_DRAG_THRESHOLD = 5;

function useCapsuleDrag(
	desktop: DesktopPendingActions,
	button: RefObject<HTMLButtonElement | null>,
	togglePanel: () => void,
	enabled: boolean,
) {
	const suppressClick = useRef(false);
	useLayoutEffect(() => {
		const capsule = button.current;
		if (!enabled || !capsule) return;
		const doc = capsule.ownerDocument;
		const lifetime = new AbortController();
		const { signal } = lifetime;
		let press: { pointerId: number; x: number; y: number; dragging: boolean } | undefined;

		capsule.addEventListener(
			"pointerdown",
			(event) => {
				if (!event.isPrimary || event.button !== 0 || press) return;
				suppressClick.current = false;
				capsule.setPointerCapture(event.pointerId);
				press = { pointerId: event.pointerId, x: event.screenX, y: event.screenY, dragging: false };
			},
			{ signal },
		);

		// Keep tracking in the popup document even if Chromium retargets a move
		// to its body when the cursor outruns the capsule or the window moves.
		doc.addEventListener(
			"pointermove",
			(event) => {
				if (!press || press.pointerId !== event.pointerId) return;
				const { screenX: x, screenY: y } = event;
				if (!press.dragging) {
					if (Math.hypot(x - press.x, y - press.y) < CAPSULE_DRAG_THRESHOLD) return;
					press.dragging = true;
					suppressClick.current = true;
					desktop.dragStart(Math.round(press.x), Math.round(press.y));
				}
				desktop.dragMove(Math.round(x), Math.round(y));
			},
			{ capture: true, signal },
		);
		doc.addEventListener(
			"pointerup",
			(event) => {
				if (!press || press.pointerId !== event.pointerId) return;
				const { dragging } = press;
				// Pointerup implicitly releases capture; its lostpointercapture is not a cancellation.
				press = undefined;
				if (dragging) desktop.dragEnd(Math.round(event.screenX), Math.round(event.screenY));
			},
			{ capture: true, signal },
		);

		const cancel = (event: PointerEvent) => {
			if (!press || press.pointerId !== event.pointerId) return;
			if (press.dragging) desktop.dragCancel();
			press = undefined;
		};
		doc.addEventListener("pointercancel", cancel, { capture: true, signal });
		doc.addEventListener("lostpointercapture", cancel, { capture: true, signal });
		return () => {
			lifetime.abort();
			if (press?.dragging) desktop.dragCancel();
		};
	}, [desktop, button, enabled]);

	return (event: MouseEvent<HTMLButtonElement>) => {
		if (!enabled) return;
		if (suppressClick.current && event.detail !== 0) {
			suppressClick.current = false;
			event.preventDefault();
			return;
		}
		togglePanel();
	};
}

export function PendingActionsStack({
	items,
	onOpen,
	desktop,
	exiting = false,
	onExited,
}: PendingActionsStackProps & { desktop: DesktopPendingActions; exiting?: boolean; onExited?(): void }) {
	const t = useT();
	const language = useI18nStore((state) => state.language);
	const [now, setNow] = useState(Date.now);
	const busy = useRef(new Set<string>());
	const [busyById, setBusyById] = useState<Record<string, string>>({});
	const [error, setError] = useState<SurfaceError>();
	const restoring = useRef(false);
	const toggle = useRef<HTMLButtonElement>(null);
	const section = useRef<HTMLElement>(null);
	const focusedItem = useRef<string | undefined>(undefined);
	const previousIds = useRef<string[]>([]);
	const panelId = useId();
	const doc = desktop.mount.ownerDocument;
	const summary = t("pendingActions.desktopSummary", { count: items.length });
	const collapseLabel = t("pendingActions.collapse");
	const title = t("pendingActions.ariaLabel");
	const {
		expanded,
		present,
		shown,
		panel,
		label,
		summaryText,
		collapseText,
		toggle: togglePanel,
		collapse,
	} = usePanelDisclosure(desktop.mount);
	const entered = useCapsuleEntrance(desktop.mount, !exiting && items.length > 0);
	const onCapsuleClick = useCapsuleDrag(desktop, toggle, togglePanel, !exiting);
	useWindowLayout(desktop, !exiting);

	useLayoutEffect(() => {
		if (!exiting || !onExited) return;
		const fade = toggle.current
			?.getAnimations?.()
			.find((animation) => "transitionProperty" in animation && animation.transitionProperty === "opacity");
		if (!fade) {
			onExited();
			return;
		}
		let active = true;
		const finish = () => {
			if (active) onExited();
		};
		void fade.finished.then(finish, finish);
		return () => {
			active = false;
		};
	}, [exiting, onExited]);

	useLayoutEffect(() => {
		doc.title = title;
	}, [doc, title]);
	useEffect(() => {
		if (!expanded || exiting) return;
		setNow(Date.now());
		const timer = setInterval(() => setNow(Date.now()), 60_000);
		const keydown = (event: KeyboardEvent) => {
			if (event.defaultPrevented || event.key !== "Escape") return;
			event.preventDefault();
			collapse();
			toggle.current?.focus({ preventScroll: true });
		};
		doc.addEventListener("keydown", keydown);
		return () => {
			clearInterval(timer);
			doc.removeEventListener("keydown", keydown);
		};
	}, [doc, expanded, collapse, exiting]);
	useEffect(() => {
		const ids = items.map((item) => item.id);
		const previous = previousIds.current;
		previousIds.current = ids;
		const id = focusedItem.current;
		if (!expanded || !id || ids.includes(id)) return;
		focusedItem.current = undefined;
		if (!doc.hasFocus()) return;
		const next = ids[Math.min(Math.max(previous.indexOf(id), 0), ids.length - 1)];
		const button = Array.from(
			section.current?.querySelectorAll<HTMLButtonElement>("[data-pending-open]") ?? [],
		).find((candidate) => candidate.dataset.pendingOpen === next);
		(button ?? toggle.current)?.focus({ preventScroll: true });
	}, [doc, expanded, items]);

	if (!items.length) return null;
	const runAction = async (item: PendingItem, action: PendingAction) => {
		if (exiting || busy.current.has(item.id)) return;
		busy.current.add(item.id);
		setBusyById((current) => ({ ...current, [item.id]: action.id }));
		setError((current) => (current?.id === item.id ? undefined : current));
		try {
			await action.run();
		} catch (failure) {
			setError({ id: item.id, kind: "response", detail: errText(failure) });
		} finally {
			busy.current.delete(item.id);
			setBusyById((current) => {
				const next = { ...current };
				delete next[item.id];
				return next;
			});
		}
	};
	const openFromDesktop = async (item: PendingItem) => {
		if (exiting || restoring.current) return;
		restoring.current = true;
		setError((current) => (current?.id === item.id ? undefined : current));
		try {
			if (await desktop.restore()) onOpen(item);
			else setError({ id: item.id, kind: "restore" });
		} catch (failure) {
			setError({ id: item.id, kind: "restore", detail: errText(failure) });
		} finally {
			restoring.current = false;
		}
	};

	return createPortal(
		<section
			ref={section}
			aria-label={title}
			data-pending-disclosure="desktop"
			data-open={shown}
			data-entered={entered}
			data-exiting={exiting}
			inert={exiting}
			className="pending-actions-surface flex flex-col items-end"
			onFocusCapture={(event) => {
				focusedItem.current = (event.target as Element).closest<HTMLElement>(
					"[data-pending-item]",
				)?.dataset.pendingItem;
			}}
		>
			<button
				ref={toggle}
				type="button"
				aria-controls={panelId}
				aria-expanded={expanded}
				aria-label={expanded ? collapseLabel : summary}
				disabled={exiting}
				data-pending-hit
				onClick={onCapsuleClick}
				className="pending-actions-toggle pending-actions-material inline-flex min-h-[34px] items-center gap-1.5 whitespace-nowrap rounded-full py-1 pl-1.5 pr-2.5 text-ui-12 font-medium"
			>
				<PendingAppIcon />
				<span ref={label} className="pending-actions-toggle-label" aria-hidden="true">
					<span ref={summaryText}>{summary}</span>
					<span ref={collapseText}>{collapseLabel}</span>
				</span>
				<ChevronRightIcon size={12} className="pending-actions-chevron" />
			</button>
			<div id={panelId} hidden={!present} inert={!shown} className="pending-actions-panel-envelope">
				{present && (
					<div ref={panel} className="pending-actions-panel flex flex-col">
						{error && items.some((item) => item.id === error.id) && (
							<p
								role="alert"
								data-pending-hit
								className="pending-actions-error pending-actions-material max-h-20 shrink-0 overflow-auto rounded-xl p-2 text-ui-12 wrap-break-word"
							>
								{t(error.kind === "response" ? "interaction.responseFailed" : "toast.sessionOpenFailed")}
								{error.detail ? `: ${error.detail}` : null}
							</p>
						)}
						<ExpandedPendingList
							listId={`${panelId}-items`}
							items={items}
							now={now}
							language={language}
							busyById={busyById}
							onOpen={(item) => void openFromDesktop(item)}
							onAction={(item, action) => void runAction(item, action)}
						/>
					</div>
				)}
			</div>
		</section>,
		desktop.mount,
	);
}
