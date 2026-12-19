import { describe, expect, it } from "vitest";
import { type Area, parsePlacement, placePet, resizePet, restorePet } from "./pet-placement";

const primary: Area = { id: 1, workArea: { x: 0, y: 24, width: 1000, height: 740 } };
const upperLeft: Area = { id: 2, workArea: { x: -800, y: -600, width: 800, height: 1200 } };
const size = { width: 120, height: 80 };

function rightTopPlacement() {
	return placePet({ x: -137.5, y: -589 }, size, [primary, upperLeft]).placement;
}

describe("placePet", () => {
	it("keeps fractional DIP coordinates on a negative-origin display and records the nearer edges without snapping", () => {
		const point = { x: -137.5, y: -589 };
		expect(placePet(point, size, [primary, upperLeft])).toEqual({
			bounds: { ...point, ...size },
			placement: {
				version: 1,
				displayId: 2,
				horizontal: { edge: "right", distance: 17.5 },
				vertical: { edge: "top", distance: 11 },
			},
		});
	});

	it("prefers the largest body overlap even when the pointer is on the other screen", () => {
		const drop = placePet({ x: -80, y: 100 }, size, [primary, upperLeft], { x: 10, y: 110 });
		expect(drop.placement.displayId).toBe(2);
		expect(drop.bounds).toEqual({ x: -120, y: 100, ...size });
	});

	it("breaks a tie using the pointer's work area and clamps only the overflowing axis", () => {
		const point = { x: -60, y: 100 };
		const areas = [upperLeft, { ...primary, bounds: { x: 0, y: 0, width: 1000, height: 800 } }];
		expect(placePet(point, size, areas, { x: 5, y: 12 }).placement.displayId).toBe(1);
		const left = placePet(point, size, areas, { x: -1, y: 110 });
		const right = placePet(point, size, areas, { x: 0, y: 110 });
		expect(left.bounds).toEqual({ x: -120, y: 100, ...size });
		expect(left.placement.displayId).toBe(2);
		expect(right.bounds).toEqual({ x: 0, y: 100, ...size });
		expect(right.placement.displayId).toBe(1);
	});

	it("prefers the pointer's display when all work areas have zero overlap", () => {
		const drop = placePet({ x: 1020, y: 100 }, size, [upperLeft, primary], { x: -1, y: 110 });
		expect(drop.placement.displayId).toBe(2);
	});

	it("when entirely outside and with no pointer match, uses the nearest work area", () => {
		const drop = placePet({ x: -240, y: -750 }, size, [primary, upperLeft]);
		expect(drop.placement.displayId).toBe(2);
		expect(drop.bounds).toEqual({ x: -240, y: -600, ...size });
	});
});

describe("restorePet", () => {
	it("restores edge distances using the current work area and preferred size", () => {
		const changed = { id: 2, workArea: { x: -900, y: -570, width: 820, height: 1100 } };
		const larger = { width: 180, height: 120 };
		expect(restorePet(rightTopPlacement(), larger, [primary, changed], primary)).toEqual({
			x: -277.5,
			y: -559,
			...larger,
		});
	});

	it("falls back temporarily and only changes the preferred display after an explicit new drop", () => {
		const saved = rightTopPlacement();
		const temporary = restorePet(saved, size, [primary], primary);
		expect(temporary).toEqual({ x: 862.5, y: 35, ...size });
		expect(restorePet(saved, size, [primary, upperLeft], primary)).toEqual({
			x: -137.5,
			y: -589,
			...size,
		});
		const newDrop = placePet({ x: 700, y: 640 }, size, [primary]).placement;
		expect(restorePet(newDrop, size, [primary, upperLeft], primary)).toEqual({ x: 700, y: 640, ...size });
	});

	it("shrinks proportionally when space runs out, clamps the saved offsets and restores the requested size when space returns", () => {
		const saved = rightTopPlacement();
		const tiny = { id: 2, workArea: { x: -800, y: -600, width: 60, height: 48 } };
		expect(restorePet(saved, size, [tiny], primary)).toEqual({
			x: -800,
			y: -592,
			width: 60,
			height: 40,
		});
		expect(placePet({ x: -780, y: -550 }, size, [tiny]).bounds).toEqual({
			x: -800,
			y: -592,
			width: 60,
			height: 40,
		});
		expect(restorePet(saved, size, [upperLeft], primary)).toEqual({ x: -137.5, y: -589, ...size });
	});
});

describe("resizePet", () => {
	it("keeps the bottom center fixed through 50%, 150% and back to 100%", () => {
		const initial = { x: -501, y: -490, ...size };
		const small = resizePet(initial, { width: 60, height: 40 }, [primary, upperLeft]);
		expect(small).toEqual({ x: -471, y: -450, width: 60, height: 40 });
		const big = resizePet(small, { width: 180, height: 120 }, [primary, upperLeft]);
		expect(big).toEqual({ x: -531, y: -530, width: 180, height: 120 });
		expect(resizePet(big, size, [primary, upperLeft])).toEqual(initial);
	});

	it("keeps the current display and moves the least required to fit", () => {
		const initial = { x: -122, y: 150, ...size };
		expect(resizePet(initial, { width: 180, height: 120 }, [primary, upperLeft])).toEqual({
			x: -180,
			y: 110,
			width: 180,
			height: 120,
		});
	});

	it("anchors the actual fitted size and does not change the caller's size preference", () => {
		const tiny = { id: 2, workArea: { x: 10, y: 40, width: 100, height: 40 } };
		const preferred = { width: 180, height: 120 };
		expect(resizePet({ x: 45, y: 60, width: 30, height: 20 }, preferred, [tiny])).toEqual({
			x: 30,
			y: 40,
			width: 60,
			height: 40,
		});
		expect(preferred).toEqual({ width: 180, height: 120 });
	});
});

describe("parsePlacement", () => {
	it("round-trips separate saved locations without needing the selected size", () => {
		const first = rightTopPlacement();
		const second = placePet({ x: 35, y: 550 }, { width: 150, height: 100 }, [primary]).placement;
		const records: unknown[] = JSON.parse(JSON.stringify([first, second]));
		expect(records.map(parsePlacement)).toEqual([first, second]);
	});

	it("rejects unsupported versions, invalid display ids and corrupt edge distances", () => {
		const valid = rightTopPlacement();
		for (const bad of [
			undefined,
			null,
			[],
			"position",
			{},
			{ ...valid, version: 2 },
			{ ...valid, displayId: "2" },
			{ ...valid, displayId: 1.5 },
			{ ...valid, displayId: Number.NaN },
			{ ...valid, horizontal: { edge: "top", distance: 0 } },
			{ ...valid, horizontal: { edge: "left", distance: -1 } },
			{ ...valid, vertical: { edge: "bottom", distance: Number.POSITIVE_INFINITY } },
			{ ...valid, vertical: { edge: "bottom", distance: "10" } },
			{ ...valid, vertical: { edge: "bottom" } },
		]) {
			expect(parsePlacement(bad)).toBeUndefined();
		}
	});
});
