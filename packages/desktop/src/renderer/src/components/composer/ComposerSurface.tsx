import { type MouseEventHandler, type ReactNode, useState } from "react";
import { ArrowUpIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";

export function ComposerSurface({
	children,
	onMouseDown,
	className = "",
}: {
	children: ReactNode;
	onMouseDown?: MouseEventHandler<HTMLDivElement>;
	className?: string;
}) {
	return (
		// biome-ignore lint/a11y/noStaticElementInteractions: Clicking empty space focuses the editor without adding an extra focusable element.
		<div
			data-composer-surface=""
			onMouseDown={onMouseDown}
			className={`rounded-composer border-[0.5px] border-border bg-surface shadow-soft ${className}`}
		>
			{children}
		</div>
	);
}

export function ComposerSendButton({
	label,
	disabled,
	onClick,
}: {
	label: string;
	disabled: boolean;
	onClick: () => void;
}) {
	const [hint, setHint] = useState(false);
	return (
		<Tooltip label={label} open={hint && !disabled} align="end" multiline>
			<button
				type="button"
				className="flex h-8 w-8 items-center justify-center rounded-full bg-ink text-on-ink transition-colors hover:bg-ink-2 disabled:opacity-30"
				disabled={disabled}
				onClick={onClick}
				onMouseEnter={() => setHint(true)}
				onMouseLeave={() => setHint(false)}
				onFocus={() => setHint(true)}
				onBlur={() => setHint(false)}
				aria-label={label}
			>
				<ArrowUpIcon size={20} />
			</button>
		</Tooltip>
	);
}
