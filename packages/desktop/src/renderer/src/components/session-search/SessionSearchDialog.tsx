import { type RefObject, useEffect, useId, useRef, useState } from "react";
import { createPortal, flushSync } from "react-dom";
import { useT } from "../../i18n";
import { isDailyCwd, isRetiredRemoteDailyCwd } from "../../lib/daily";
import { pathLastSegment } from "../../lib/path-display";
import { useNavigationPersistenceStatus } from "../../stores/navigation-persistence-status";
import { isProjectHidden } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { ChatBubbleIcon, SearchIcon } from "../icons";
import { NavigationPersistenceNotice } from "../navigation/NavigationPersistenceNotice";
import { sessionTitle } from "../session/session-status";
import { type SessionSearchItem, useSessionSearch } from "./use-session-search";

const itemKey = (item: SessionSearchItem) => item.session.sessionFile ?? item.session.sessionId;

export function SessionSearchDialog({
	onClose,
	returnFocusRef,
}: {
	onClose: () => void;
	returnFocusRef?: RefObject<HTMLElement | null>;
}) {
	const t = useT();
	const [value, setValue] = useState("");
	const [search, setSearch] = useState("");
	const [selected, setSelected] = useState<string | null>(null);
	const navigationReady = useNavigationPersistenceStatus((state) => state.read === "ready");
	const { items: results, loading, partial, hasMore, loadMore, retry } = useSessionSearch(search);
	const items = navigationReady ? results : [];
	const records = useRemoteConnectionStore((state) => state.catalog.records);
	const input = useRef<HTMLInputElement>(null);
	const dialog = useRef<HTMLDivElement>(null);
	const backdrop = useRef<HTMLDivElement>(null);
	const composing = useRef(false);
	const restoreFocus = useRef(true);
	const titleId = useId();
	const listId = useId();
	const available = items.filter((item) => !item.offline);
	const current = available.find((item) => itemKey(item) === selected) ?? available[0];
	const currentIndex = current ? items.indexOf(current) : -1;

	useEffect(() => {
		const previous = returnFocusRef?.current ?? (document.activeElement as HTMLElement | null);
		const siblings = Array.from(document.body.children).filter(
			(element) => element !== backdrop.current,
		) as HTMLElement[];
		const inert = siblings.map((element) => element.inert);
		for (const element of siblings) element.inert = true;
		input.current?.focus({ preventScroll: true });
		const keepFocus = (event: FocusEvent) => {
			if (
				dialog.current &&
				!dialog.current.inert &&
				restoreFocus.current &&
				!dialog.current.contains(event.target as Node)
			)
				input.current?.focus({ preventScroll: true });
		};
		document.addEventListener("focusin", keepFocus);
		return () => {
			document.removeEventListener("focusin", keepFocus);
			for (const [index, element] of siblings.entries()) element.inert = !!inert[index];
			if (restoreFocus.current && previous?.isConnected) previous.focus({ preventScroll: true });
		};
	}, [returnFocusRef]);

	useEffect(() => {
		if (currentIndex >= 0)
			document.getElementById(`${listId}-${currentIndex}`)?.scrollIntoView?.({ block: "nearest" });
	}, [currentIndex, listId]);

	useEffect(() => {
		if (selected && !available.some((item) => itemKey(item) === selected)) setSelected(null);
	}, [selected, available]);

	function open(item: SessionSearchItem) {
		if (
			useNavigationPersistenceStatus.getState().read !== "ready" ||
			item.offline ||
			composing.current ||
			isRetiredRemoteDailyCwd(item.session.cwd) ||
			isProjectHidden(item.session.cwd)
		)
			return;
		restoreFocus.current = false;
		// Finish restoring background interactivity before the existing navigation/trust flow starts.
		flushSync(onClose);
		void useProjectsStore.getState().openSession(item.session);
	}

	useEffect(() => {
		function onKeyDown(event: KeyboardEvent) {
			if (!dialog.current || dialog.current.inert) return;
			event.stopImmediatePropagation();
			if (composing.current || event.isComposing || event.keyCode === 229) return;
			if (event.key === "Escape") {
				event.preventDefault();
				onClose();
			} else if (event.key === "Tab") {
				const controls = Array.from(
					dialog.current?.querySelectorAll<HTMLElement>(
						'input, button:not(:disabled):not([tabindex="-1"])',
					) ?? [],
				);
				if (!controls.length) return;
				const index = controls.indexOf(document.activeElement as HTMLElement);
				if (event.shiftKey && index <= 0) {
					event.preventDefault();
					controls[controls.length - 1]?.focus();
				} else if (!event.shiftKey && (index === -1 || index === controls.length - 1)) {
					event.preventDefault();
					controls[0]?.focus();
				}
			} else if (event.target === input.current && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
				event.preventDefault();
				if (available.length) {
					const index = current ? available.indexOf(current) : 0;
					const next =
						available[(index + (event.key === "ArrowDown" ? 1 : -1) + available.length) % available.length];
					if (next) setSelected(itemKey(next));
				}
			} else if (event.target === input.current && event.key === "Enter" && current) {
				event.preventDefault();
				open(current);
			}
		}
		document.addEventListener("keydown", onKeyDown, true);
		return () => document.removeEventListener("keydown", onKeyDown, true);
	});

	return createPortal(
		// biome-ignore lint/a11y/noStaticElementInteractions: Escape and a labeled close button provide keyboard dismissal.
		<div
			ref={backdrop}
			data-session-search-backdrop=""
			className="fixed inset-0 z-[100] flex items-start justify-center px-4 pt-[min(15vh,120px)]"
			onMouseDown={(event) => {
				if (event.target === event.currentTarget) onClose();
			}}
		>
			{/* 外环只压暗弹窗外侧，避免遮罩透过磨砂底让面板也发灰。 */}
			<div
				ref={dialog}
				role="dialog"
				aria-modal="true"
				aria-labelledby={titleId}
				className="flex max-h-[min(47vh,400px)] w-full max-w-[640px] flex-col overflow-hidden rounded-xl bg-surface/30 shadow-pop ring-[100vmax] ring-overlay/35 backdrop-blur-xl"
			>
				<h2 id={titleId} className="sr-only">
					{t("sessionSearch.title")}
				</h2>
				<div className="flex items-center gap-3 px-4 py-4 text-ink-faint">
					<SearchIcon size={18} />
					<input
						ref={input}
						role="combobox"
						aria-expanded="true"
						aria-autocomplete="list"
						value={value}
						maxLength={4096}
						autoComplete="off"
						spellCheck={false}
						onCompositionStart={() => {
							composing.current = true;
						}}
						onCompositionEnd={(event) => {
							composing.current = false;
							setValue(event.currentTarget.value);
							setSearch(event.currentTarget.value);
							setSelected(null);
						}}
						onChange={(event) => {
							setValue(event.target.value);
							if (!composing.current) {
								setSearch(event.target.value);
								setSelected(null);
							}
						}}
						placeholder={t("sessionSearch.placeholder")}
						aria-label={t("sessionSearch.placeholder")}
						aria-controls={listId}
						aria-activedescendant={currentIndex >= 0 ? `${listId}-${currentIndex}` : undefined}
						className="min-w-0 flex-1 bg-transparent text-ui-14 text-ink outline-none placeholder:text-ink-dim"
					/>
					<button
						type="button"
						aria-label={t("sessionSearch.close")}
						onClick={onClose}
						className="rounded bg-hover px-1.5 py-0.5 text-ui-10 text-ink-faint hover:text-ink"
					>
						Esc
					</button>
				</div>
				{!navigationReady && <NavigationPersistenceNotice />}
				<div hidden={!navigationReady} className="min-h-0 overflow-y-auto px-2 pb-2">
					<div className="px-3 py-2 text-ui-11 font-medium text-ink-faint">
						{t(search.trim() ? "sessionSearch.results" : "sessionSearch.recent")}
					</div>
					<div
						id={listId}
						role="listbox"
						aria-busy={loading}
						aria-label={t(search.trim() ? "sessionSearch.results" : "sessionSearch.recent")}
					>
						{items.map((item, index) => {
							const environment = item.environment;
							const record =
								environment.kind === "ssh"
									? records.find(
											(entry) =>
												entry.connectionId === environment.connectionId &&
												entry.binding?.environmentId === environment.environmentId,
										)
									: undefined;
							const label =
								environment.kind === "local"
									? t("sessionSearch.local")
									: record?.alias || t("sessionSearch.remote");
							return (
								<button
									type="button"
									tabIndex={-1}
									disabled={item.offline}
									key={itemKey(item)}
									id={`${listId}-${index}`}
									role="option"
									aria-selected={currentIndex === index}
									aria-disabled={item.offline}
									onMouseMove={() => {
										if (!item.offline) setSelected(itemKey(item));
									}}
									onClick={() => open(item)}
									className={`flex w-full items-center gap-3 rounded-lg px-3 py-2 text-left ${item.offline ? "opacity-50" : "cursor-pointer hover:bg-hover"} ${currentIndex === index ? "bg-hover" : ""}`}
								>
									<ChatBubbleIcon size={18} className="shrink-0 text-ink-dim" />
									<div className="min-w-0 flex-1">
										<div className="truncate text-ui-13 text-ink">
											{sessionTitle(item.session, t("sessionSearch.untitled"), t("projects.daily"))}
										</div>
										<div className="truncate text-ui-11 text-ink-dim">
											{isDailyCwd(item.session.cwd) ? t("projects.daily") : pathLastSegment(item.session.cwd)}{" "}
											· {label}
											{item.offline ? ` · ${t("sessionSearch.offline")}` : ""}
										</div>
									</div>
								</button>
							);
						})}
					</div>
					{loading && <div className="px-3 py-3 text-ui-12 text-ink-faint">{t("sessionSearch.loading")}</div>}
					{!loading && !items.length && (hasMore || !partial) && (
						<div className="px-3 py-3 text-ui-12 text-ink-faint">
							{t(
								hasMore
									? "sessionSearch.emptyPage"
									: search.trim()
										? "sessionSearch.noResults"
										: "sessionSearch.empty",
							)}
						</div>
					)}
					{partial && (
						<div className="flex items-center gap-2 px-3 py-2 text-ui-12 text-ink-faint">
							{t("sessionSearch.partial")}{" "}
							<button
								type="button"
								disabled={loading}
								onClick={retry}
								className="shrink-0 rounded px-2 py-1 hover:bg-hover disabled:opacity-50"
							>
								{t("sessionSearch.retry")}
							</button>
						</div>
					)}
					{hasMore && (
						<button
							type="button"
							disabled={loading}
							onClick={loadMore}
							className="w-full rounded-lg px-3 py-2 text-left text-ui-12 text-ink-faint hover:bg-hover disabled:opacity-50"
						>
							{t("sessionSearch.loadMore")}
						</button>
					)}
				</div>
			</div>
		</div>,
		document.body,
	);
}
