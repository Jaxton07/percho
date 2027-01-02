import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * 图标 path 数据回归测试：生产环境曾因 ForkIcon 末尾 s 段缺一个参数
 * （`…37.12999821 37.1299982z`，s 每组需 4 个数）被 Chromium 报
 * `<path> attribute d: Expected number` 且该段被丢弃。
 * 这里校验图标库各实现文件的静态 d 属性，防止残缺数据再次混入。
 */

const ARITY: Record<string, number> = {
	M: 2,
	L: 2,
	H: 1,
	V: 1,
	C: 6,
	S: 4,
	Q: 4,
	T: 2,
	A: 7,
	Z: 0,
};

/** 按 W3C SVG path BNF 做令牌化，校验每条命令（含隐式重复）的参数数完整；返回错误描述或 null */
function validatePathData(d: string): string | null {
	const numRe = /[+-]?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?/y;
	let pos = 0;
	let cmd: string | null = null;
	let count = 0;
	let need = 0;
	const skipSep = (p: number) => {
		while (p < d.length && /[\s,]/.test(d.charAt(p))) p++;
		return p;
	};
	const ctx = (p: number) => `…${d.slice(Math.max(0, p - 20), p + 20)}…`;
	pos = skipSep(pos);
	while (pos < d.length) {
		const ch = d.charAt(pos);
		if (/[AaCcHhLlMmQqSsTtVvZz]/.test(ch)) {
			if (cmd && need > 0 && count % need !== 0) {
				return `命令 ${cmd} 参数不完整（${count % need}/${need}）: ${ctx(pos)}`;
			}
			cmd = ch;
			count = 0;
			const arity = ARITY[ch.toUpperCase()];
			if (arity === undefined) return `未知命令 ${ch}: ${ctx(pos)}`;
			need = arity;
			pos = skipSep(pos + 1);
			if (ch === "z" || ch === "Z") cmd = null;
			continue;
		}
		if (!cmd) return `数字前缺少命令: ${ctx(pos)}`;
		numRe.lastIndex = pos;
		const m = numRe.exec(d);
		if (!m || m.index !== pos) return `无法解析数字: ${ctx(pos)}`;
		count++;
		pos = skipSep(pos + m[0].length);
	}
	if (cmd && need > 0 && count % need !== 0) {
		return `命令 ${cmd} 结尾参数不完整（${count % need}/${need}）: ${ctx(d.length)}`;
	}
	return null;
}

const directory = new URL("./", import.meta.url);
const sources = Object.fromEntries(
	readdirSync(fileURLToPath(directory))
		.filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
		.map((file) => [file, readFileSync(new URL(file, directory), "utf8")]),
);
const pathDataList = Object.entries(sources).flatMap(([file, source]) =>
	Array.from(source.matchAll(/\bd="([^"]+)"/g), (match) => ({ file, d: match[1] ?? "" })),
);

describe("共享图标 SVG path 数据", () => {
	it("至少采集到一批 path（防止正则失效后测试空转）", () => {
		expect(pathDataList.length).toBeGreaterThan(10);
	});

	it("所有 d 属性均符合 SVG path 语法（命令参数数完整）", () => {
		const errors = pathDataList
			.map(({ file, d }) => {
				const err = validatePathData(d);
				return err ? `${file}：${err}` : null;
			})
			.filter(Boolean);
		expect(errors).toEqual([]);
	});

	// PanelLeftIcon 是 DiffIcon 的镜像（设计稿画板 D）：竖线 24−14.2=9.8，两侧留白对称。
	// 两个图标各只有一条 path（竖线），直接断言数值防手改漂移
	it("PanelLeftIcon 竖线为 DiffIcon 的镜像值（24−14.2=9.8）", () => {
		const diffPath = sources["core.tsx"]?.match(/DiffIcon[\s\S]*?<path d="([^"]+)"/)?.[1];
		const panelPath = sources["core.tsx"]?.match(/PanelLeftIcon[\s\S]*?<path d="([^"]+)"/)?.[1];
		expect(diffPath).toBe("M14.2 3.8v16.4");
		expect(panelPath).toBe("M9.8 3.8v16.4");
	});
});
