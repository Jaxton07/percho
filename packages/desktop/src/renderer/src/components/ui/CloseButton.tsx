import { CloseIcon } from "@icons";
import type { Ref } from "react";
import { useT } from "../../i18n";

export function CloseButton({
	ref,
	onClick,
	label,
	className,
	disabled,
}: {
	ref?: Ref<HTMLButtonElement>;
	onClick: () => void;
	label?: string;
	className?: string;
	disabled?: boolean;
}) {
	const t = useT();
	return (
		<button
			ref={ref}
			type="button"
			aria-label={label ?? t("common.close")}
			onClick={onClick}
			disabled={disabled}
			className={`flex size-8 shrink-0 items-center justify-center rounded-lg text-ink-faint transition-colors hover:bg-hover hover:text-ink-2 focus-visible:outline-2 focus-visible:outline-ink-faint ${className ?? ""}`}
		>
			<CloseIcon size={12} />
		</button>
	);
}
