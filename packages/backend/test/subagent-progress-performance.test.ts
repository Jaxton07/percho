import type { AssistantMessage } from "@earendil-works/pi-ai";
import { type AgentSession, SessionManager } from "@earendil-works/pi-coding-agent";
import { UI_RESULT_CUSTOM_TYPE, type UiResult, uiResultEntries } from "@percho/shared";
import { expect, test } from "vitest";
import { SubagentGroup } from "../src/tools/subagent/group";

function fixture() {
	const manager = SessionManager.inMemory();
	manager.appendMessage({ role: "user", content: "delegate", timestamp: 1 });
	const source = manager.appendMessage({
		role: "assistant",
		content: [{ type: "toolCall", id: "root", name: "subagent", arguments: {} }],
		timestamp: 2,
	} as AssistantMessage);
	const append = (round: number, status: "running" | "done", report?: string) =>
		manager.appendCustomEntry(UI_RESULT_CUSTOM_TYPE, {
			version: 1,
			sourceEntryId: source,
			rootToolCallId: "root",
			toolCallId: "root",
			order: 0,
			timestamp: round + 2,
			payload: {
				kind: "subagent",
				runs: [
					{
						shortId: "A1",
						agent: "worker",
						parentSessionId: manager.getSessionId(),
						round,
						status,
						...(report ? { report } : {}),
					},
				],
			},
		} satisfies UiResult);
	const group = new SubagentGroup({} as ConstructorParameters<typeof SubagentGroup>[0]);
	const parent = { sessionId: manager.getSessionId(), sessionManager: manager } as AgentSession;
	return { manager, source, append, group, parent };
}

test("reading current delegation progress does not reinterpret old facts after initialization or a continuous append", () => {
	const { manager, append, group, parent } = fixture();
	const id = append(1, "done", "First report");
	const old = manager.getEntry(id) as { data: unknown };
	const value = old.data;
	let reads = 0;
	Object.defineProperty(old, "data", {
		get: () => {
			reads++;
			return value;
		},
	});
	expect(group.snapshot(parent)).toMatchObject([{ shortId: "A1", status: "done", report: "First report" }]);
	reads = 0;
	for (let i = 0; i < 10; i++) expect(group.snapshot(parent)[0].status).toBe("done");
	append(2, "done", "New round report");
	expect(group.snapshot(parent)).toMatchObject([{ shortId: "A1", round: 2, report: "New round report" }]);
	expect(reads).toBe(0);
});

test("current delegation facts remain identical to full branch interpretation across late rounds and same-size branch changes", () => {
	const { manager, source, append, group, parent } = fixture();
	const check = () => {
		const expected = uiResultEntries(manager.getBranch()).flatMap(({ data }) =>
			data.payload.kind === "subagent" ? data.payload.runs : [],
		);
		expect(group.snapshot(parent)).toEqual(expected);
	};
	const first = append(1, "done", "First report");
	check();
	append(2, "done", "Second report");
	check();
	append(1, "running");
	check();
	append(2, "running");
	check();
	append(2, "done", "Final report enrichment");
	check();
	manager.branch(source);
	append(3, "done", "Other branch");
	check();
	manager.branch(first);
	check();
	manager.resetLeaf();
	expect(group.snapshot(parent)).toEqual([]);
});

test("a new SDK instance cannot inherit another instance's current delegation facts", () => {
	const first = fixture();
	first.append(1, "done", "First instance");
	first.group.snapshot(first.parent);
	const second = fixture();
	second.append(2, "done", "Second instance");
	expect(first.group.snapshot(second.parent)).toMatchObject([{ report: "Second instance", round: 2 }]);
	expect(first.group.snapshot(first.parent)).toMatchObject([{ report: "First instance", round: 1 }]);
});

import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";

test("reloading the same SDK manager with identical entry IDs replaces the current facts", async () => {
	const { manager, append, group, parent } = fixture();
	append(1, "done", "Before reload");
	expect(group.snapshot(parent)[0].report).toBe("Before reload");
	const base = resolve("../../.local/tmp/subagent-projection-reload");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	try {
		const entries = structuredClone(manager.getEntries());
		for (const entry of entries) {
			if (entry.type === "custom" && entry.customType === UI_RESULT_CUSTOM_TYPE)
				(entry.data as UiResult).payload = {
					kind: "subagent",
					runs: [
						{
							agent: "worker",
							shortId: "A1",
							parentSessionId: parent.sessionId,
							status: "done",
							report: "After reload",
						},
					],
				};
		}
		const file = join(root, "session.jsonl");
		await writeFile(
			file,
			[manager.getHeader(), ...entries].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
		);
		manager.setSessionFile(file);
		expect(group.snapshot(parent)).toMatchObject([{ report: "After reload" }]);
	} finally {
		await rm(root, { recursive: true, force: true });
	}
});
