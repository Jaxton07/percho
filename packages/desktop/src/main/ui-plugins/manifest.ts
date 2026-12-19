import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { createLogger } from "@percho/backend";
import {
	type DesktopPetProblem,
	isUiPluginFeedId,
	isUiPluginSettingValue,
	isValidUiPluginStateKey,
	KNOWN_UI_REGIONS,
	KNOWN_UI_SLOTS,
	UI_PLUGIN_ANCHORS,
	UI_PLUGIN_MAX_FEEDS,
	UI_REGIONS,
	type UiPluginContribution,
	type UiPluginManifest,
	type UiPluginSettingField,
} from "@percho/shared";

const log = createLogger("ui-plugins");

export const NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const MAIN_RE = /\.(ts|tsx|js|jsx)$/;
const CONTRIBUTION_ID_RE = /^[a-z0-9][a-z0-9-]*$/;
const PERCENT = "([0-9]+(?:\\.[0-9]+)?|\\.[0-9]+)%";
const POLYGON_POINT = new RegExp(`^[\\t\\n\\f\\r ]*${PERCENT}[\\t\\n\\f\\r ]+${PERCENT}[\\t\\n\\f\\r ]*$`);

type Point = readonly [x: number, y: number];
const turn = ([ax, ay]: Point, [bx, by]: Point, [cx, cy]: Point) =>
	Math.sign((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));
const within = (a: number, b: number, v: number) => v >= Math.min(a, b) && v <= Math.max(a, b);
const onSegment = ([ax, ay]: Point, [bx, by]: Point, [x, y]: Point) => within(ax, bx, x) && within(ay, by, y);

function intersects(a: Point, b: Point, c: Point, d: Point): boolean {
	const abc = turn(a, b, c),
		abd = turn(a, b, d),
		cda = turn(c, d, a),
		cdb = turn(c, d, b);
	return (
		(abc * abd < 0 && cda * cdb < 0) ||
		(abc === 0 && onSegment(a, b, c)) ||
		(abd === 0 && onSegment(a, b, d)) ||
		(cda === 0 && onSegment(c, d, a)) ||
		(cdb === 0 && onSegment(c, d, b))
	);
}

function isHitPolygon(value: unknown): boolean {
	if (typeof value !== "string") return false;
	const pairs = value.split(",", 65);
	if (pairs.length < 3 || pairs.length > 64) return false;
	const points: Point[] = [];
	const seen = new Set<string>();
	for (const pair of pairs) {
		const match = POLYGON_POINT.exec(pair);
		if (!match) return false;
		const x = Number(match[1]),
			y = Number(match[2]);
		if (x > 100 || y > 100) return false;
		const key = `${x},${y}`;
		if (seen.has(key)) return false;
		seen.add(key);
		points.push([x, y]);
	}
	let twiceArea = 0;
	for (const [i, a] of points.entries()) {
		// The modulo indices stay within this dense array.
		const b = points[(i + 1) % points.length] as Point;
		const c = points[(i + 2) % points.length] as Point;
		// Adjacent edges may continue straight, but must not fold back over one another.
		if (turn(a, b, c) === 0 && !onSegment(a, c, b)) return false;
		twiceArea += a[0] * b[1] - a[1] * b[0];
		for (let j = i + 2; j < points.length; j++) {
			if (i === 0 && j === points.length - 1) continue; // first and last edges are also adjacent
			if (intersects(a, b, points[j] as Point, points[(j + 1) % points.length] as Point)) return false;
		}
	}
	return twiceArea !== 0;
}

