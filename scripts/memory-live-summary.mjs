// Offline review. Do not include answers or trace paths in a shared report.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

const study = process.argv[2];
assert(study && /^[a-z0-9-]+$/.test(study));
const base = join(process.cwd(), ".local/tmp/memory-live", study);
assert.equal(realpathSync(base), base);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const ledger = readdirSync(join(base, "ledger"))
	.filter((f) => f.endsWith(".json"))
	.map((f) => json(join(base, "ledger", f)));
const rows = [];
for (const id of readdirSync(base)
	.filter((name) => /^(T\d\d|control)$/.test(name))
	.sort()) {
	const snapshots = new Set();
	for (const name of readdirSync(join(base, id))) {
		const file = join(base, id, name, "result.json");
		if (!existsSync(file)) continue;
		const result = json(file);
		assert.equal(result.id, id);
		const { calls, tasks = [], frozen } = result;
		if (["B", "C", "single", "natural"].includes(name.split("-")[0])) {
			assert.match(frozen, /^[0-9a-f]{64}$/);
			snapshots.add(frozen);
		}
		if (/^(C|single|natural)-/.test(name)) {
			const [, main, keeper] = name.split("-");
			for (const call of calls) assert.equal(call.effort, call.keeper ? keeper : main);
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
			ms: result.ms,
			calls: calls.length,
			keeper: keeper.length,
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
		cap: items.filter((r) => r.calls >= 24).length,
		failed: items.filter((r) => !r.ok).map((r) => r.id),
	};
};
const totals = (items) =>
	Object.fromEntries(
		[...new Set(items.map((r) => r.name))]
			.sort()
			.map((name) => [name, aggregate(items.filter((r) => r.name === name))]),
	);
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
			paired: totals(rows.filter((r) => r.id !== "control")),
			rows,
		},
		null,
		2,
	),
);
