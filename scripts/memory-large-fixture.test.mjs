import assert from "node:assert/strict";
import test from "node:test";
import { cases, corpus, scoreRecall } from "./memory-large-fixture.mjs";

test("the same archive supports both document lookup and exact citations", () => {
	const archive = corpus();
	assert.deepEqual(archive, corpus());
	const { documents, sessions } = archive;
	const sources = new Map(sessions.map((s) => [s.sid, s.messages]));
	const events = documents.filter(([path]) => path.startsWith("events/"));
	assert.equal(events.length, 300);
	for (const [path, text] of events) {
		const [, sid, entry] = text.match(/sessionId=(\S+) entryId=(\w+)/);
		const messages = sources.get(sid);
		assert.equal(messages.length, 10);
		const at = messages.findIndex((m) => m.id === entry);
		assert.equal(at, 6);
		assert.ok(text.includes(messages[at].text));
		assert.ok(
			path.includes(new Date(messages[at].timestamp).toISOString().slice(0, 10).replaceAll("-", "/")),
		);
	}
	const docs = JSON.stringify(documents);
	assert.equal(new Set(cases.map((c) => c.question)).size, 100);
	for (const item of cases.filter((c) => c.type.startsWith("source"))) {
		const code = item.expected.at(-1);
		assert.ok(!docs.includes(code));
		assert.equal(sessions.filter((s) => s.messages[4].text.includes(code)).length, 1);
	}
});
test("scoring respects field order and excludes citations and waiting receipts", () => {
	const score = (i, answer) => scoreRecall(cases[i], { answer, calls: [] }).hit;
	const [old, current] = cases[1].expected;
	assert.equal(score(1, `${old} 秒、${current} 秒`), true);
	assert.equal(score(1, `${current} 秒、${old} 秒`), false);
	assert.equal(score(1, `无法确认。\n依据：${old}秒，${current}秒`), false);
	assert.equal(score(7, "查询已受理。"), false);
	assert.equal(score(7, cases[7].expected[0]), true);
	assert.equal(score(9, cases[9].expected[0]), false);
});
