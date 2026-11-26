import { type ReactNode, useLayoutEffect, useRef } from "react";

type Mode = "sessions" | "channels";

/** Both panels stay mounted so their scroll and local state survive navigation. */
export function SidebarPanels({
	mode,
	collapsed,
	sessions,
	channels,
}: {
	mode: Mode;
	collapsed: boolean;
	sessions: ReactNode;
	channels: ReactNode;
}) {
	const sessionsRef = useRef<HTMLDivElement>(null);
	const channelsRef = useRef<HTMLDivElement>(null);
	const previousMode = useRef(mode);
	useLayoutEffect(() => {
		const previous = previousMode.current;
		previousMode.current = mode;
		if (previous === mode || collapsed) return;
		const oldPanel = previous === "sessions" ? sessionsRef.current : channelsRef.current;
		const newPanel = mode === "sessions" ? sessionsRef.current : channelsRef.current;
		if (oldPanel?.contains(document.activeElement)) {
			newPanel?.querySelector<HTMLButtonElement>("button:not(:disabled)")?.focus();
		}
	}, [mode, collapsed]);

	const panelClass =
		"absolute inset-0 flex min-h-0 flex-col transition-[transform,opacity] duration-[240ms] ease-[cubic-bezier(0.16,1,0.3,1)] motion-reduce:transition-none";
	return (
		<div className="relative min-h-0 flex-1 overflow-hidden">
			<div
				ref={sessionsRef}
				data-sidebar-panel="sessions"
				inert={mode !== "sessions"}
				aria-hidden={mode !== "sessions"}
				className={`${panelClass} ${mode === "sessions" ? "[transform:translateX(0)] opacity-100" : "pointer-events-none [transform:translateX(-100%)] opacity-0"}`}
			>
				{sessions}
			</div>
			<div
				ref={channelsRef}
				data-sidebar-panel="channels"
				inert={mode !== "channels"}
				aria-hidden={mode !== "channels"}
				className={`${panelClass} ${mode === "channels" ? "[transform:translateX(0)] opacity-100" : "pointer-events-none [transform:translateX(100%)] opacity-0"}`}
			>
				{channels}
			</div>
		</div>
	);
}
