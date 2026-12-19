// @vitest-environment node
import { type DesktopPetSpec, UI_REGIONS, type UiPluginContribution } from "@percho/shared";
import { describe, expect, it } from "vitest";
import { filterContributions, validateManifest } from "./manifest";

it("旧工具卡槽位拒绝整个清单，包含混合能力的插件", () => {
	for (const extra of [
		{},
		{ headless: true },
		{ contributions: [{ id: "overlay", region: "app.overlay", export: "Overlay" }] },
	]) {
		const manifest = {
			name: "old-card",
			perchoUi: 1,
			main: "src/index.tsx",
			slots: { "chat.tool-call-card": "OldCard", "chat.todo-panel": "Todo" },
			...extra,
		};
		const before = JSON.stringify(manifest);
		expect(validateManifest("old-card", manifest)).toBe("槽位 chat.tool-call-card 未知");
		expect(JSON.stringify(manifest)).toBe(before);
	}
});

const validPet = {
	width: 32,
	height: 640,
	padding: 96,
	hitArea: "50% 0%, 100% 50%, 50% 100%, 0% 50%",
} satisfies DesktopPetSpec;

function validatePet(pet: unknown, id = "pet") {
	return validateManifest("test-pet", {
		name: "test-pet",
		perchoUi: 1,
		main: "src/index.tsx",
		contributions: [{ id, region: UI_REGIONS.DesktopPet, export: "Pet", pet: pet as DesktopPetSpec }],
	});
}

describe("desktop.pet manifest", () => {
	it("accepts bounded dimensions, padding, id length, and concave percentage contours", () => {
		expect(validatePet(validPet, "p".repeat(48))).toBeNull();
		expect(
			validatePet({ ...validPet, padding: 0, hitArea: "0% 0%, 100% 0%, 50.5% 50%, 100% 100%, 0% 100%" }),
		).toBeNull();
		expect(validatePet({ ...validPet, padding: 0.5 })).toBeNull();
		expect(validatePet(validPet, "p".repeat(49))).toMatchObject({ field: "id" });
	});

	it.each([undefined, null, [], "pet"])("rejects missing or malformed pet metadata: %j", (pet) => {
		expect(validatePet(pet)).toEqual({ id: "pet", field: "pet" });
	});

	it.each([
		["width", 31],
		["width", 32.5],
		["width", "72"],
		["height", 641],
		["height", undefined],
		["padding", -1],
		["padding", 97],
		["padding", Infinity],
		["padding", null],
	])("rejects invalid pet.%s (%j)", (key, value) => {
		expect(validatePet({ ...validPet, [String(key)]: value })).toEqual({ id: "pet", field: key });
	});

	it("accepts 64 points and rejects 65 points", () => {
		const circle = (count: number) =>
			Array.from({ length: count }, (_, i) => {
				const angle = (2 * Math.PI * i) / count;
				return `${(50 + 50 * Math.cos(angle)).toFixed(4)}% ${(50 + 50 * Math.sin(angle)).toFixed(4)}%`;
			}).join(", ");
		expect(validatePet({ ...validPet, hitArea: circle(64) })).toBeNull();
		expect(validatePet({ ...validPet, hitArea: circle(65) })).toEqual({ id: "pet", field: "hitArea" });
	});

	it.each([
		undefined,
		"0% 0%, 100% 100%", // too few points
		"0% 0%, 100% 0%, 0% 100%, 0.0% 0%", // duplicate vertex
		"0% 0%, 50% 50%, 100% 100%", // collinear
		"0% 0%, 100% 0%, 50% 0%, 100% 100%, 0% 100%", // overlapping adjacent edges
		"0% 0%, 100% 100%, 0% 100%, 90% 0%", // self-intersection, with nonzero signed area
		"0% 0%, 100% 0%, 100% 100%, 50% 0%, 0% 100%", // vertex touching a non-adjacent edge
		"0% 0%, 101% 0%, 0% 100%",
		"0% 0%, 100% 0%, -1% 100%",
		"0 0, 100px 0px, 0px 100px",
		`polygon(${validPet.hitArea})`,
		`${validPet.hitArea},`,
	])("rejects malformed or degenerate hit contour: %s", (hitArea) => {
		expect(validatePet({ ...validPet, hitArea })).toEqual({ id: "pet", field: "hitArea" });
	});
});

/** filterContributions 纯函数测试：坏 manifest 的 contributions 防御（B2 配套；随实现迁至 manifest.ts） */

describe("filterContributions", () => {
	it("非数组输入（undefined / 对象 / 字符串）→ 空数组", () => {
		expect(filterContributions(undefined)).toEqual([]);
		expect(filterContributions({} as unknown as UiPluginContribution[])).toEqual([]);
		expect(filterContributions("nope" as unknown as UiPluginContribution[])).toEqual([]);
	});

	it("剔除未知 region 条目", () => {
		const input: UiPluginContribution[] = [
			{ id: "a", region: "app.overlay", export: "Overlay" },
			{ id: "b", region: "future.region", export: "Future" },
		];
		expect(filterContributions(input)).toEqual([{ id: "a", region: "app.overlay", export: "Overlay" }]);
	});

	it("仅 desktop.pet 保留 pet 配置，不保留 overlay anchor", () => {
		const overlay = { id: "a".repeat(49), region: UI_REGIONS.AppOverlay, export: "Overlay" };
		const desktop = { id: "pet", region: UI_REGIONS.DesktopPet, export: "Pet", pet: validPet };
		const contributions: UiPluginContribution[] = [
			{ ...overlay, pet: validPet },
			{ ...desktop, anchor: "bottom-right" },
		];
		expect(
			validateManifest("test-pet", { name: "test-pet", perchoUi: 1, main: "src/index.tsx", contributions }),
		).toBeNull();
		expect(filterContributions(contributions)).toEqual([overlay, desktop]);
	});

	it("非 app.overlay 区域的 anchor 剥离，overlay 区域保留", () => {
		const input: UiPluginContribution[] = [
			{ id: "a", region: "app.overlay", export: "Overlay", anchor: "top-left" },
			{ id: "b", region: "chat.corner.top-right", export: "Corner", anchor: "top-right" },
		];
		expect(filterContributions(input)).toEqual([
			{ id: "a", region: "app.overlay", export: "Overlay", anchor: "top-left" },
			{ id: "b", region: "chat.corner.top-right", export: "Corner", anchor: undefined },
		]);
	});
});
