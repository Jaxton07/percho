import { useEffect, useState } from "react";

/** Same inter-tool grace period as the desktop, bypassed on body/terminal boundaries. */
export function useShownWorking(working: boolean, endImmediately: boolean): boolean {
	const [held, setHeld] = useState(working);
	useEffect(() => {
		if (working || endImmediately) {
			setHeld(working);
			return;
		}
		if (!held) return;
		const timer = setTimeout(() => setHeld(false), 1500);
		return () => clearTimeout(timer);
	}, [working, endImmediately, held]);
	return working || (!endImmediately && held);
}
