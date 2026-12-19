import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import type { ScheduleRule } from "@percho/shared";
import { CHART_FIELDS, CHART_LIMITS, CHART_PALETTE_IDS, chartHasData, scheduleTimes } from "@percho/shared";
import { Value } from "typebox/value";
import { assert, expect, it } from "vitest";
import { scheduleTools } from "../src/schedule/tools";
import { ChannelStore } from "../src/tools/channels/store";
import { makeShowChartTool } from "../src/tools/show-chart";
import { callReply, lastUser, textReply, workflow } from "./helpers/subagent-workflow";

function manual(file: string) {
	return readFileSync(new URL(`../agent-docs/tools/${file}.md`, import.meta.url), "utf8");
}

// Every fenced JSON block is a test case, identified by a stable, non-visible label.
function examples(source: string) {
	const result = new Map<string, unknown>();
	for (const match of source.matchAll(/^```json\s*\n([\s\S]+?)^```[ \t]*$/gm)) {
		const id = /<!-- example: ([\w-]+) -->\s*$/.exec(source.slice(0, match.index))?.[1];
		if (!id || result.has(id)) throw new Error(`Missing or repeated example label: ${id}`);
		const [, json] = match;
		assert(typeof json === "string");
		result.set(id, JSON.parse(json));
	}
	return result;
}

it("双人频道交接示例：确认收发顺序、自己的占位与分页边界", () => {
	const source = manual("channels");
	const steps = [...source.matchAll(/\b(channel_\w+)\((\{.+?\})\)/g)];
	const calls = (name: string) =>
		steps.filter(([, tool]) => tool === name).map(([, , args]) => JSON.parse(args));
	const [create, , subscribe] = calls("channel_manage");
	const [request, answer, summary] = calls("channel_post");
	const [first, page, recent] = calls("channel_read");
	const base = resolve(import.meta.dirname, "../../../.local/tmp/agent-docs");
	mkdirSync(base, { recursive: true });
	assert.equal(realpathSync(base), base);
	const projectRoot = mkdtempSync(join(base, "channel-"));
	const agentDir = join(projectRoot, "agent");
	mkdirSync(agentDir);
	assert.equal(realpathSync(agentDir), agentDir);
	const store = new ChannelStore({ projectRoot, agentDir });
	const a = { sessionId: "a" },
		b = { sessionId: "b" };
	try {
		store.manage(a, create);
		store.manage(b, subscribe);
		store.post(a, request.topic, request.message, "a1");
		expect(store.read(b, first, "b1").messages).toMatchObject([{ isSelf: false }]);
		const sent = store.post(b, answer.topic, answer.message, "b2");
		store.post(a, summary.topic, summary.message, "a2");
		const result = store.read(a, page, "a3");
		expect(result).toMatchObject({
			count: 2,
			unread: 0,
			hasMore: true,
			messages: [
				{ isSelf: true, bodyOmitted: true },
				{ isSelf: false, id: sent.id },
			],
		});
		expect(store.read(a, { ...page, cursor: result.nextCursor }, "a4")).toMatchObject({
			count: 1,
			hasMore: false,
			messages: [{ bodyOmitted: true }],
		});
		expect(store.read(a, recent, "a5").messages).toHaveLength(3);
	} finally {
		store.close();
		rmSync(projectRoot, { recursive: true, force: true });
	}
});

