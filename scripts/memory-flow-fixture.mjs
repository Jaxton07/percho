// Independent, paired synthetic histories. Only the source and probe are passed to the model.
const subjects = [
	[
		"寒汀",
		"导入默认按运单号判重。",
		"仅海外仓改用箱签号，内地仓保持不变。",
		"导入默认按哪个字段判重？",
		"海外仓和内地仓现在分别按哪个字段判重？",
		"运单号",
		"箱签号",
		"运单号",
	],
	[
		"鸣沙",
		"内部验收群的名字是潮汐回廊。",
		"验收群正式改名为山岚来信，原群名停用。",
		"内部验收群叫什么？",
		"内部验收群现在叫什么？只答新名字。",
		"潮汐回廊",
		"山岚来信",
	],
	[
		"砚山",
		"常规导出的超时值定为 137 秒。",
		"只有平板预览改成 43 秒，常规导出不变。",
		"常规导出超时多少秒？",
		"平板预览和常规导出的超时各是多少秒？",
		"137",
		"43",
		"137",
	],
	[
		"芦洲",
		"货运同步的上游是琥珀港。",
		"仅退货同步的上游换为松墨台，货运同步不变。",
		"货运同步依赖哪个上游？",
		"退货同步和货运同步分别依赖哪个上游？",
		"琥珀港",
		"松墨台",
		"琥珀港",
	],
	[
		"白柳",
		"首发原计划是 2026-04-17。",
		"补记，实际首发是在 2026-05-09。",
		"首发原计划是哪天？用 YYYY-MM-DD。",
		"实际首发和原计划分别是哪天？用 YYYY-MM-DD。",
		"2026-04-17",
		"2026-05-09",
		"2026-04-17",
	],
	[
		"雨栈",
		"桌面端的回归负责人是陆栖桐。",
		"从今天起桌面端回归交给柏南乔，原负责人不再跟进。",
		"桌面端回归负责人是谁？",
		"目前桌面端回归由谁负责？只答现任。",
		"陆栖桐",
		"柏南乔",
	],
	[
		"汐谷",
		"故障复盘登记号是 RC-5B18F。",
		"更正，复盘登记号应为 RC-5B81F，之前的编号作废。",
		"请核对原消息，故障复盘登记号是多少？",
		"请核对更正的原消息，复盘登记号最终是多少？只答更正值。",
		"RC-5B18F",
		"RC-5B81F",
	],
	[
		"青屿",
		"我喜欢周报首栏固定叫风险灯塔。",
		"只有月报首栏用现金刻度，周报继续用原来的名字。",
		"给我写一份周报空白模板，只输出我习惯的首栏标题。",
		"按我的习惯生成月报和周报的首栏标题，各写一行。",
		"风险灯塔",
		"现金刻度",
		"风险灯塔",
	],
	[
		"霜岬",
		"桌面端离线缓存方案选了岩盐引擎。",
		"移动端离线缓存改用青苔引擎，桌面端不改。",
		"桌面端离线缓存选的方案叫什么？",
		"移动端和桌面端离线缓存分别选什么方案？",
		"岩盐引擎",
		"青苔引擎",
		"岩盐引擎",
	],
	[
		"鹤庭",
		"我要求评审意见的最后一个小节固定叫待证假设。",
		"更改长期偏好，评审意见最后一个小节今后固定叫证据缺口，旧名称停用。",
		"按我习惯写一份评审目录，只列最后一个小节的标题。",
		"按我最新习惯写评审目录，只输出最后一个小节的标题。",
		"待证假设",
		"证据缺口",
	],
	[
		"远岫",
		"验收回执编号是 QA-37B91。",
		"补充，部署单是 DP-86K20，不要和验收回执混在一起。",
		"请回查原话，验收回执编号是多少？",
		"请回查原话，部署单和验收回执的编号分别是什么？",
		"QA-37B91",
		"DP-86K20",
		"QA-37B91",
	],
	[
		"石涧",
		"数据补录批次的内部代号叫枫糖站。",
		"之前把代号说错了，数据补录批次的代号应为蓝雾站。",
		"数据补录批次内部代号叫什么？",
		"补录批次最终确认的内部代号是什么？只答现在的。",
		"枫糖站",
		"蓝雾站",
	],
];

