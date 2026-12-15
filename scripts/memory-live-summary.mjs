// Offline review. Do not include answers or trace paths in a shared report.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import {
	cases as flowCases,
	flowInput,
	flowMetrics,
	scoreFlow,
	sharedInput,
} from "./memory-flow-fixture.mjs";
import { cases, scoreRecall } from "./memory-large-fixture.mjs";

const study = process.argv[2];
assert(study && /^[a-z0-9-]+$/.test(study));
const base = join(process.cwd(), ".local/tmp/memory-live", study);
assert.equal(realpathSync(base), base);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const ledger = readdirSync(join(base, "ledger"))
	.filter((f) => f.endsWith(".json"))
	.map((f) => json(join(base, "ledger", f)));
const rows = [];
const largeSnapshots = new Set();
for (const id of readdirSync(base)
	.filter((name) => /^([TF]\d\d|S01|L\d{3}|control)$/.test(name))
	.sort()) {
	const snapshots = new Set();
	for (const name of readdirSync(join(base, id))) {
		const file = join(base, id, name, "result.json");
		if (!existsSync(file)) continue;
		const result = json(file);
		assert.equal(result.id, id);
		const { calls, tasks = [], frozen } = result;
		let recall;
		let flow;
		if (/^[FS]/.test(id)) {
			const [mode] = name.split("-");
			assert.match(name, /^(instant|digest|mixed|shared)-high-low-sync(?:-[a-z0-9]+)?$/);
			const item = flowCases.find((x) => x.id === id);
			const fixture = id === "S01" ? sharedInput() : flowInput(item, mode);
			assert.deepEqual(json(join(base, id, name, "case.json")), fixture);
			flow = flowMetrics(result);
			if (result.status) {
				const probes = result.phases.filter((p) => p.name === "recall");
				const expected = id === "S01" ? fixture.question : [{ id, mode }];
				assert.equal(probes.length, expected.length);
				assert.equal(result.sessionCount, fixture.input.length + probes.length);
				for (const [i, probe] of probes.entries()) {
					const test = expected[i];
					assert.equal(
						id === "S01" ? probe.hit : result.hit,
						scoreFlow(
							flowCases.find((x) => x.id === test.id),
							test.mode,
							probe.answer,
						),
					);
				}
			}
		}
		if (id.startsWith("L")) {
			const item = cases.find((x) => x.id === id);
			assert.equal(json(join(base, id, name, "case.json")).question, item.question);
			recall = scoreRecall(item, result);
			assert.match(result.history, /^[0-9a-f]{64}$/);
			largeSnapshots.add(result.history + frozen);
			assert.equal(largeSnapshots.size, 1);
		}
		if (["B", "C", "single", "natural"].includes(name.split("-")[0])) {
			assert.match(frozen, /^[0-9a-f]{64}$/);
			snapshots.add(frozen);
		}
		if (flow || /^(B|C|single|natural)-/.test(name)) {
			const [, main, keeper] = name.split("-");
			for (const call of calls) assert.equal(call.effort, call.keeper ? keeper : main);
		}
		if (/-sync(?:-[a-z0-9]+)?$/.test(name)) {
			assert.equal(result.requestLimit, null);
			assert.equal(result.blockedRequests.length, 0);
			if (result.ok && !flow)
				assert.deepEqual(
					calls.findLast((c) => !c.keeper)?.queryResults,
					tasks.map(() => "ok"),
				);
		}
		const total = (field) => calls.reduce((n, c) => n + (c.usage?.[field] ?? 0), 0);
		const keeper = calls.filter((c) => c.keeper);
		const completed = keeper.filter((c) => c.stop === "stop");
		const afterReturn = completed.some((k) =>
			calls.some((c) => !c.keeper && c.stop === "stop" && c.at >= k.at + k.ms && c.text?.trim()),
		);
		rows.push({
			id,
			name,
			ok: result.ok,
			recall,
			flow,
			ms: result.ms,
			calls: calls.length,
			keeper: keeper.length,
			requestLimit: result.requestLimit === undefined ? 24 : result.requestLimit,
			denied: result.blockedRequests?.length,
			thinking: calls.filter((c) => c.thinking).length,
			mainReasoningTokens: calls.reduce((n, c) => n + (c.keeper ? 0 : (c.reasoningTokens ?? 0)), 0),
			keeperReasoningTokens: keeper.reduce((n, c) => n + (c.reasoningTokens ?? 0), 0),
			truncated: calls.filter((c) => c.stop === "length").length,
			queries: tasks.filter((t) => t.kind === "query").length,
			afterReturn,
			blocked: result.violations.length,
			input: total("input"),
			output: total("output"),
			cache: total("cacheRead") + total("cacheWrite"),
			cny: calls.reduce((n, c) => n + (c.cny ?? 0), 0),
			tokens: total("input") + total("output") + total("cacheRead") + total("cacheWrite"),
		});
	}
	assert(snapshots.size <= 1, `Document versions differ for ${id}`);
}
const aggregate = (items) => {
	const sum = (key) => items.reduce((n, r) => n + Number(r[key]), 0);
	return {
		n: items.length,
		...Object.fromEntries(
			[
				"ok",
				"calls",
				"keeper",
				"thinking",
				"mainReasoningTokens",
				"keeperReasoningTokens",
				"truncated",
				"queries",
				"afterReturn",
				"blocked",
				"input",
				"output",
				"cache",
				"tokens",
				"ms",
				"cny",
			].map((k) => [k, sum(k)]),
		),
		untruncated: items.filter((r) => r.ok && r.truncated === 0).length,
		queried: items.filter((r) => r.queries > 0).length,
		repeated: items.filter((r) => r.queries > 1).length,
		cap: items.filter((r) => r.requestLimit !== null && r.calls >= r.requestLimit).length,
		failed: items.filter((r) => !r.ok).map((r) => r.id),
	};
};
const totals = (items) =>
	Object.fromEntries(
		[...new Set(items.map((r) => r.name))]
			.sort()
			.map((name) => [name, aggregate(items.filter((r) => r.name === name))]),
	);