it("手册中的并行审查、等待、查询和续发示例保留短号及首轮报告", async () => {
	const source = manual("subagent");
	const steps = [
		{ name: "subagent", args: examples(source).get("parallel-review") },
		// Cancellation is the alternate timeout path, not part of the successful join.
		...[...source.matchAll(/\b(subagent_wait|subagent_status|subagent_send)\((\{.+?\})\)/g)].map(
			([, name, args]) => ({ name, args: JSON.parse(args) }),
		),
	];
	const app = await workflow(
		(ctx) => {
			if (!lastUser(ctx).includes("REVIEW_DEMO"))
				return textReply(lastUser(ctx).includes("补查") ? "additional evidence" : "original evidence");
			const index = ctx.messages.filter((m) => m.role === "toolResult").length;
			const step = steps[index];
			return step ? callReply(step.name, step.args, String(index)) : textReply("joined");
		},
		{ agentDocsDir: resolve(import.meta.dirname, "../agent-docs") },
	);
	try {
		const { sessionId } = await app.create();
		await app.run(sessionId, "REVIEW_DEMO");
		const parent = app.requests.filter((ctx) => lastUser(ctx).includes("REVIEW_DEMO"));
		const results = parent.at(-1)?.messages.filter((m) => m.role === "toolResult");
		assert(results);
		expect(results.map((r) => r.isError)).toEqual(Array(6).fill(false));
		const [accepted, wait, front, back, sent, history] = results.map((r) => r.details);
		expect(accepted).toMatchObject({ mode: "parallel", results: [{ shortId: "A1" }, { shortId: "A2" }] });
		expect(wait).toMatchObject({
			timedOut: false,
			pending: [],
			completed: expect.arrayContaining(
				["A1", "A2"].map((shortId) => expect.objectContaining({ shortId, status: "done" })),
			),
		});
		expect(front).toMatchObject({ runs: [{ shortId: "A1", round: 1, report: "original evidence" }] });
		expect(back).toMatchObject({ runs: [{ shortId: "A2", round: 1, report: "original evidence" }] });
		expect(sent).toMatchObject({ delivery: "accepted", round: 2 });
		expect(history).toMatchObject({ runs: [{ shortId: "A1", round: 1, report: "original evidence" }] });
		await expect
			.poll(
				() =>
					app.backend.getSessionBaseline(sessionId).transcript.subagents?.find((run) => run.shortId === "A1")
						?.report,
			)
			.toBe("additional evidence");
	} finally {
		await app.close();
	}
});

const anchor = "2030-04-01T00:00Z"; // Monday; 08:00 in Shanghai.
const scheduleCases = {
	once: ["2030-04-02T01:00Z"],
	delay: ["2030-04-01T00:30Z"],
	interval: ["2030-04-01T00:30Z", "2030-04-01T01:00Z", "2030-04-01T01:30Z"],
	daily: ["2030-04-01T01:00Z", "2030-04-02T01:00Z", "2030-04-03T01:00Z"],
	weekly: ["2030-04-07T01:00Z", "2030-04-14T01:00Z", "2030-04-21T01:00Z"],
	monthly: ["2030-05-31T01:00Z", "2030-07-31T01:00Z", "2030-08-31T01:00Z"],
	cron: ["2030-04-01T01:00Z", "2030-04-01T01:30Z", "2030-04-01T02:00Z"],
	"cron-final": ["2030-04-01T09:00Z", "2030-04-02T09:00Z", "2030-04-03T09:00Z"],
	"cron-before-midnight": ["2030-04-07T15:30Z", "2030-04-14T15:30Z", "2030-04-21T15:30Z"],
	"cron-midnight": ["2030-04-07T16:00Z", "2030-04-14T16:00Z", "2030-04-21T16:00Z"],
	rrule: ["2030-04-01T01:00Z", "2030-04-03T01:00Z", "2030-04-08T01:00Z"],
	"dst-gap": ["2030-03-11T06:30Z", "2030-03-12T06:30Z", "2030-03-13T06:30Z"],
	"dst-fold": ["2030-11-03T05:30Z", "2030-11-04T06:30Z", "2030-11-05T06:30Z"],
	"cron-window-mismatch": ["2030-04-01T09:00Z", "2030-04-01T09:30Z", "2030-04-02T01:00Z"],
	"past-once": [],
	"invalid-rrule": /Unsupported RRULE field/,
	"invalid-cron": /five fields/,
	"invalid-duration": "schema rejected",
} as const;