function validatePet(c: UiPluginContribution): DesktopPetProblem | null {
	const { id, pet } = c;
	if (id.length > 48) return { id, field: "id" };
	if (!pet || typeof pet !== "object" || Array.isArray(pet)) {
		return { id, field: "pet" };
	}
	for (const key of ["width", "height"] as const) {
		const size = pet[key];
		if (!Number.isInteger(size) || size < 32 || size > 640) {
			return { id, field: key };
		}
	}
	if (!Number.isFinite(pet.padding) || pet.padding < 0 || pet.padding > 96) {
		return { id, field: "padding" };
	}
	if (!isHitPolygon(pet.hitArea)) {
		return { id, field: "hitArea" };
	}
	return null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonEmptyText(value: unknown): value is string {
	return typeof value === "string" && value.trim().length > 0;
}

function validateSettings(settings: unknown): string | null {
	if (settings === undefined) return null;
	if (!Array.isArray(settings) || settings.length > 64) return "settings 必须是数组（最多 64 个字段）";
	const keys = new Set<string>();
	for (const [index, field] of settings.entries()) {
		const at = `settings[${index}]`;
		if (!isRecord(field)) return `${at} 必须是对象`;
		const { key, label, description, type } = field;
		if (!isValidUiPluginStateKey(key) || key.startsWith("pet-size.") || key.startsWith("pet-position.")) {
			return `${at}.key 非法或为宿主保留`;
		}
		if (keys.has(key)) return `${at}.key 重复：${key}`;
		keys.add(key);
		if (!isNonEmptyText(label)) return `${at}.label 必须是非空字符串`;
		if (description !== undefined && typeof description !== "string") return `${at}.description 必须是字符串`;

		if (type === "range") {
			const { min, max, step } = field;
			if (
				typeof min !== "number" ||
				!Number.isFinite(min) ||
				typeof max !== "number" ||
				!Number.isFinite(max) ||
				min >= max ||
				typeof step !== "number" ||
				!Number.isFinite(step) ||
				step <= 0 ||
				!isUiPluginSettingValue({ key, label, type, min, max, step, default: min }, max)
			) {
				return `${at} 的 range 边界或步长非法`;
			}
		} else if (type === "select") {
			if (!Array.isArray(field.options) || !field.options.length || field.options.length > 64) {
				return `${at}.options 必须是包含 1–64 项的数组`;
			}
			const values = new Set<string>();
			for (const option of field.options) {
				if (!isRecord(option) || !isNonEmptyText(option.value) || !isNonEmptyText(option.label)) {
					return `${at}.options 的 value 和 label 必须是非空字符串`;
				}
				if (values.has(option.value)) return `${at}.options 的 value 重复`;
				values.add(option.value);
			}
		} else if (type !== "toggle") {
			return `${at}.type 未知（支持 range、toggle、select）`;
		}
		// The discriminator and its parameters are now validated; the last check is the default.
		if (!isUiPluginSettingValue(field as UiPluginSettingField, field.default)) return `${at}.default 非法`;
	}
	return null;
}

/** manifest 校验：任一不满足 → 返回原因，插件标记 invalid 不参与加载 */
export function validateManifest(
	dirName: string,
	m: Partial<UiPluginManifest>,
): string | DesktopPetProblem | null {
	if (!m || typeof m !== "object") return "plugin.json 缺失或损坏";
	if (typeof m.name !== "string" || !NAME_RE.test(m.name) || m.name !== dirName) {
		return `name 非法（须匹配 ${NAME_RE.source} 且与目录名一致）`;
	}
	if (m.perchoUi !== 1) return "perchoUi 版本不匹配（当前只接受 1）";
	if (typeof m.main !== "string" || m.main.includes("..") || !MAIN_RE.test(m.main)) {
		return "main 非法（须为目录内相对路径，禁止 .. 穿越，后缀 .ts/.tsx/.js/.jsx）";
	}
	// slots / contributions / headless 至少其一非空（spec §11/§16：无头插件无组件）
	const slotsOk = !!m.slots && typeof m.slots === "object" && Object.keys(m.slots).length > 0;
	if (m.contributions !== undefined && !Array.isArray(m.contributions)) {
		return "contributions 必须是数组";
	}
	if (!slotsOk && (m.contributions?.length ?? 0) === 0 && m.headless !== true) {
		return "slots / contributions / headless 至少其一非空";
	}
	if (slotsOk) {
		for (const [slot, exportName] of Object.entries(m.slots ?? {})) {
			if (!KNOWN_UI_SLOTS.includes(slot)) return `槽位 ${slot} 未知`;
			if (typeof exportName !== "string" || exportName.length === 0) return `槽位 ${slot} 的导出名非法`;
		}
	}
	// contributions 逐条校验；未知 region 校验报警告并忽略该条（不判 invalid，spec §16 版本前瞻）
	const seenIds = new Set<string>();
	for (const c of m.contributions ?? []) {
		if (!c || typeof c !== "object") return "contributions 条目非法";
		if (typeof c.region !== "string" || !KNOWN_UI_REGIONS.includes(c.region)) {
			log.warn(`manifest contribution 忽略未知 region:`, JSON.stringify(c));
			continue; // 未知 region 条目整体跳过（含其 id/export，宿主无从校验新契约）
		}
		if (typeof c.id !== "string" || !CONTRIBUTION_ID_RE.test(c.id)) {
			return `contribution ${String(c.id)} 的 id 非法（须匹配 ${CONTRIBUTION_ID_RE.source}）`;
		}
		if (c.region === UI_REGIONS.DesktopPet) {
			const error = validatePet(c);
			if (error) return error;
		}
		if (seenIds.has(c.id)) return `contribution id 重复：${c.id}`;
		seenIds.add(c.id);
		if (typeof c.export !== "string" || c.export.length === 0) {
			return `contribution ${c.id} 的 export 非法`;
		}
		if (
			c.anchor !== undefined &&
			!UI_PLUGIN_ANCHORS.includes(c.anchor as (typeof UI_PLUGIN_ANCHORS)[number])
		) {
			return `contribution ${c.id} 的 anchor 非法（须为九宫格枚举）`;
		}
	}
	if (
		m.feeds !== undefined &&
		(!Array.isArray(m.feeds) ||
			m.feeds.length > UI_PLUGIN_MAX_FEEDS ||
			!m.feeds.every(isUiPluginFeedId) ||
			new Set(m.feeds).size !== m.feeds.length)
	) {
		return `feeds 必须是最多 ${UI_PLUGIN_MAX_FEEDS} 个互不重复的小写 feed 名`;
	}
	return validateSettings(m.settings);
}

/**
 * 过滤 contributions：剔除未知 region 条目（scanAll 合成 info 与 readCode 返回的 manifest 都用这份），
 * 并忽略区域专用字段：anchor 仅对 app.overlay 有意义，pet 仅对 desktop.pet 有意义。
 * 非数组输入（坏插件可能给任意形状）一律空，防上层 for...of/条目访问抛错。
 */
export function filterContributions(
	contributions: UiPluginContribution[] | undefined,
): UiPluginContribution[] {
	if (!Array.isArray(contributions)) return [];
	const out: UiPluginContribution[] = [];
	for (const c of contributions) {
		if (!c || typeof c.region !== "string" || !KNOWN_UI_REGIONS.includes(c.region)) continue;
		const { anchor, pet, ...base } = c;
		if (c.region === UI_REGIONS.DesktopPet) out.push({ ...base, pet });
		else if (c.region === UI_REGIONS.AppOverlay) out.push(pet === undefined ? c : { ...base, anchor });
		else out.push({ ...base, anchor: undefined });
	}
	return out;
}

/** 读插件目录下的 plugin.json；解析失败返回 null */
export async function readManifest(dir: string): Promise<Partial<UiPluginManifest> | null> {
	try {
		const raw = await readFile(join(dir, "plugin.json"), "utf-8");
		return JSON.parse(raw) as Partial<UiPluginManifest>;
	} catch {
		return null;
	}
}
