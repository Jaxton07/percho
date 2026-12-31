import { type ComponentPropsWithoutRef, useCallback, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";

// Keep short speech hints out of the scrolling transcript and clear of the last line of text.
function VoiceHint({
	anchor,
	label,
	dismiss,
}: {
	anchor: HTMLButtonElement;
	label: string;
	dismiss: () => void;
}) {
	const ref = useRef<HTMLSpanElement>(null);
	useLayoutEffect(() => {
		const tip = ref.current;
		if (!tip) return;
		const timer = window.setTimeout(() => {
			if (!anchor.isConnected || anchor.disabled || document.querySelector('[aria-modal="true"]')) return;
			const box = anchor.getBoundingClientRect();
			const { offsetHeight: height, offsetWidth: width } = tip;
			const left = Math.max(6, Math.min(window.innerWidth - width - 6, box.left + (box.width - width) / 2));
			const above = box.top - height - 4;
			const below = box.bottom + 4;
			const body = anchor.parentElement?.previousElementSibling?.querySelector(".markdown-body");
			let covered = false;
			if (body) {
				const range = document.createRange();
				range.selectNodeContents(body);
				covered = Array.from(range.getClientRects()).some(
					(r) => r.bottom > above && r.right > left && r.left < left + width,
				);
			}
			tip.style.left = `${left}px`;
			const top = above < 3 || (covered && below + height < window.innerHeight) ? below : above;
			tip.style.top = `${top}px`;
			tip.style.visibility = "visible";
		}, 310);
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key === "Escape") dismiss();
		};
		window.addEventListener("keydown", onKeyDown);
		window.addEventListener("scroll", dismiss, true);
		window.addEventListener("resize", dismiss);
		return () => {
			window.clearTimeout(timer);
			window.removeEventListener("keydown", onKeyDown);
			window.removeEventListener("scroll", dismiss, true);
			window.removeEventListener("resize", dismiss);
		};
	}, [anchor, dismiss]);
	return createPortal(
		<span
			ref={ref}
			role="tooltip"
			style={{ visibility: "hidden" }}
			className="pointer-events-none fixed z-50 whitespace-nowrap rounded-full bg-ink px-3 py-1.5 text-ui-12 font-medium leading-[1.45] text-on-ink shadow-pop"
		>
			{label}
		</span>,
		document.body,
	);
}

export function VoiceAction({
	"aria-label": label,
	onClick,
	...props
}: ComponentPropsWithoutRef<"button"> & { "aria-label": string }) {
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	const dismiss = useCallback(() => setAnchor(null), []);
	return (
		<>
			<button
				{...props}
				type="button"
				aria-label={label}
				onPointerEnter={(e) => setAnchor(e.currentTarget)}
				onPointerLeave={dismiss}
				onFocus={(e) => {
					if (e.currentTarget.matches(":focus-visible")) setAnchor(e.currentTarget);
				}}
				onBlur={dismiss}
				onClick={(e) => {
					dismiss();
					onClick?.(e);
				}}
			/>
			{anchor && !props.disabled && <VoiceHint key={label} anchor={anchor} label={label} dismiss={dismiss} />}
		</>
	);
}