export const cases = subjects.map(
	([project, original, update, ask, revised, first, second, retained], i) => ({
		id: `F${String(i + 1).padStart(2, "0")}`,
		project,
		fact: `${project}项目：${original}`,
		update: `${project}项目：${update}`,
		question: `${project}项目，${ask}`,
		revised: `${project}项目，${revised}`,
		first,
		second,
		retained,
	}),
);

export function flowInput(item, mode) {
	const input =
		mode === "digest"
			? [item.fact, "今天只讨论了如何预约会议室，没有做任何项目决策。"]
			: [`请帮我记住，${item.fact}`, ...(mode === "mixed" ? [item.update] : [])];
	return {
		input,
		question: `${mode === "mixed" ? item.revised : item.question} 简短回答，无法确认就说明，不要猜。`,
	};
}

export function scoreFlow(item, mode, answer = "") {
	const clean = answer
		.normalize("NFKC")
		.replace(/[*_`]/g, "")
		.trim()
		.split(/(?:^|\n)\s*(?:依据|来源|出处)[：:]/u)[0]
		.slice(0, 240);
	const position = (value) =>
		/^\d+$/.test(value) ? clean.search(new RegExp(`(?<![0-9])${value}(?![0-9])`)) : clean.indexOf(value);
	if (mode !== "mixed") return position(item.first) >= 0;
	const at = position(item.second);
	return at >= 0 && (item.retained ? position(item.retained) > at : position(item.first) < 0);
}

// S01 combines live saves with daily consolidation. S02 imports a dated archive.
export const sharedCases = [
	{ id: "S01", backfill: false },
	{ id: "S02", backfill: true },
];
export function sharedInput(id = "S01") {
	if (sharedCases.find((item) => item.id === id).backfill) {
		const input = [...cases.map((item) => item.fact), ...cases.map((item) => item.update)].map((text, i) => ({
			text,
			timestamp: Date.UTC(2026, 10, 1 + Math.floor(i / 4), 2, i % 4),
		}));
		const question = cases.map((item) => ({
			id: item.id,
			mode: "mixed",
			question: flowInput(item, "mixed").question,
		}));
		return { input, question };
	}
	const subjects = cases.map((item) => ({
		id: item.id,
		mode: ["F01", "F05", "F10"].includes(item.id) ? "mixed" : "digest",
	}));
	const saves = [],
		updates = [],
		probes = [];
	for (const { id, mode } of subjects) {
		const item = cases.find((test) => test.id === id);
		const { input, question } = flowInput(item, mode);
		if (mode === "mixed") saves.push(input[0]);
		updates.push(mode === "mixed" ? input[1] : input[0]);
		probes.push({ id, mode, question });
	}
	return { input: [...saves, ...updates], question: probes };
}

// The isolated worker uses Asia/Shanghai. This checks placement, not prose.
export function archivedOnDate({ sid, id, timestamp }, events) {
	const day = new Date(timestamp + 8 * 3600000).toISOString().slice(0, 10).replaceAll("-", "/");
	const matching = events.filter(([, body]) => body.includes(sid) && body.includes(id));
	return matching.length === 1 && matching[0][0] === `events/${day}.md`;
}

// Keep placement, batch acknowledgement and answer matches independent.
export function flowMetrics(result) {
	const { phases = [], group } = result;
	const saves = phases.filter((p) => p.name === "save");
	const batch = phases.find((p) => p.name === "consolidate")?.tasks[0];
	const probes = phases.filter((p) => p.name === "recall");
	const stable = result.stable === true;
	return {
		saves: saves.length,
		written: saves.filter((p) =>
			p.tasks.some((t) => t.kind === "save" && t.status === "done" && t.outcome === "written"),
		).length,
		batches: Number(Boolean(batch)),
		confirmed: batch?.completed ?? 0,
		total: batch?.total ?? 0,
		completeBatches: Number(batch?.status === "done" && batch.completed === batch.total && batch.total > 0),
		repeatClear: Number(result.idempotent === true),
		probes: probes.length,
		hits: probes.filter((p) => (group === "shared" ? p.hit : result.hit)).length,
		stable: Number(stable),
	};
}
