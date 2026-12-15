import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join } from "node:path";
import { cases, scoreFlow, sharedCases } from "./memory-flow-fixture.mjs";

// Actual SDK chat + memory commands. Unsubmitted evidence is seeded as messages, never documents.
export async function runFlow({
	id,
	mode,
	agent,
	cwd,
	memory,
	model,
	input,
	question,
	calls,
	wait,
	documents,
	digest,
	installHistory,
	restart,
	result,
	backend,
}) {
	const shared = mode === "shared";
	const rules = id.startsWith("R") ? await import("./memory-rule-fixture.mjs") : null;
	const item = cases.find((x) => x.id === id);
	const previous = new Set();
	const phases = [];
	result.phases = phases;
	async function checkSessions() {
		const visible = await backend.listAllSessions();
		assert(
			visible.every(
				(s) => s.sessionFile && realpathSync(s.sessionFile).startsWith(`${join(agent, "sessions")}/`),
			),
		);
		for (const sid of previous) assert(visible.some((s) => s.sessionId === sid));
		return visible;
	}
	async function stage(name, action) {
		const start = calls.length;
		const before = new Set((await backend.getMemory()).tasks.map((t) => t.id));
		const at = Date.now();
		await action();
		await wait(
			async () =>
				(!["save", "recall"].includes(name) || calls.length > start) &&
				!backend.listActiveSessionRuntime().some((s) => s.streaming) &&
				!(await backend.getMemory()).tasks.some((t) => ["running", "queued"].includes(t.status)),
		);
		const tasks = (await backend.getMemory()).tasks.filter((t) => !before.has(t.id));
		const docs = documents(memory);
		const body = docs
			.filter(([path]) => path !== "AGENTS.md")
			.map(([, text]) => text)
			.join("\n");
		const phase = {
			name,
			ms: Date.now() - at,
			from: start,
			to: calls.length,
			hash: digest(docs),
			first: item && body.includes(item.first),
			second: item && body.includes(item.second),
			coverage: shared
				? cases.map((test) => [body.includes(test.first), body.includes(test.second)])
				: undefined,
			tasks: tasks.map((t) => ({
				kind: t.kind,
				status: t.status,
				total: t.total,
				completed: t.completed,
				outcome: t.outcome,
				changed: t.changed,
				commit: Boolean(t.commit),
				error: t.error,
			})),
			answer: calls.slice(start).findLast((c) => !c.keeper)?.text,
		};
		phases.push(phase);
		return phase;
	}
	async function chat(text) {
		const { sessionId } = await backend.createSession({ cwd, ...model });
		assert(!previous.has(sessionId));
		previous.add(sessionId);
		await backend.prompt(sessionId, text);
	}
	const cold = async () => {
		backend = await restart();
		assert.equal((await backend.getMemory()).directory, memory);
		await checkSessions();
	};
	assert.equal((await checkSessions()).length, 0);
	assert.equal(documents(memory).length, 3);
	const backfill = shared && sharedCases.find((item) => item.id === id).backfill;
	let saveCount = 0;
	if (shared && !backfill) saveCount = input.length - question.length;
	if (mode === "instant" || mode === "mixed") saveCount = 1;
	for (const text of input.slice(0, saveCount)) {
		await stage("save", () => chat(text));
		await checkSessions();
	}
	if (mode !== "instant") {
		const unsubmitted = input.slice(saveCount);
		const sessions = unsubmitted.map((source) => {
			const { text, timestamp } = backfill ? source : { text: source, timestamp: Date.now() - 1 };
			const sid = randomUUID();
			previous.add(sid);
			return {
				sid,
				messages: [text, "收到。"].map((text, index) => ({
					id: randomUUID().slice(0, 8),
					text,
					timestamp: timestamp + index,
				})),
			};
		});
		installHistory(sessions);
		await cold();
		const consolidate = async (expectedSessions) => {
			if (!backfill) return backend.memoryCommand({ action: "consolidate" });
			const preview = await backend.previewMemory("all");
			assert.equal(preview.count, expectedSessions);
			await backend.memoryCommand({ action: "backfill", preview });
		};
		const batch = await stage("consolidate", () => consolidate(sessions.length));
		assert.equal(batch.tasks.length, 1);
		if (batch.tasks[0].status === "done") {
			const repeat = await stage("repeat", () => consolidate(0));
			result.idempotent =
				repeat.hash === batch.hash &&
				repeat.tasks[0]?.status === "done" &&
				repeat.tasks[0]?.total === 0 &&
				repeat.to === repeat.from;
		}
	}
	const before = phases.at(-1).hash;
	await cold();
	assert.equal(digest(documents(memory)), before);
	const probes = shared ? question : [{ id, mode, question }];
	for (const entry of probes) {
		const probe = await stage("recall", () => chat(entry.question));
		await checkSessions();
		probe.id = entry.id;
		probe.hit = rules
			? rules.scoreRule(
					rules.cases.find((c) => c.id === entry.id),
					probe.answer,
				).hit
			: scoreFlow(
					cases.find((test) => test.id === entry.id),
					entry.mode,
					probe.answer,
				);
	}
	result.sessionCount = previous.size;
	result.answer = phases.at(-1).answer;
	result.hit = phases.filter((p) => p.name === "recall").every((p) => p.hit);
	result.stable = phases.filter((p) => p.name === "recall").every((p) => p.hash === before);
}
