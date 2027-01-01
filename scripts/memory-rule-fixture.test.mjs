import assert from "node:assert/strict";
import test from "node:test";
import { cases, corpus, fileTurns, scoreRule, topicCoverage } from "./memory-rule-fixture.mjs";

test("current values come from the conclusion, never the history or a hedge", () => {
	const direct = cases[0];
	assert.equal(direct.expected, "运单号");
	assert(!scoreRule(direct, "运单号").twoLines);
	assert(scoreRule(direct, "运单号\n\n依据是默认规则").twoLines);
	assert(scoreRule(direct, "**运单号**\n海外仓单独改用箱签号。").hit);
	for (const answer of [
		"无法确定\n以前用运单号",
		"不确定是否用运单号",
		"箱签号\n默认是运单号",
		"运单号或箱签号",
		"",
	])
		assert(!scoreRule(direct, answer).hit);
	assert(scoreRule(cases[4], "无法确定。\n两个版本冲突。").hit);
	assert(!scoreRule(cases[4], "运单号\n仍有冲突").hit);
});
test("a correct event alone cannot stand in for an indexed topic with supporting evidence", () => {
	const event = ["events/day.md", "海棠东区"],
		index = ["INDEX.md", "[海棠东区](topics/a.md)"],
		topic = ["topics/a.md", "海棠东区 [证据](../events/day.md#one)"];
	assert.deepEqual(topicCoverage([index, event], "海棠东区"), {
		topic: false,
		linkedTopic: false,
		reopened: false,
	});
	assert.deepEqual(topicCoverage([index, topic], "海棠东区"), {
		topic: true,
		linkedTopic: false,
		reopened: false,
	});
	assert(topicCoverage([index, event, topic], "海棠东区").linkedTopic);
});
test("only successful file tool results count, including @ paths and repeated tool IDs", () => {
	const request = (path) => ({
		role: "assistant",
		content: [{ type: "toolCall", id: "a", name: "read", arguments: { path } }],
	});
	const result = { role: "toolResult", toolCallId: "a", toolName: "read", isError: false };
	const turns = fileTurns(
		[
			request("@topics/a.md"),
			result,
			request(["topics/a.md"]),
			result,
			request("topics/b.md"),
			{ ...result, isError: true },
			request("topics/c.md"),
		],
		"/memory",
	);
	assert.deepEqual(
		turns.flatMap((t) => t.tools),
		[{ name: "read", path: "topics/a.md" }],
	);
});
test("topic rereads count only a later call on the same document after the last edit", () => {
	const docs = [["topics/a.md", "海棠东区"]];
	const write = { name: "write", path: "topics/a.md" };
	const read = { name: "read", path: "./topics/a.md" };
	const check = (...turns) =>
		topicCoverage(
			docs,
			"海棠东区",
			turns.map((tools) => ({ tools })),
		).reopened;
	assert(check([write], [read]));
	assert(!check([write, read]));
	assert(!check([write], [read], [{ ...write, name: "edit" }]));
	assert(!check([write], [{ ...read, path: "INDEX.md" }]));
});

test("six decisions each cover ten distinct projects and two source checks", () => {
	assert.equal(cases.length, 60);
	assert.equal(new Set(cases.map((c) => c.project)).size, 60);
	const { documents, sessions } = corpus();
	assert.equal(new Set(sessions.map((s) => s.sid)).size, sessions.length);
	for (const category of ["inherit", "exception", "changes", "revoke", "conflict", "unknown"]) {
		const items = cases.filter((c) => c.category === category);
		assert.equal(items.length, 10);
		assert.equal(items.filter((c) => c.verify).length, 2);
		for (const c of items) {
			assert.equal(c.expected === "无法确定", ["conflict", "unknown"].includes(category));
			if (c.expected !== "无法确定") assert(!c.question.includes(c.expected));
			const text = documents.find(([p]) => p === `projects/${c.project}.md`)[1];
			for (const statement of c.input) {
				const source = sessions.find((s) => s.messages[0].text === statement);
				assert(text.includes(statement));
				assert(text.includes(`sessionId=${source.sid} entryId=${source.messages[0].id}`));
			}
		}
	}
});
