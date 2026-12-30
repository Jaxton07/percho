import { useCallback, useLayoutEffect, useState } from "react";
import type { PendingActionsStackProps, PendingItem } from "../../lib/pending-actions";
import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { PendingActionsStack } from "./PendingActionsStack";
import { useDesktopPendingActions } from "./useDesktopPendingActions";
import { usePendingActions } from "./usePendingActions";

const EMPTY_ITEMS: PendingItem[] = [];

function PendingActionsPresentation({
	items,
	onOpen,
	enabled,
}: PendingActionsStackProps & { enabled: boolean }) {
	const [snapshot, setSnapshot] = useState(EMPTY_ITEMS);
	const desktop = useDesktopPendingActions(enabled && (items.length > 0 || snapshot.length > 0));
	const exiting = items.length === 0;
	const visibleItems = exiting ? snapshot : items;
	const finish = useCallback(() => setSnapshot(EMPTY_ITEMS), []);

	useLayoutEffect(() => {
		if (!desktop) finish();
		else if (items.length > 0) setSnapshot(items);
	}, [desktop, items, finish]);

	return desktop && visibleItems.length > 0 ? (
		<PendingActionsStack
			items={visibleItems}
			onOpen={onOpen}
			desktop={desktop}
			exiting={exiting}
			onExited={finish}
		/>
	) : null;
}

/** The desktop window is the only global entry, independent of workbench focus or navigation. */
export function PendingActionsOverlay() {
	const { items, open } = usePendingActions();
	const enabled = useUiPreferencesStore((state) => state.desktopPendingActionsEnabled);
	return (
		<PendingActionsPresentation
			items={items}
			enabled={enabled}
			onOpen={(item) => {
				const settings = useLocalSettingsStore.getState();
				if (settings.open) settings.setOpen(false);
				open(item);
			}}
		/>
	);
}
