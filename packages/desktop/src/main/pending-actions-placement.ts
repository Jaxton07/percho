import { join } from "node:path";
import { createLogger, JsonStore } from "@percho/backend";
import { app } from "electron";

export const PENDING_ACTIONS_CANVAS = { width: 440, height: 480 };
const MAX_EDGE = 1024;
const INSET = 16;

type Size = Pick<Electron.Rectangle, "width" | "height">;
export type PendingActionsPlacement = { displayId: number; right: number; top: number };

const log = createLogger("pending-actions-placement");
const store = () =>
	new JsonStore<unknown>({
		path: join(app.getPath("userData"), "pending-actions-placement.json"),
		defaultValue: () => null,
	});

export function loadPendingActionsPlacement(): PendingActionsPlacement | undefined {
	const raw = store().readSync();
	if (!raw || typeof raw !== "object") return;
	const { displayId, right, top } = raw as Partial<PendingActionsPlacement>;
	if (
		typeof displayId !== "number" ||
		!Number.isSafeInteger(displayId) ||
		typeof right !== "number" ||
		!Number.isSafeInteger(right) ||
		right < 0 ||
		typeof top !== "number" ||
		!Number.isSafeInteger(top) ||
		top < 0
	)
		return;
	return { displayId, right, top };
}

export function savePendingActionsPlacement(placement: PendingActionsPlacement): void {
	try {
		// A drop is the only write. Commit before the popup can disappear or the app can exit.
		store().writeSync(placement);
	} catch (error) {
		log.error("Pending actions position could not be saved", error);
	}
}

function insetArea(workArea: Electron.Rectangle): Electron.Rectangle {
	const insetX = Math.min(INSET, Math.floor((workArea.width - 1) / 2));
	const insetY = Math.min(INSET, Math.floor((workArea.height - 1) / 2));
	return {
		x: workArea.x + insetX,
		y: workArea.y + insetY,
		width: workArea.width - 2 * insetX,
		height: workArea.height - 2 * insetY,
	};
}

function fitSize(size: Size, area: Size): Size {
	return {
		width: Math.min(size.width, MAX_EDGE, area.width),
		height: Math.min(size.height, MAX_EDGE, area.height),
	};
}

function anchorIn(area: Electron.Rectangle, reservation: Size, anchor: Electron.Point): Electron.Point {
	const fitted = fitSize(reservation, area);
	// The capsule and the list share a top-right anchor. Reserve space for the
	// full list even when collapsed, so expanding never has to reposition it.
	return {
		x: Math.round(Math.min(area.x + area.width, Math.max(area.x + fitted.width, anchor.x))),
		y: Math.round(Math.min(area.y + area.height - fitted.height, Math.max(area.y, anchor.y))),
	};
}

export function pendingActionsPlacementAt(
	display: Pick<Electron.Display, "id" | "workArea">,
	anchor: Electron.Point,
	reservation: Size,
): PendingActionsPlacement {
	const area = insetArea(display.workArea);
	const fitted = anchorIn(area, reservation, anchor);
	return { displayId: display.id, right: area.x + area.width - fitted.x, top: fitted.y - area.y };
}

export function pendingActionsFrame(
	workArea: Electron.Rectangle,
	size: Size,
	reservation: Size,
	placement?: PendingActionsPlacement,
): Electron.Rectangle {
	const area = insetArea(workArea);
	const anchor = anchorIn(area, reservation, {
		x: area.x + area.width - (placement?.right ?? 0),
		y: area.y + (placement?.top ?? 0),
	});
	const fitted = fitSize(size, area);
	return { x: anchor.x - fitted.width, y: anchor.y, ...fitted };
}
