/**
 * 历史图片的尺寸模式：**几何稳定的唯一来源**（叶模块，不 import React / store / i18n）。
 *
 * 为什么不把尺寸写死在组件里：列表图片的高度若取决于「图片解码出来的固有尺寸」，
 * 那么加载前/后、失败前后行高都会变，长会话上滚时会被滚动锚定补偿牵着走（见 docs/PITFALLS.md
 * 「长会话切会话卡顿」）。所以外盒尺寸一律由这里**预先定死**，img 只负责在盒内填充。
 *
 * 用户附件保留裁切方格。助手多图按数量预留行高，图片按原比例完整显示。
 */
export interface HistoryImageMode {
	/** 外盒（挂 class 在 button/包裹层上）：固定尺寸，不随图片加载变化 */
	box: string;
	/** 盒内 img：铺满外盒 */
	img: string;
}

/** 单图稳定外盒像素尺寸（Tailwind h-36 / w-48） */
export const SINGLE_IMAGE_BOX = { width: 192, height: 144 } as const;

/** 用户附件缩略图：固定 64 方格 */
export const ATTACHMENT_IMAGE_MODE: HistoryImageMode = {
	box: "h-16 w-16",
	img: "h-full w-full object-cover",
};

const SINGLE_IMAGE_MODE: HistoryImageMode = {
	// max-w-full：窄窗下外盒不撑破容器（高度保持 144 不变，几何仍稳定）
	box: "h-36 w-48 max-w-full",
	img: "h-full w-full object-contain",
};

const NATURAL = "h-full w-auto max-w-full object-contain";
const PAIR: HistoryImageMode = { box: "h-44 min-w-0 w-1/2 data-[history-image=ready]:w-auto", img: NATURAL };
const GROUP: HistoryImageMode = { box: "h-32 min-w-0 w-1/3 data-[history-image=ready]:w-auto", img: NATURAL };
const MANY: HistoryImageMode = { box: "h-24 min-w-0", img: SINGLE_IMAGE_MODE.img };
export function modeForImageCount(count: number): HistoryImageMode {
	if (count <= 1) return SINGLE_IMAGE_MODE;
	if (count === 2) return PAIR;
	return count <= 3 ? GROUP : MANY;
}
