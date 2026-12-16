import assert from "node:assert/strict";
import test from "node:test";
import {
	archivedOnDate,
	cases,
	flowInput,
	flowMetrics,
	scoreFlow,
	sharedInput,
} from "./memory-flow-fixture.mjs";

test("paired sources share a fact, keep answers out of the probe, and isolate the update", () => {
	assert.equal(cases.length, 12);
	assert.equal(new Set(cases.map((c) => c.project)).size, cases.length);
	for (const item of cases) {
		const instant = flowInput(item, "instant"),
			digest = flowInput(item, "digest"),
			mixed = flowInput(item, "mixed");
		assert.equal(instant.question, digest.question);
		assert(instant.input[0].includes(digest.input[0]));
		assert.equal(mixed.input[0], instant.input[0]);
		assert(mixed.input[1].includes(item.second));
		for (const prompt of [instant.question, mixed.question])
			for (const value of [item.first, item.second]) assert(!prompt.includes(value));
		assert(scoreFlow(item, "instant", item.first));
		assert(!scoreFlow(item, "mixed", item.first));
		assert(scoreFlow(item, "mixed", [item.second, item.retained].join(" ")));
	}
});
test("shared trial schedules three saves followed by one additional chat and probe per project", () => {
	const { input, question } = sharedInput();
	assert.equal(input.length, 15);
	assert.equal(question.length, 12);
	assert.equal(question.filter((q) => q.mode === "mixed").length, 3);
	assert.deepEqual(
		question.map((q) => q.id),
		cases.map((c) => c.id),
	);
	assert(input.slice(0, 3).every((s) => s.startsWith("请帮我记住")));
	for (const [i, q] of question.entries()) {
		const expected = cases[i];
		assert.equal(input[i + 3], q.mode === "mixed" ? expected.update : expected.fact);
		assert.equal(q.question, flowInput(expected, q.mode).question);
	}
});
test("dated evidence must include both source IDs on the right day alone", () => {
	const source = { sid: "session-123", id: "entry-42", timestamp: Date.parse("2026-10-31T18:15:00Z") };
	const right = ["events/2026/11/01.md", "session-123 entry-42"];
	const wrong = ["events/2026/10/31.md", right[1]];
	assert(archivedOnDate(source, [right]));
	assert(!archivedOnDate(source, [wrong]));
	assert(!archivedOnDate(source, [right, wrong]));
	assert(!archivedOnDate(source, [[right[0], "entry-42"]]));
});
test("shared backfill separates initial decisions from later changes across six local dates", () => {
	const { input, question } = sharedInput("S02");
	assert.equal(input.length, 24);
	assert.equal(question.length, 12);
	assert.equal(
		new Set(input.map((e) => new Date(e.timestamp + 8 * 3600000).toISOString().slice(0, 10))).size,
		6,
	);
	for (const [i, q] of question.entries()) {
		assert.equal(q.mode, "mixed");
		assert.equal(input[i].text, cases[i].fact);
		assert.equal(input[i + 12].text, cases[i].update);
		assert(input[i].timestamp < input[i + 12].timestamp);
		assert.equal(q.question, flowInput(cases[i], "mixed").question);
	}
});

test("strict scores reject a superseded answer and values only present in citations", () => {
	assert(!scoreFlow(cases[0], "instant", "无法确认。\n依据：运单号"));
	assert(!scoreFlow(cases[0], "mixed", "运单号，箱签号"));
	assert(!scoreFlow(cases[1], "mixed", "山岚来信，之前叫潮汐回廊"));
	assert(!scoreFlow(cases[2], "instant", "1137 秒"));
});
test("retrieval can succeed even when only half the consolidation messages were acknowledged", () => {
	const row = flowMetrics({
		group: "mixed",
		hit: true,
		stable: true,
		phases: [
			{ name: "save", tasks: [{ kind: "save", status: "done", outcome: "written" }] },
			{ name: "consolidate", tasks: [{ status: "failed", completed: 2, total: 4 }] },
			{ name: "recall" },
		],
	});
	assert.deepEqual(row, {
		saves: 1,
		written: 1,
		batches: 1,
		total: 4,
		confirmed: 2,
		completeBatches: 0,
		repeatClear: 0,
		probes: 1,
		hits: 1,
		stable: 1,
	});
});