function largeResults(items) {
	const groups = totals(items);
	for (const [name, stats] of Object.entries(groups)) {
		stats.byCategory = {};
		const subset = items.filter((r) => r.name === name);
		for (const category of new Set(subset.map((r) => r.recall.category))) {
			const trials = subset.filter((r) => r.recall.category === category);
			const count = (fn) => trials.filter(fn).length;
			stats.byCategory[category] = {
				n: trials.length,
				hit: count((r) => r.recall.hit),
				completeHit: count((r) => r.recall.hit && r.ok && !r.truncated),
				read: count((r) => r.recall.read),
				keeperFound: count((r) => r.recall.keeperFound),
				missed: trials.filter((r) => !r.recall.hit).map((r) => r.id),
			};
		}
	}
	return groups;
}
function flowResults(items) {
	const groups = totals(items);
	for (const [name, stats] of Object.entries(groups)) {
		const subset = items.filter((r) => r.name === name);
		stats.stages = Object.fromEntries(
			Object.keys(subset[0].flow).map((key) => [key, subset.reduce((sum, r) => sum + r.flow[key], 0)]),
		);
	}
	return groups;
}
const spent = ledger.reduce((n, entry) => n + entry.cny, 0);
const all = aggregate(rows);
console.log(
	JSON.stringify(
		{
			count: ledger.length,
			spent,
			reserved: ledger.filter((r) => r.reserved).length,
			unassigned: Number((spent - all.cny).toFixed(12)),
			all,
			totals: totals(rows),
			paired: totals(rows.filter((r) => r.id.startsWith("T"))),
			flows: flowResults(rows.filter((r) => r.flow)),
			large: largeResults(rows.filter((r) => r.id.startsWith("L"))),
			rows,
		},
		null,
		2,
	),
);
