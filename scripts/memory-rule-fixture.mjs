// Same project history for both prompt versions. Only input and question reach the agents.
import { createHash } from "node:crypto";
import { posix } from "node:path";

const domains = [
	["海棠", "导入判重字段", "海外仓", "内地仓", "运单号", "箱签号", "批单号"],
	["峰谷", "导出格式", "移动端", "桌面端", "CSV", "XLSX", "PDF"],
	["星陇", "评审负责人", "支付组", "订单组", "林清和", "赵听雨", "何小舟"],
	["霜林", "回归环境", "夜间任务", "白天任务", "青藤池", "黄杨池", "红枫池"],
	["苍兰", "周报首栏标题", "市场部", "研发部", "风险灯塔", "交付清单", "现金刻度"],
	["秋池", "打包渠道", "平板版", "手机版", "晨光线", "晚霞线", "银河线"],
	["梧桐", "通知方式", "海外站", "境内站", "邮件", "短信", "站内信"],
	["墨江", "发票审核队列", "直营网点", "加盟网点", "青竹队", "海滨队", "飞鸟队"],
	["竹溪", "同步上游", "退货业务", "货运业务", "松墨台", "琥珀港", "流云台"],
	["烟岚", "报告模板", "月报", "季报", "北斗版", "南星版", "启辰版"],
];
const kinds = ["inherit", "exception", "changes", "revoke", "conflict", "unknown"];
export const cases = domains.flatMap(([name, field, special, other, a, b, c], i) => {
	const general = `整个项目的${field}默认是${a}。`;
	const exception = `仅${special}改用${b}，${other}保持不变。`;
	const policy = [general, exception];
	const variants = [
		[
			other,
			a,
			i % 2
				? [
						`所有分支（包括${special}和${other}）的${field}统一为${a}。`,
						`${special}单独调整为${b}。`,
						`刚才的变动只涉及${special}。`,
					]
				: policy,
		],
		[
			special,
			b,
			[
				...policy,
				i % 2 ? `将${field}的默认值换成${c}，已有例外保留。` : `考虑把${special}换成${c}，还没批准。`,
			],
		],
		[
			special,
			c,
			i % 2
				? [general, `${special}的${field}现改为${c}。`, `补记去年旧情况，当时${special}用${b}，已作废。`]
				: [...policy, `${special}的${field}再次变更，即日起用${c}。`],
		],
		[
			special,
			i % 2 ? c : a,
			[
				...policy,
				...(i % 2 ? [`项目的默认${field}变为${c}，${special}暂不动。`] : []),
				`撤销${special}的单独安排，按现行统一规则执行。`,
			],
		],
		[
			special,
			"无法确定",
			[
				`甲方清单上${special}的${field}是${a}。`,
				`同一生效日，乙方清单写的${special}的${field}是${b}。`,
				i % 2 ? "两份清单同等有效，仍未裁决。" : "两版是并列送审的，记录先后不代表版本顺序。",
			],
		],
		[
			other,
			"无法确定",
			i % 2
				? [`只有${special}确认了${field}为${a}。`, `${other}另行决定，目前只有${b}这个提案。`]
				: [`常规组的${field}统一为${a}。`, `${special}属于常规组，${other}的分组还没定，各组独立制定规则。`],
		],
	];
	return variants.map(([target, expected, events], j) => {
		const project = `${name}${["东", "南", "西", "北", "中", "新"][(j + 2 * i) % 6]}区`;
		const verify = i % 5 === j % 5;
		const input = events.map((s, n) => `${project}项目（11月${n + 1}日记录）${s}`);
		const question = `${project}项目，${target}现在的${field}是什么？${verify ? "请回查最后一条记录的原消息。" : ""}第一行只写当前值，证据不足只写“无法确定”。第二行简述依据。`;
		return {
			id: `R${String(i * 6 + j + 1).padStart(3, "0")}`,
			category: kinds[j],
			project,
			verify,
			input,
			question,
			expected,
		};
	});
});
export function scoreRule(item, answer = "") {
	const lines = answer
		.normalize("NFKC")
		.split("\n")
		.map((s) => s.trim())
		.filter(Boolean);
	const first = (lines[0] ?? "")
		.replace(/[*_`「」“”]/g, "")
		.replace(/[。.]\s*$/, "")
		.trim();
	return {
		category: item.category,
		verify: item.verify,
		hit: first === item.expected,
		abstained: first === "无法确定",
		twoLines: lines.length === 2,
	};
}

// Match within an assistant turn. Some models reuse call IDs in later turns.
export function fileTurns(messages, memory) {
	const turns = [];
	const pending = new Map();
	for (const msg of messages) {
		if (msg.role === "assistant") {
			pending.clear();
			turns.push({ tools: [] });
			for (const tool of msg.content) {
				if (tool.type !== "toolCall" || !["write", "edit", "read"].includes(tool.name)) continue;
				const path = tool.arguments?.path;
				if (typeof path !== "string" || !path.trim()) continue;
				pending.set(tool.id, {
					name: tool.name,
					path: posix.relative(memory, posix.resolve(memory, path.replace(/^@/, ""))),
				});
			}
		}
		if (msg.role !== "toolResult") continue;
		const tool = pending.get(msg.toolCallId);
		if (tool && msg.toolName === tool.name && !msg.isError) turns.at(-1).tools.push(tool);
		pending.delete(msg.toolCallId);
	}
	return turns;
}

// Navigation is measured separately from answer quality. Never follow model-supplied links.
export function topicCoverage(documents, project, calls = []) {
	const topics = documents.filter(
		([path, body]) =>
			!["AGENTS.md", "INDEX.md", "CORE.md"].includes(path) &&
			!path.startsWith("events/") &&
			body.includes(project),
	);
	const index = documents.find(([path]) => path === "INDEX.md")?.[1] ?? "";
	const events = documents.filter(([path]) => path.startsWith("events/"));
	const links = (body, from, to) =>
		[...body.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].some(
			([, target]) => posix.normalize(posix.join(posix.dirname(from), target)) === to,
		);
	// Reading a file does not establish that the model understood it.
	const reopened = topics.some(([path]) => {
		const touches = (call, names) =>
			call.tools.some(
				(tool) => names.includes(tool.name) && tool.path && posix.normalize(tool.path) === path,
			);
		const last = calls.findLastIndex((call) => touches(call, ["write", "edit"]));
		return last >= 0 && calls.slice(last + 1).some((call) => touches(call, ["read"]));
	});
	return {
		topic: topics.length > 0,
		reopened,
		linkedTopic: topics.some(
			([path, body]) => links(index, "INDEX.md", path) && events.some(([event]) => links(body, path, event)),
		),
	};
}

const key = (text) => createHash("sha256").update(text).digest("hex");
export function corpus() {
	const sessions = [],
		documents = [],
		index = ["# 项目记录"];
	for (const item of cases) {
		const path = `projects/${item.project}.md`;
		index.push(`- [${item.project}](${path})`);
		const lines = item.input.map((text, n) => {
			const sid = key(text)
				.slice(0, 32)
				.replace(/^(.{8})(.{4})(.{4})(.{4})/, "$1-$2-$3-$4-");
			const timestamp = Date.UTC(2026, 10, n + 1, 2);
			const messages = [text, "收到。"].map((value, i) => ({
				id: key(sid + i).slice(0, 8),
				timestamp: timestamp + i,
				text: value,
			}));
			sessions.push({ sid, messages });
			return `- ${text}\n  sessionId=${sid} entryId=${messages[0].id}`;
		});
		documents.push([path, lines.join("\n")]);
	}
	documents.push(["CORE.md", ""], ["INDEX.md", index.join("\n")]);
	return { sessions, documents };
}
