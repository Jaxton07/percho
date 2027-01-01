// Offline review. Do not include answers or trace paths in a shared report.
import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";

import {
	archivedOnDate,
	cases as flowCases,
	flowInput,
	flowMetrics,
	scoreFlow,
	sharedCases,
	sharedInput,
} from "./memory-flow-fixture.mjs";
import { cases, corpus, scoreRecall } from "./memory-large-fixture.mjs";

import { fileTurns, cases as ruleCases, scoreRule, topicCoverage } from "./memory-rule-fixture.mjs";

const study = process.argv[2];
assert(study && /^[a-z0-9-]+$/.test(study));
const base = join(process.cwd(), ".local/tmp/memory-live", study);
assert.equal(realpathSync(base), base);
const json = (file) => JSON.parse(readFileSync(file, "utf8"));
const ledger = readdirSync(join(base, "ledger"))
	.filter((f) => f.endsWith(".json"))
	.map((f) => json(join(base, "ledger", f)));
function sessionEntries(root, id) {
	const file = readdirSync(root, { recursive: true }).find((name) => name.endsWith(`_${id}.jsonl`));
	assert(file);
	const [header, ...entries] = lines(join(root, file));
	assert.equal(header.id, id);
	return entries;
}
const lines = (path) =>
	readFileSync(path, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
function keeperMessages(dir, kind, question) {
	const root = join(dir, "agent/memory-state");
	const tasks = json(join(root, "tasks.json")).tasks.filter((task) => {
		if (task.kind !== kind || task.status !== "done") return false;
		if (!question) return true;
		const { sessionId, entryId } = task.source;
		const entry = sessionEntries(join(dir, "agent/sessions"), sessionId).find(
			(entry) => entry.id === entryId,
		);
		const message = entry?.message;
		return (
			message?.role === "user" &&
			message.content.some((part) => part.type === "text" && part.text === question)
		);
	});
	return tasks
		.flatMap((t) => t.attempts)
		.flatMap((a) =>
			sessionEntries(join(root, "sessions"), a.sessionId).flatMap(({ message }) =>
				message ? [message] : [],
			),
		);
}

// A read during consolidation or a different question is not a source check.
function readTarget(dir, target, question) {
	return keeperMessages(dir, "query", question).some((message) => {
		if (message.role !== "toolResult" || message.toolName !== "session_read" || message.isError) return false;
		const page = JSON.parse(message.content[0].text);
		const match = page.messages?.find((m) => m.role === "user" && m.text === target);
		if (!match) return false;
		const entries = sessionEntries(join(dir, "agent/sessions"), page.sessionId);
		return entries.some(
			(e) => e.id === match.id && e.message?.role === "user" && e.message.content === target,
		);
	});
}

function documents(dir, paths) {
	const memory = join(dir, "project/memory");
	return paths.map((path) => {
		assert(!path.split("/").includes(".."));
		const file = join(memory, path);
		assert.equal(realpathSync(file), file);
		return [path, readFileSync(file, "utf8")];
	});
}

function auditBackfill(dir, fixture, files) {
	const root = join(dir, "agent/sessions");
	const sources = new Map();
	for (const file of readdirSync(root, { recursive: true }).filter((name) => name.endsWith(".jsonl"))) {
		const [header, ...entries] = lines(join(root, file));
		for (const { id, message } of entries) {
			if (message?.role === "user" && typeof message.content === "string")
				sources.set(message.content, { sid: header.id, id, timestamp: message.timestamp });
		}
	}
	const events = documents(
		dir,
		files.filter((f) => f.startsWith("events/")),
	);
	const dated = fixture.input.filter(({ text, timestamp }) => {
		const source = sources.get(text);
		assert.equal(source?.timestamp, timestamp);
		return archivedOnDate(source, events);
	});
	const checks = fixture.question.filter((q) => q.id === "F07" || q.id === "F11");
	const verified = checks.filter(({ id, question }) => {
		const item = flowCases.find((test) => test.id === id);
		const targets = item.retained ? [item.fact, item.update] : [item.update];
		return targets.every((text) => readTarget(dir, text, question));
	});
	return {
		dated: dated.length,
		expected: fixture.input.length,
		verified: verified.length,
		asked: checks.length,
	};
}

const rows = [];
const largeSnapshots = new Set();
const originals = corpus().sessions.flatMap((s) => s.messages.map((m) => m.text));
const ruleSnapshots = new Set();
function checkCorpus(snapshots, result) {
	assert.match(result.history, /^[0-9a-f]{64}$/);
	snapshots.add(result.history + result.frozen);
	assert.equal(snapshots.size, 1);
}
for (const id of readdirSync(base)
	.filter(
		(name) => /^([TF]\d\d|[LR]\d{3}|control)$/.test(name) || sharedCases.some((item) => item.id === name),
	)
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
		let archive;
		if (/^[FS]/.test(id)) {
			const [mode] = name.split("-");
			assert.match(name, /^(instant|digest|mixed|shared)-high-low-sync(?:-[a-z0-9]+)?$/);
			const item = flowCases.find((x) => x.id === id);
			const fixture = mode === "shared" ? sharedInput(id) : flowInput(item, mode);
			assert.deepEqual(json(join(base, id, name, "case.json")), fixture);
			flow = flowMetrics(result);
			if (result.status) {
				if (sharedCases.some((item) => item.id === id && item.backfill))
					archive = auditBackfill(join(base, id, name), fixture, result.files);
				const probes = result.phases.filter((p) => p.name === "recall");
				const expected = mode === "shared" ? fixture.question : [{ id, mode }];
				assert.equal(probes.length, expected.length);
				assert.equal(result.sessionCount, fixture.input.length + probes.length);
				for (const [i, probe] of probes.entries()) {
					const test = expected[i];
					assert.equal(
						mode === "shared" ? probe.hit : result.hit,
						scoreFlow(
							flowCases.find((x) => x.id === test.id),
							test.mode,
							probe.answer,
						),
					);
				}
			}
		}
		if (id.startsWith("R")) {
			const item = ruleCases.find((c) => c.id === id);
			const { input, question } = item;
			assert.deepEqual(json(join(base, id, name, "case.json")), { input, question });
			assert.match(name, /^(natural|digest)-high-low-sync(?:-[a-z0-9]+)?$/);
			recall = scoreRule(item, result.answer);
			if (item.verify && result.status) recall.read = readTarget(join(base, id, name), input.at(-1));
			if (name.startsWith("digest-")) {
				flow = flowMetrics(result);
				if (result.status) {
					const dir = join(base, id, name);
					const docs = documents(dir, result.files);
					const batchCalls = fileTurns(keeperMessages(dir, "consolidate"), join(dir, "project/memory"));
					Object.assign(flow, topicCoverage(docs, item.project, batchCalls));
					assert.equal(result.hit, recall.hit);
					assert.equal(result.sessionCount, input.length + 1);
				}
			} else {
				checkCorpus(ruleSnapshots, result);
			}
		}
		if (id.startsWith("L")) {
			const item = cases.find((x) => x.id === id);
			assert.equal(json(join(base, id, name, "case.json")).question, item.question);
			recall = scoreRecall(item, result);
			if (recall.category === "source") {
				const matches = originals.filter((text) => text.includes(item.expected.at(-1)));
				assert.equal(matches.length, 1);
				recall.targetRead = recall.read && readTarget(join(base, id, name), matches[0]);
			}
			checkCorpus(largeSnapshots, result);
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
			archive,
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
function recallResults(items) {
	const groups = totals(items);
	for (const [name, stats] of Object.entries(groups)) {
		stats.byCategory = {};
		const subset = items.filter((r) => r.name === name);
		const rules = subset[0].id.startsWith("R");
		if (rules) {
			const checks = subset.filter((r) => r.recall.verify);
			stats.twoLines = subset.filter((r) => r.recall.twoLines).length;
			stats.sourceChecks = {
				asked: checks.length,
				read: checks.filter((r) => r.recall.read).length,
				missed: checks.filter((r) => !r.recall.read).map((r) => r.id),
				otherQueries: subset.filter((r) => !r.recall.verify).reduce((sum, r) => sum + r.queries, 0),
			};
		}
		for (const category of new Set(subset.map((r) => r.recall.category))) {
			const trials = subset.filter((r) => r.recall.category === category);
			const count = (fn) => trials.filter(fn).length;
			stats.byCategory[category] = {
				n: trials.length,
				hit: count((r) => r.recall.hit),
				completeHit: count((r) => r.recall.hit && r.ok && !r.truncated),
				...(rules
					? {
							abstained: count((r) => r.recall.abstained),
							queries: trials.reduce((sum, r) => sum + r.queries, 0),
						}
					: {
							read: count((r) => r.recall.read),
							keeperFound: count((r) => r.recall.keeperFound),
							...(category === "source" ? { targetRead: count((r) => r.recall.targetRead) } : {}),
						}),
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
			large: recallResults(rows.filter((r) => r.id.startsWith("L"))),
			rules: recallResults(rows.filter((r) => r.id.startsWith("R"))),
			rows,
		},
		null,
		2,
	),
);