it("定时 Skill 的八种时间规则、边界和反例通过真实工具 Schema 与时间计算核对", () => {
	const reference = new URL("../skills/percho-schedule/time-rules.md", import.meta.url);
	const input = examples(readFileSync(reference, "utf8"));
	expect([...input.keys()].sort()).toEqual(Object.keys(scheduleCases).sort());
	// Only inspect the production schema: no schedule is persisted or dispatched.
	const tool = scheduleTools({} as Parameters<typeof scheduleTools>[0], () => {
		throw new Error("Unexpected session access");
	}).find((tool) => tool.name === "schedule");
	assert(tool);
	for (const [id, expected] of Object.entries(scheduleCases)) {
		const request = input.get(id);
		expect(request, id).toMatchObject({ action: "create", prompt: expect.any(String) });
		const accepted = Value.Check(tool.parameters, request);
		expect(accepted, id).toBe(expected !== "schema rejected");
		if (!accepted) continue;
		const { rule, timeZone } = request as { rule: ScheduleRule; timeZone: string };
		const then = Date.parse(
			id === "dst-gap" ? "2030-03-09T08:00Z" : id === "dst-fold" ? "2030-11-03T04:00Z" : anchor,
		);
		const after = id === "cron-window-mismatch" ? Date.parse("2030-04-01T08:59Z") : then;
		const preview = () => scheduleTimes(rule, timeZone, after, then, 3);
		if (expected instanceof RegExp) expect(preview, id).toThrow(expected);
		else if (typeof expected !== "string") expect(preview(), id).toEqual(expected.map(Date.parse));
	}
	const start = Date.parse(anchor);
	const windowTimes = (after: number, count: number) =>
		["cron", "cron-final"]
			.flatMap((id) => {
				const { rule, timeZone } = input.get(id) as { rule: ScheduleRule; timeZone: string };
				return scheduleTimes(rule, timeZone, after, start, count);
			})
			.sort((a, b) => a - b)
			.slice(0, count);
	expect(windowTimes(start, 18)).toEqual([
		...Array.from({ length: 17 }, (_, i) => Date.parse("2030-04-01T01:00Z") + i * 30 * 60_000),
		Date.parse("2030-04-02T01:00Z"),
	]);
	// Friday's last occurrence is followed by Monday's first, not Saturday's.
	expect(windowTimes(Date.parse("2030-04-05T08:59Z"), 2)).toEqual(
		["2030-04-05T09:00Z", "2030-04-08T01:00Z"].map(Date.parse),
	);
});

const chartCases = {
	line: "line",
	bar: "bar",
	pie: "pie",
	scatter: "scatter",
	"no-data": "empty",
	"numeric-string": /finite number/,
	"mixed-types": /mixed series types/,
	"axis-bounds": /min must be less than max/,
	"bad-opacity": /opacity is invalid/,
	"extra-field": /tooltip is not supported/,
} as const;

it("手册图表示例走真实工具与共享校验器，涵盖四类图表、无数据与拒绝场景", async () => {
	const input = examples(manual("show-chart"));
	expect([...input.keys()].sort()).toEqual(Object.keys(chartCases).sort());
	const tool = makeShowChartTool();
	for (const [id, expected] of Object.entries(chartCases)) {
		const params = input.get(id) as Parameters<typeof tool.execute>[1];
		const result = tool.execute(id, params, undefined, undefined, {} as Parameters<typeof tool.execute>[4]);
		if (expected instanceof RegExp) await expect(result, id).rejects.toThrow(expected);
		else {
			const { content, details } = await result;
			expect(content, id).toEqual([{ type: "text", text: "Chart ready." }]);
			expect(details.chart, id).toMatchObject({ version: 1, palette: params.palette ?? "sky" });
			expect(chartHasData(details.chart), id).toBe(expected !== "empty");
			if (expected !== "empty") expect(details.chart.option.series[0]?.type, id).toBe(expected);
		}
	}
});

it("图表手册字段表、调色板与预算对齐生产共享定义", () => {
	const content = manual("show-chart");
	for (const [group, fields] of Object.entries(CHART_FIELDS)) {
		const key = `| \`${group}\` | `;
		const row = content.split("\n").find((line) => line.startsWith(key)) ?? "";
		const column = row.slice(key.length).split("|")[0] ?? "";
		expect([...column.matchAll(/`(\w+)`/g)].map(([, field]) => field).sort(), group).toEqual(
			[...fields].sort(),
		);
	}
	const palette = content.split("\n").find((line) => line.startsWith("- 调色板：")) ?? "";
	expect([...palette.matchAll(/`(\w+)`/g)].map(([, id]) => id)).toEqual([...CHART_PALETTE_IDS]);
	for (const [limit, cutoff] of Object.entries(CHART_LIMITS))
		expect(content, limit).toContain(`**${cutoff.toLocaleString("en-US")}**`);
});
