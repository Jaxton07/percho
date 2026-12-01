import assert from "node:assert/strict";
import { test } from "node:test";
import { subagentHistory } from "./subagent-fixture.mjs";

test("long-history fixture has authenticated calls, stable task identities and the requested progress density", () => {
	const entries = subagentHistory("/private/synthetic-project", 3500).trim().split("\n").map(JSON.parse);
	const snapshots = entries.filter((e) => e.customType === "percho-ui-result");
	assert.equal(snapshots.length, 3500);
	assert.equal(entries.filter((e) => e.type === "message").length, 450);
	const byId = new Map(entries.map((e) => [e.id, e]));
	for (const entry of entries.slice(1)) if (entry.parentId) assert(byId.has(entry.parentId));
	const identities = new Set();
	for (const { data } of snapshots) {
		const source = byId.get(data.sourceEntryId);
		assert(source.message.content.some((b) => b.type === "toolCall" && b.id === data.rootToolCallId));
		assert(data.toolCallId.startsWith(`${data.rootToolCallId}/`));
		assert.equal(data.payload.runs[0].parentSessionId, entries[0].id);
		identities.add(data.payload.runs[0].shortId);
	}
	assert.equal(identities.size, 30);
	assert.equal(
		subagentHistory("/private/synthetic-project", 3500),
		subagentHistory("/private/synthetic-project", 3500),
	);
});
