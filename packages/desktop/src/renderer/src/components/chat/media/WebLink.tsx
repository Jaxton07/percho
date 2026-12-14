import type { WebPreview } from "@percho/shared";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getPi } from "../../../api";
import { useT } from "../../../i18n";
import { CopyIcon } from "../../icons";
import { anchorOfElement, placeMenu } from "../../ui/place-menu";

export function external(href: string) {
	try {
		const url = new URL(href);
		return /^https?:\/\//i.test(href) && !url.username && !url.password ? url.host : null;
	} catch {
		return null;
	}
}
export function WebLink({
	sessionId,
	url,
	label,
	mode,
}: {
	sessionId: string;
	url: string;
	label: string;
	mode: "inline" | "source" | "card";
}) {
	const t = useT();
	const host = external(url);
	const anchor = useRef<HTMLAnchorElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
	const [open, show] = useState(false);
	const [data, set] = useState<WebPreview | null>(null);
	const [state, change] = useState<"idle" | "loading" | "failed">("idle");
	const [copied, copy] = useState(false);
	const card = mode === "card";
	function cancel() {
		clearTimeout(timer.current);
	}
	function enter() {
		cancel();
		show(true);
	}
	function leave() {
		cancel();
		timer.current = setTimeout(() => show(false), 220);
	}
	useEffect(() => () => clearTimeout(timer.current), []);
	useEffect(() => {
		if (!open && !card) return;
		let active = true;
		void getPi()
			.webPreview({ sessionId, url, load: false })
			.then((v) => {
				if (active && v) set(v);
			})
			.catch(() => {});
		return () => {
			active = false;
		};
	}, [open, card, sessionId, url]);
	useLayoutEffect(() => {
		const el = panel.current,
			link = anchor.current;
		if (!open || !el || !link) return;
		const position = () => {
			const bottom = link.closest(".chat-scrollbar, main")?.getBoundingClientRect().bottom || innerHeight;
			const { x, y } = placeMenu(
				anchorOfElement(link),
				el.getBoundingClientRect(),
				{ width: innerWidth, height: bottom },
				{ gap: 8 },
			);
			el.style.left = `${x}px`;
			el.style.top = `${y}px`;
		};
		position();
		const observer = new ResizeObserver(position);
		observer.observe(el);
		const close = (e: Event) => {
			if (!(e.target instanceof Node) || !el.contains(e.target)) show(false);
		};
		const key = (e: KeyboardEvent) => {
			if (e.key === "Escape") {
				e.preventDefault();
				link.focus({ preventScroll: true });
				show(false);
			}
		};
		window.addEventListener("scroll", close, true);
		window.addEventListener("resize", close);
		window.addEventListener("keydown", key, true);
		return () => {
			observer.disconnect();
			window.removeEventListener("scroll", close, true);
			window.removeEventListener("resize", close);
			window.removeEventListener("keydown", key, true);
		};
	}, [open]);
	if (!host) return <span>{label}</span>;
	const load = async () => {
		change("loading");
		try {
			const result = await getPi().webPreview({ sessionId, url, load: true });
			set(result);
			change(result ? "idle" : "failed");
		} catch {
			change("failed");
		}
	};
	const actions = (
		<>
			{!data && (
				<button type="button" disabled={state === "loading"} onClick={load}>
					{t(state === "loading" ? "media.loading" : state === "failed" ? "media.retry" : "media.metadata")}
				</button>
			)}
			<button
				type="button"
				title={t("media.copyLink")}
				className="flex items-center gap-1"
				onClick={async () => {
					try {
						await navigator.clipboard.writeText(url);
						copy(true);
					} catch {
						change("failed");
					}
				}}
			>
				<CopyIcon size={14} />
				{copied ? t("media.copied") : card ? null : t("media.copyLink")}
			</button>
		</>
	);
	const details = (
		<>
			{data?.image && <img className="max-h-32 rounded-lg object-cover" alt="" src={data.image} />}
			<span className="flex flex-col min-w-0 gap-1">
				<strong className="line-clamp-2 break-all text-ui-15">{data?.title || label || host}</strong>
				{data?.description && <span className="line-clamp-3 text-ui-13 text-ink-2">{data.description}</span>}
				<span className="truncate text-ink-dim text-ui-12">{host} ↗</span>
			</span>
		</>
	);
	if (card)
		return (
			<div className="media-card flex items-center flex-wrap gap-3 border border-border rounded-xl my-3 p-3 text-ui-13">
				<a className="flex min-w-0 flex-1 items-center gap-3" href={url}>
					{details}
				</a>
				{actions}
			</div>
		);
	return (
		<>
			<a
				ref={anchor}
				className={`media-${mode}`}
				href={url}
				aria-expanded={open}
				onMouseEnter={() => {
					cancel();
					timer.current = setTimeout(enter, 220);
				}}
				onMouseLeave={leave}
				onFocus={enter}
				onBlur={leave}
				onKeyDown={(e) => {
					if (open && e.key === "Tab" && !e.shiftKey) {
						e.preventDefault();
						panel.current?.querySelector("button")?.focus();
					}
				}}
			>
				{label || host}
				<span aria-hidden="true"> ↗</span>
			</a>
			{open &&
				createPortal(
					<div
						role="dialog"
						aria-label={host}
						ref={panel}
						onMouseEnter={cancel}
						onMouseLeave={leave}
						onFocus={cancel}
						onBlur={leave}
						className="fixed z-50 flex w-[330px] max-w-[94vw] max-h-[55vh] flex-col gap-3 overflow-auto rounded-2xl border border-border bg-surface p-4 text-ink text-ui-13 shadow-pop"
					>
						{details}
						<div className="flex flex-wrap items-center gap-3 justify-between border-t border-border pt-2 text-ui-12">
							{actions}
							<button type="button" onClick={() => void getPi().openExternal({ url })}>
								{t("media.browse")} ↗
							</button>
						</div>
					</div>,
					document.body,
				)}
		</>
	);
}
