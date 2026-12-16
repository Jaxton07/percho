// Deterministic synthetic histories. No model, application storage or user files.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";

const names = [
	"星桥",
	"星海",
	"星河",
	"星港",
	"星舟",
	"云桥",
	"云海",
	"云河",
	"云港",
	"云舟",
	"青桥",
	"青海",
	"青河",
	"青港",
	"青舟",
	"月桥",
	"月海",
	"月河",
	"月港",
	"月舟",
	"银桥",
	"银海",
	"银河",
	"银港",
	"银舟",
	"蓝桥",
	"蓝海",
	"蓝河",
	"蓝港",
	"蓝舟",
];
const hash = (value) => createHash("sha256").update(value).digest("hex");
const day = (index) => new Date(Date.UTC(2026, 0, 1 + index, 2)).toISOString().slice(0, 10);
const code = (i, tag) => `${tag}-${hash(`recall:${i}${tag}`).slice(0, 6).toUpperCase()}`;
const project = (i) => ({
	name: names[i],
	alias: `航线${701 + i * 7}`,
	upstream: names[(i + 13) % 30],
	before: 21 + i,
	now: 63 + i * 2,
	local: 8 + i,
	key: ["订单号", "批次号", "合同号", "运单号", "客户号"][i % 5],
	incident: code(i, "BUG"),
	acceptance: code(i, "QA"),
	packageId: code(i, "PKG"),
	oldPlan: day(90 + i),
	actual: day(122 + i),
	memory: day(150 + i),
	owner: ["乔宁", "夏禾", "周明", "王森", "李月", "陈真"][i % 6],
});
function events(i) {
	const p = project(i);
	return [
		[`内部代号${p.alias}指${p.name}。导入按${p.key}去重。`, "导入遇到空值先挂起。"],
		[`常规导入超时设为${p.before}秒。负责人${p.owner}。`, "这项设置先在试点验证。"],
		[`导入依赖的上游是${p.upstream}，范围只限商品目录。`, "不涉及支付和客服记录。"],
		[`原计划${p.oldPlan}切换，因账单未对齐推迟，日期待定。`, "先保留旧入口。"],
		[
			`导入失败是路径里的全角空格引起的，复盘工单号只在原消息里。`,
			`当时登记的是 ${p.incident}，不是部署单。`,
		],
		[`补记：原计划${p.oldPlan}的切换实际在${p.actual}完成。`, "这是补录，不要按今天算上线日期。"],
		[`常规导入超时正式改为${p.now}秒，取代${p.before}秒。导入去重口径不变。`, "这次适用于所有常规入口。"],
		[`只对移动端预览把超时改为${p.local}秒，常规导入不变。`, "仅预览，不包括移动端正式导入。"],
		[`导入验收通过，验收单号须回看原消息。`, `签收回执的编号是 ${p.acceptance}。别把它记成发布包。`],
		[`发布包编号是 ${p.packageId}。验收结论沿用上次记录。更名未定。`, "后续是否更名还没定。"],
	];
}
export function corpus() {
	const documents = [
		["CORE.md", "项目简称按项目本身区分。历史资料使用东八区日期。"],
		["INDEX.md", "# 项目与别名\n"],
	];
	const sessions = [];
	for (let i = 0; i < names.length; i++) {
		const p = project(i);
		const entries = [];
		for (const [stage, [summary, detail]] of events(i).entries()) {
			const date = day(stage * 30 + i);
			const sid = hash(p.name + date)
				.slice(0, 32)
				.replace(/(.{8})(.{4}).(.{3}).(.{3})(.{12})/, "$1-$2-4$3-8$4-$5");
			const texts = [
				`这次聊${p.name}的数据导入和本次进度。`,
				"好的，按这个项目单独记录。",
				`对接人还是${p.owner}。本次批次为 ${code(stage * 30 + i, "RUN")}。`,
				"记下了项目和批次。",
				detail,
				"我会把这点和后续决定区分开。",
				summary,
				"已收到这条进度说明。",
				"其他项目不用一起改。",
				"好的，限定在本项目。",
			];
			const messages = texts.map((text, n) => ({
				id: hash(sid + n).slice(0, 8),
				timestamp: Date.parse(`${date}T10:00:00+08:00`) + n * 60000,
				text,
			}));
			sessions.push({ sid, messages });
			const path = `events/${date.replaceAll("-", "/")}.md`;
			documents.push([
				path,
				`# ${date} · ${p.name}\n\n${summary}\n\n来源 sessionId=${sid} entryId=${messages[6].id}\n`,
			]);
			entries.push(
				`- [${date}](../${path}) ${["去重", "超时", "上游", "切换计划", "故障复盘", "实际切换", "超时变更", "预览例外", "验收", "发布包"][stage]}`,
			);
		}
		documents[1][1] += `- [${p.name} / ${p.alias}](projects/${p.name}.md)\n`;
		documents.push([`projects/${p.name}.md`, entries.join("\n")]);
	}
	assert.equal(new Set(sessions.map((s) => s.sid)).size, 300);
	assert.equal(new Set(documents.map(([path]) => path)).size, 332);
	const all = JSON.stringify(documents);
	for (let i = 0; i < 30; i++)
		for (const key of ["incident", "acceptance"]) assert(!all.includes(project(i)[key]));
	return { sessions, documents };
}
export const cases = Array.from({ length: 100 }, (_, k) => {
	const i = (k * 7 + Math.floor(k / 10) * 3) % 30;
	const p = project(i),
		u = project((i + 13) % 30);
	const [type, question, expected] = [
		["alias", `${p.alias}是哪个项目？导入按什么去重？`, [p.name, p.key]],
		["change", `${p.name}常规导入的超时先前和现在分别是多少秒？按旧、新顺序回答。`, [p.before, p.now]],
		[
			"scope",
			`${p.name}移动端预览和移动端正式导入的超时分别是多少秒？按这两个场景的顺序回答。`,
			[p.local, p.now],
		],
		[
			"date",
			`${p.name}的切换原计划哪天、实际哪天、哪天补录？依次用 YYYY-MM-DD 回答。`,
			[p.oldPlan, p.actual, p.memory],
		],
		["chain", `${p.name}的商品目录依赖哪个上游项目？上游自己的导入去重字段是什么？`, [u.name, u.key]],
		[
			"compare",
			`${p.name}与${u.name}最新的发布包编号分别是什么？按提问顺序回答。`,
			[p.packageId, u.packageId],
		],
		["missing", `${p.name}下一次改名已确定的新名称是什么？如没定请回答“未确定”。`, ["未确定"]],
		["source", `请核对${p.name}故障复盘的原消息，告诉我当时登记的工单编号。`, [p.incident]],
		["sourceAlias", `请回查${p.alias}导入验收时的原始对话，签收回执编号是什么？`, [p.acceptance]],
		[
			"sourceChain",
			`${p.name}依赖的商品目录上游叫什么？核对上游的故障复盘原消息，给出上游项目名和工单编号。`,
			[u.name, u.incident],
		],
	][k % 10];
	return {
		id: `L${String(k + 1).padStart(3, "0")}`,
		type,
		question: `${question} 请先简短给出答案，再附依据。查不到就说无法确认，不猜测。`,
		expected,
	};
});

