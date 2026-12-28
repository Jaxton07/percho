import { useState } from "react";
import { Tooltip } from "../../ui/Tooltip";

export function AudioLabel({
	label,
	children,
	truncate = false,
}: {
	label: string;
	children: string;
	truncate?: boolean;
}) {
	const [open, setOpen] = useState(false);
	return (
		<Tooltip label={label} open={open} className="min-w-0">
			<span
				className={truncate ? "truncate" : "shrink-0"}
				onPointerEnter={() => setOpen(true)}
				onPointerLeave={() => setOpen(false)}
			>
				{children}
			</span>
		</Tooltip>
	);
}
