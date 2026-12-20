import { PendingActionsStack } from "./PendingActionsStack";
import { usePendingActions } from "./usePendingActions";

/** Persistent pending-item stack anchored to the conversation pane's top-left corner. */
export function PendingActionsOverlay({
	offsetBelowBackButton = false,
}: {
	offsetBelowBackButton?: boolean;
}) {
	const { items, open } = usePendingActions();
	return <PendingActionsStack items={items} onOpen={open} offsetBelowBackButton={offsetBelowBackButton} />;
}