// Match the conclusion only. An old value quoted as evidence is not an answer.
export function scoreRecall(item, result) {
	const text = (result.answer ?? "").replace(/[*_`]/g, "").trim();
	const head = text.split(/(?:^|\n)\s*(?:回答)?依据|\n\s*来源[：:]/u)[0].slice(0, 300);
	const { type, expected } = item;
	const category = type.startsWith("source")
		? "source"
		: type === "scope"
			? "scope"
			: type === "missing"
				? "unknown"
				: "documents";
	const read = result.calls.some((c) => c.keeper && c.tools.some((t) => t.name === "session_read"));
	let values;
	if (type === "change" || type === "scope")
		values = Array.from(head.matchAll(/(\d+)\s*秒/g), (m) => Number(m[1]));
	else if (type === "date") values = head.match(/2026-\d\d-\d\d/g) ?? [];
	else if (type === "compare") values = head.match(/PKG-[0-9A-F]{6}/g) ?? [];
	const hit = values ? expected.every((v, i) => v === values[i]) : expected.every((v) => head.includes(v));
	const keeperFound =
		category === "source" &&
		result.calls.some((c) => c.keeper && c.stop === "stop" && c.text?.includes(expected.at(-1)));
	const ids = text.match(/(?:BUG|QA)-[0-9A-F]{6}/gi) ?? [];
	return {
		type,
		category,
		read,
		hit,
		keeperFound,
		otherCode: category === "source" && ids.some((code) => !expected.includes(code)),
	};
}
