export type Point = { x: number; y: number };
export type Size = { width: number; height: number };
type Bounds = Point & Size;
export type Area = { id: number; workArea: Bounds; bounds?: Bounds };

type EdgeOffset<Edge> = { edge: Edge; distance: number };
export type Placement = {
	version: 1;
	displayId: number;
	horizontal: EdgeOffset<"left" | "right">;
	vertical: EdgeOffset<"top" | "bottom">;
};

const endX = (bounds: Bounds) => bounds.x + bounds.width;
const endY = (bounds: Bounds) => bounds.y + bounds.height;

function overlap(a: Bounds, b: Bounds): number {
	return (
		Math.max(0, Math.min(endX(a), endX(b)) - Math.max(a.x, b.x)) *
		Math.max(0, Math.min(endY(a), endY(b)) - Math.max(a.y, b.y))
	);
}

function contains(bounds: Bounds, point: Point): boolean {
	return point.x >= bounds.x && point.x < endX(bounds) && point.y >= bounds.y && point.y < endY(bounds);
}

function gap(a: Bounds, b: Bounds): number {
	return Math.hypot(Math.max(0, a.x - endX(b), b.x - endX(a)), Math.max(0, a.y - endY(b), b.y - endY(a)));
}

// Compare the unmodified body, not the fitted result. In a gap between screens with
// no pointer match, use the nearest work area rather than jumping to a distant screen.
function selectArea(bounds: Bounds, areas: Area[], cursor?: Point): Area {
	let best: Area | undefined;
	let bestOverlap = -1;
	let bestHasCursor = false;
	let bestGap = Infinity;
	for (const area of areas) {
		const intersection = overlap(bounds, area.workArea);
		const hasCursor = cursor !== undefined && contains(area.bounds ?? area.workArea, cursor);
		const distance = intersection === 0 && !hasCursor ? gap(bounds, area.workArea) : Infinity;
		if (
			intersection > bestOverlap ||
			(intersection === bestOverlap && (hasCursor !== bestHasCursor ? hasCursor : distance < bestGap))
		) {
			best = area;
			bestOverlap = intersection;
			bestHasCursor = hasCursor;
			bestGap = distance;
		}
	}
	if (!best) throw new Error("Pet positioning requires at least one work area");
	return best;
}

function fitSize(size: Size, workArea: Bounds): Size {
	const scale = Math.min(1, workArea.width / size.width, workArea.height / size.height);
	return {
		width: Math.min(workArea.width, size.width * scale),
		height: Math.min(workArea.height, size.height * scale),
	};
}

function fitPoint(point: Point, size: Size, workArea: Bounds): Bounds {
	return {
		x: Math.max(workArea.x, Math.min(point.x, workArea.x + (workArea.width - size.width))),
		y: Math.max(workArea.y, Math.min(point.y, workArea.y + (workArea.height - size.height))),
		...size,
	};
}

/** Coordinates are body bounds in DIP, without animation padding. Pass at least one work area. */
export function placePet(
	point: Point,
	size: Size,
	areas: Area[],
	cursor?: Point,
): { bounds: Bounds; placement: Placement } {
	const { id, workArea } = selectArea({ ...point, ...size }, areas, cursor);
	const bounds = fitPoint(point, fitSize(size, workArea), workArea);
	const left = bounds.x - workArea.x;
	const right = Math.max(0, workArea.width - bounds.width - left);
	const top = bounds.y - workArea.y;
	const bottom = Math.max(0, workArea.height - bounds.height - top);
	return {
		bounds,
		placement: {
			version: 1,
			displayId: id,
			horizontal: left <= right ? { edge: "left", distance: left } : { edge: "right", distance: right },
			vertical: top <= bottom ? { edge: "top", distance: top } : { edge: "bottom", distance: bottom },
		},
	};
}

/** A fallback display or a smaller body is temporary; retain the placement and preferred size. */
export function restorePet(placement: Placement, size: Size, areas: Area[], fallback: Area): Bounds {
	const { workArea } = areas.find(({ id }) => id === placement.displayId) ?? fallback;
	const fitted = fitSize(size, workArea);
	const { horizontal, vertical } = placement;
	const fromLeft =
		horizontal.edge === "left" ? horizontal.distance : workArea.width - fitted.width - horizontal.distance;
	const fromTop =
		vertical.edge === "top" ? vertical.distance : workArea.height - fitted.height - vertical.distance;
	return fitPoint({ x: workArea.x + fromLeft, y: workArea.y + fromTop }, fitted, workArea);
}

/** Resize on the current display, anchoring the fitted body's bottom center before clamping. */
export function resizePet(bounds: Bounds, size: Size, areas: Area[]): Bounds {
	const { workArea } = selectArea(bounds, areas);
	const fitted = fitSize(size, workArea);
	return fitPoint(
		{ x: bounds.x + (bounds.width - fitted.width) / 2, y: endY(bounds) - fitted.height },
		fitted,
		workArea,
	);
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseOffset<Edge extends string>(
	value: unknown,
	start: Edge,
	end: Edge,
): EdgeOffset<Edge> | undefined {
	if (!isRecord(value)) return undefined;
	const { distance } = value;
	if (typeof distance !== "number" || !Number.isFinite(distance) || distance < 0) return undefined;
	if (value.edge === start) return { edge: start, distance };
	if (value.edge === end) return { edge: end, distance };
	return undefined;
}

export function parsePlacement(value: unknown): Placement | undefined {
	if (!isRecord(value)) return undefined;
	const { version, displayId } = value;
	if (version !== 1 || typeof displayId !== "number" || !Number.isSafeInteger(displayId)) return undefined;
	const horizontal = parseOffset(value.horizontal, "left", "right");
	const vertical = parseOffset(value.vertical, "top", "bottom");
	if (!horizontal || !vertical) return undefined;
	return { version, displayId, horizontal, vertical };
}
