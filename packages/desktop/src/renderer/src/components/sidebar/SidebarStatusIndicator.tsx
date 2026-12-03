import { type ReactNode, useCallback, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../i18n";
import { ChevronRightIcon } from "../icons";
import { CloseButton } from "../ui/CloseButton";
import { anchorOfElement, placeMenu } from "../ui/place-menu";
import { Tooltip } from "../ui/Tooltip";

export function SidebarStatusIndicator({
	icon,
	label,
	title,
	context,
	description,
	details,
	action,
	active = true,
	className,
}: {
	icon: ReactNode;
	label: string;
	title: string;
	context?: string;
	description?: string;
	details?: string;
	action?: { label: string; onClick: () => void; disabled?: boolean };
	active?: boolean;
	className?: string;
}) {
	const t = useT();
	const trigger = useRef<HTMLButtonElement>(null);
	const panel = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const [hint, setHint] = useState(false);
	const [diagnosticsExpanded, setDiagnosticsExpanded] = useState(false);
	const diagnosticsId = useId();
	const [position, setPosition] = useState<{ x: number; y: number } | null>(null);
	const visible = active && open;

	const updatePosition = useCallback(() => {
		if (!trigger.current || !panel.current) return;
		setPosition(
			placeMenu(anchorOfElement(trigger.current), panel.current.getBoundingClientRect(), {
				width: window.innerWidth,
				height: window.innerHeight,
			}),
		);
	}, []);

	useLayoutEffect(() => {
		if (!visible) return;
		updatePosition();
		const observer = new ResizeObserver(updatePosition);
		if (panel.current) observer.observe(panel.current);
		return () => observer.disconnect();
	}, [visible, updatePosition]);

	const positioned = position !== null;
	useLayoutEffect(() => {
		if (visible && positioned) panel.current?.focus({ preventScroll: true });
	}, [visible, positioned]);

	useEffect(() => {
		if (!active) {
			setOpen(false);
			setHint(false);
		}
	}, [active]);

	useEffect(() => {
		if (!visible) return;
		const close = () => {
			setOpen(false);
			setPosition(null);
			setHint(false);
		};
		const onPointer = (event: PointerEvent) => {
			if (!panel.current?.contains(event.target as Node) && !trigger.current?.contains(event.target as Node))
				close();
		};
		const onScroll = (event: Event) => {
			if (!panel.current?.contains(event.target as Node)) close();
		};
		const onKey = (event: KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			close();
			trigger.current?.focus({ preventScroll: true });
			setHint(false);
		};
		const onVisibility = () => {
			if (document.hidden) close();
		};
		document.addEventListener("pointerdown", onPointer);
		document.addEventListener("keydown", onKey);
		document.addEventListener("scroll", onScroll, true);
		window.addEventListener("resize", close);
		document.addEventListener("visibilitychange", onVisibility);
		return () => {
			document.removeEventListener("pointerdown", onPointer);
			document.removeEventListener("keydown", onKey);
			document.removeEventListener("scroll", onScroll, true);
			window.removeEventListener("resize", close);
			document.removeEventListener("visibilitychange", onVisibility);
		};
	}, [visible]);

	return (
		<>
			<Tooltip label={label} open={active && hint && !visible}>
				<button
					ref={trigger}
					type="button"
					data-sidebar-status=""
					aria-label={label}
					aria-haspopup="dialog"
					aria-expanded={visible}
					className={`group/status flex size-6 shrink-0 cursor-pointer items-center justify-center text-ink-faint hover:text-ink focus-visible:outline-2 focus-visible:outline-ink-faint hover:[&_svg]:text-ink hover:[&_svg]:stroke-2 focus-visible:[&_svg]:text-ink focus-visible:[&_svg]:stroke-2 ${className ?? ""}`}
					onMouseEnter={() => setHint(true)}
					onMouseLeave={() => setHint(false)}
					onFocus={() => setHint(true)}
					onBlur={() => setHint(false)}
					onClick={() => {
						setHint(false);
						setDiagnosticsExpanded(false);
						setPosition(null);
						if (active) setOpen(!open);
					}}
				>
					{icon}
				</button>
			</Tooltip>
			{visible &&
				createPortal(
					<div
						ref={panel}
						role="dialog"
						aria-label={title}
						tabIndex={-1}
						className="fixed z-50 w-72 max-w-[calc(100vw-12px)] max-h-[calc(100vh-12px)] overflow-auto rounded-xl bg-surface p-3 shadow-pop outline-none"
						style={{
							left: position?.x ?? 0,
							top: position?.y ?? 0,
							visibility: position ? "visible" : "hidden",
						}}
					>
						<div className="flex items-center justify-between gap-2">
							<p className="text-ui-13 font-medium text-ink-2">{title}</p>
							<Tooltip label={t("sidebarFeedback.close")} align="end">
								<CloseButton
									label={t("sidebarFeedback.close")}
									onClick={() => {
										setOpen(false);
										setPosition(null);
										trigger.current?.focus({ preventScroll: true });
										setHint(false);
									}}
								/>
							</Tooltip>
						</div>
						{context && <p className="mt-1 text-ui-11 text-ink-faint">{context}</p>}
						{description && <p className="mt-1 text-ui-12 text-ink-dim">{description}</p>}
						{(details || action) && (
							<div className="mt-2 flex items-center justify-between gap-2">
								{details && (
									<button
										type="button"
										aria-expanded={diagnosticsExpanded}
										aria-controls={diagnosticsId}
										onClick={() => setDiagnosticsExpanded(!diagnosticsExpanded)}
										className="inline-flex cursor-pointer items-center gap-1 py-1 text-ui-11 text-ink-faint hover:text-ink"
									>
										{t("sidebarFeedback.technicalDetails")}
										<ChevronRightIcon
											size={12}
											className={`shrink-0 transition-transform duration-150 motion-reduce:transition-none ${diagnosticsExpanded ? "rotate-90" : ""}`}
										/>
									</button>
								)}
								{action && (
									<button
										type="button"
										disabled={action.disabled}
										onClick={action.onClick}
										className="ml-auto cursor-pointer rounded-md px-1 py-1 text-ui-12 font-medium text-ink-2 hover:text-ink disabled:opacity-50"
									>
										{action.label}
									</button>
								)}
							</div>
						)}
						{details && diagnosticsExpanded && (
							<pre
								id={diagnosticsId}
								className="mt-1 select-text whitespace-pre-wrap break-words font-mono text-ui-115 text-ink-dim"
							>
								{details}
							</pre>
						)}
					</div>,
					document.body,
				)}
		</>
	);
}
