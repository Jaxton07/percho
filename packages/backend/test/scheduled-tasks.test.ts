import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import {
	getAgentDir,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { CHANNEL_TABLE, type ScheduleDraft } from "@percho/shared";
import { afterEach, assert, beforeEach, expect, test, vi } from "vitest";
import { createExecutionHandlers } from "../src/execution-handlers";
import { PiBackend } from "../src/pi-backend";
import { recordInstance } from "./helpers/record-instance";

const fake = vi.hoisted(() => ({ stream: vi.fn() }));
vi.mock("@earendil-works/pi-coding-agent", async (importOriginal) => {
	const sdk = await importOriginal<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...sdk,
		createAgentSession: async (options: Parameters<typeof sdk.createAgentSession>[0]) => {
			const result = await sdk.createAgentSession(options);
			result.session.agent.streamFunction = fake.stream;
			return result;
		},
	};
});

function reply(content: AssistantMessage["content"] = [{ type: "text", text: "CI failed" }]) {
	const stream = createAssistantMessageEventStream();
	const message: AssistantMessage = {
		role: "assistant",
		api: "openai-completions",
		provider: "fixture",
		model: "fast",
		timestamp: Date.now(),
		stopReason: content[0].type === "toolCall" ? "toolUse" : "stop",
		content,
		usage: {
			input: 1,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 2,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
	stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
	return stream;
}

let dir: string, cwd: string, backend: PiBackend, api: ReturnType<typeof createExecutionHandlers>;
let draft: ScheduleDraft & { settings: NonNullable<ScheduleDraft["settings"]> };
vi.setConfig({ testTimeout: 20000 });
const prior = process.env.PI_CODING_AGENT_DIR;
let fixedNow: number | undefined;
beforeEach(async ({ onTestFinished }) => {
	fixedNow = undefined;
	const realNow = Date.now;
	const clock = vi.spyOn(Date, "now").mockImplementation(() => fixedNow ?? realNow());
	onTestFinished(() => {
		clock.mockRestore();
	});
	dir = recordInstance();
	cwd = join(dir, "project");
	mkdirSync(cwd);
	const agent = join(dir, "agent");
	process.env.PI_CODING_AGENT_DIR = agent;
	expect(getAgentDir()).toBe(agent);
	expect(dirname(SessionManager.create(cwd).getSessionDir())).toBe(join(agent, "sessions"));
	mkdirSync(agent, { recursive: true });
	writeFileSync(
		join(agent, "models.json"),
		JSON.stringify({
			providers: {
				fixture: {
					api: "openai-completions",
					baseUrl: "https://example.invalid",
					apiKey: "test-only",
					models: [
						{ id: "fast", name: "Fast" },
						{ id: "other", name: "Other", reasoning: true },
					],
				},
			},
		}),
	);
	writeFileSync(
		join(agent, "settings.json"),
		JSON.stringify({
			cacheWarming: "off",
			channelWatchEnabled: false,
			defaultProvider: "fixture",
			defaultModel: "fast",
		}),
	);
	fake.stream.mockReset().mockImplementation(() => reply());
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	api = createExecutionHandlers(backend);
	draft = {
		prompt: "Check CI",
		cwd,
		mode: "dedicated",
		rule: { type: "daily", time: "09:00" },
		timeZone: "Asia/Shanghai",
		settings: { provider: "fixture", modelId: "fast", permission: "default" },
		notify: true,
	};
});
afterEach(async () => {
	await backend?.shutdown();
	if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prior;
	rmSync(dir, { recursive: true, force: true });
});

test("local execution API creates a morning brief without a chat; no scheduler is installed on remote hosts", async () => {
	CHANNEL_TABLE.scheduleCommand.validate({ command: { action: "save", draft } });
	expect(() => CHANNEL_TABLE.scheduleCommand.validate({ command: { action: "run" } })).toThrow();
	const { plans, runs } = await api.scheduleCommand({ command: { action: "save", draft } });
	expect(plans[0]).toMatchObject({ name: "Check CI", status: "active", nextAt: expect.any(Number) });
	expect(runs).toHaveLength(0);
	expect(await api.getLoadedSessions()).toHaveLength(0);
	const remote = new PiBackend({ validateWorkspace: true });
	try {
		await expect(
			createExecutionHandlers(remote).scheduleCommand({ command: { action: "save", draft } }),
		).rejects.toThrow(/unavailable/);
	} finally {
		await remote.shutdown();
	}
});

test("scheduled requests follow the environment Skill switch across dedicated runs", async () => {
	const folder = join(getAgentDir(), "skills", "scheduled-check");
	mkdirSync(folder, { recursive: true });
	writeFileSync(
		join(folder, "SKILL.md"),
		"---\nname: scheduled-check\ndescription: Scheduled switch sample\n---\n# Check\n",
	);
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const skillId = (await api.getLoadedResources({ sessionId })).skills.find(
		(skill) => skill.name === "scheduled-check",
	)?.id;
	assert(skillId);
	const {
		plans: [plan],
	} = await api.scheduleCommand({ command: { action: "save", draft } });
	const finished = vi.fn();
	backend.onScheduledRunFinished(finished);
	for (const enabled of [false, true]) {
		await api.setSkillEnabled({ sessionId, skillId, enabled });
		await api.scheduleCommand({ command: { action: "run", planId: plan.id } });
		await wait(() => expect(finished).toHaveBeenCalledTimes(enabled ? 2 : 1));
		const prompt = getCurrentSystemMessage(fake.stream.mock.calls.at(-1)?.[1].messages);
		expect(JSON.stringify(prompt).includes("Scheduled switch sample")).toBe(enabled);
	}
});

test("manual runs reuse the actual chat; a bad CI result is still a completed check", async () => {
	const {
		plans: [plan],
	} = await api.scheduleCommand({ command: { action: "save", draft } });
	const finished = vi.fn();
	backend.onScheduledRunFinished(finished);
	for (const count of [1, 2]) {
		await api.scheduleCommand({ command: { action: "run", planId: plan.id } });
		await vi.waitFor(() => expect(finished).toHaveBeenCalledTimes(count), { timeout: 5000 });
	}
	const { plans, runs } = await api.getSchedule();
	expect(plans[0].nextAt).toBe(plan.nextAt);
	expect(runs).toHaveLength(2);
	expect(runs[0].session).toEqual(runs[1].session);
	expect(runs[0].entryId).not.toBe(runs[1].entryId);
	for (const run of runs) {
		expect(run).toMatchObject({
			status: "done",
			trigger: "manual",
			entryId: expect.any(String),
			summary: "CI failed",
			session: { sessionId: expect.any(String) },
			settings: expect.objectContaining(draft.settings),
		});
		assert(run.session && run.entryId);
		const entry = SessionManager.open(run.session.sessionFile).getEntry(run.entryId);
		expect(entry).toMatchObject({
			type: "message",
			message: { role: "user", timestamp: run.messageTimestamp },
		});
	}
});

const wait = (check: () => unknown) => vi.waitFor(check, { timeout: 10000, interval: 25 });
const invoke = (name: string, args: Record<string, unknown>) =>
	fake.stream.mockImplementationOnce(() =>
		reply([{ type: "toolCall", name, id: `call-${fake.stream.mock.calls.length}`, arguments: args }]),
	);
const run = (planId: string) => api.scheduleCommand({ command: { action: "run", planId } });
async function create(mode: ScheduleDraft["mode"] = "dedicated") {
	const { plans } = await api.scheduleCommand({ command: { action: "save", draft: { ...draft, mode } } });
	const plan = plans.at(-1);
	assert(plan);
	return plan;
}

async function scheduleTool(sessionId: string, args: Record<string, unknown>) {
	const callId = `schedule-${fake.stream.mock.calls.length}`;
	fake.stream.mockImplementationOnce(() =>
		reply([{ type: "toolCall", name: "schedule", id: callId, arguments: args }]),
	);
	await api.prompt({ sessionId, text: "Check my schedules" });
	let result: { isError?: boolean; content: { text?: string }[] } | undefined;
	await wait(() => {
		result = fake.stream.mock.calls
			.at(-1)?.[1]
			.messages.find(
				(message: { role: string; toolCallId?: string }) =>
					message.role === "toolResult" && message.toolCallId === callId,
			);
		expect(result).toBeDefined();
	});
	await wait(() =>
		expect(backend.listActiveSessionRuntime().find((state) => state.sessionId === sessionId)?.streaming).toBe(
			false,
		),
	);
	assert(
		result && !result.isError && result.content[0]?.text,
		`Unexpected schedule result: ${JSON.stringify(result)}`,
	);
	return JSON.parse(result.content[0].text);
}

test("chat can query saved plans without exposing instructions in the list or changing any plan", async () => {
	const first = await create();
	await api.scheduleCommand({
		command: { action: "save", draft: { ...draft, name: "Other briefing", prompt: "Private instruction" } },
	});
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const before = await api.getSchedule();
	const listing = await scheduleTool(sessionId, {
		action: "list",
		project: "project",
		limit: 1,
		name: "check",
	});
	expect(listing).toMatchObject({
		status: "read",
		total: 1,
		items: [{ planId: first.id, name: "Check CI", status: "active", nextAt: first.nextAt }],
	});
	expect(listing.items[0]).not.toHaveProperty("prompt");
	expect(await scheduleTool(sessionId, { action: "get", planId: first.id })).toMatchObject({
		status: "read",
		plan: { planId: first.id, prompt: "Check CI" },
	});
	expect(await scheduleTool(sessionId, { action: "get", planId: "missing" })).toMatchObject({
		status: "error",
		code: "not_found",
	});
	expect(await scheduleTool(sessionId, { action: "list", status: "paused" })).toMatchObject({
		status: "read",
		items: [],
	});
	expect(await api.getSchedule()).toEqual(before);
	expect(await api.getLoadedSessions()).toHaveLength(1);
});

test("chat queries show the next trigger and latest run in each plan's own time zone", async () => {
	fixedNow = Date.parse("2030-03-10T05:00:00Z");
	const {
		plans: [newYork],
	} = await api.scheduleCommand({
		command: {
			action: "save",
			draft: { ...draft, rule: { type: "daily", time: "03:00" }, timeZone: "America/New_York" },
		},
	});
	const {
		plans: [, shanghai],
	} = await api.scheduleCommand({
		command: { action: "save", draft: { ...draft, rule: { type: "daily", time: "00:00" } } },
	});
	const {
		plans: [, , paused],
	} = await api.scheduleCommand({
		command: { action: "save", draft },
	});
	await api.scheduleCommand({ command: { action: "pause", planId: paused.id } });
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const finishRun = Promise.withResolvers<void>();
	fake.stream.mockImplementationOnce(async () => {
		await finishRun.promise;
		return reply();
	});
	try {
		await run(newYork.id);
		await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("running"));
		const running = await scheduleTool(sessionId, { action: "get", planId: newYork.id });
		expect(running.plan.latestRun).toMatchObject({ status: "running", endedAtLocal: null });
		expect(running.plan.latestRun).not.toHaveProperty("endedAt");
	} finally {
		fixedNow = Date.parse("2030-03-10T05:01:00Z");
		finishRun.resolve();
	}
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const result = await scheduleTool(sessionId, { action: "list" });
	const newYorkTimes = {
		planId: newYork.id,
		nextAt: Date.parse("2030-03-10T07:00:00Z"),
		nextAtLocal: "2030-03-10 03:00 (America/New_York)",
		latestRun: {
			dueAt: Date.parse("2030-03-10T05:00:00Z"),
			dueAtLocal: "2030-03-10 00:00 (America/New_York)",
			endedAt: Date.parse("2030-03-10T05:01:00Z"),
			endedAtLocal: "2030-03-10 00:01 (America/New_York)",
		},
	};
	expect(result).toMatchObject({
		status: "read",
		items: [
			newYorkTimes,
			{
				planId: shanghai.id,
				nextAt: Date.parse("2030-03-10T16:00:00Z"),
				nextAtLocal: "2030-03-11 00:00 (Asia/Shanghai)",
			},
			{ planId: paused.id, nextAt: null, nextAtLocal: null },
		],
	});
	expect(result.items[2]).not.toHaveProperty("latestRun");
	expect(await scheduleTool(sessionId, { action: "get", planId: newYork.id })).toMatchObject({
		status: "read",
		plan: newYorkTimes,
	});
});

test("chat changes stay pending until desktop confirmation and keep the original plan identity", async () => {
	fixedNow = Date.parse("2030-03-10T06:31:00Z");
	const plan = await create();
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const patch = {
		rule: { type: "daily", time: "01:30" },
		timeZone: "America/New_York",
		requireResult: true,
	};
	const preview = {
		previewNextAt: Date.parse("2030-03-11T05:30:00Z"),
		previewNextAtLocal: "2030-03-11 01:30 (America/New_York)",
	};
	const update = await scheduleTool(sessionId, { action: "update", planId: plan.id, patch });
	expect(update).toMatchObject({
		status: "pending_confirmation",
		planId: plan.id,
		proposalId: expect.any(String),
		...preview,
	});
	expect((await api.getSchedule()).plans).toEqual([plan]);
	const confirmed = await api.scheduleCommand({
		command: { action: "confirmChange", proposalId: update.proposalId },
	});
	expect(confirmed.plans).toEqual([
		expect.objectContaining({ id: plan.id, prompt: plan.prompt, rule: patch.rule, requireResult: true }),
	]);
	for (const [action, status] of [
		["pause", "paused"],
		["resume", "active"],
		["end", "ended"],
	]) {
		const change = await scheduleTool(sessionId, { action, planId: plan.id });
		expect(change).toMatchObject({ status: "pending_confirmation", planId: plan.id });
		if (action === "resume") {
			expect(change).toMatchObject(preview);
		} else {
			expect(change).not.toHaveProperty("previewNextAt");
			expect(change).not.toHaveProperty("previewNextAtLocal");
		}
		expect((await api.getSchedule()).plans[0]?.status).not.toBe(status);
		const result = await api.scheduleCommand({
			command: { action: "confirmChange", proposalId: change.proposalId },
		});
		expect(result.plans[0]?.status).toBe(status);
	}
});

test("a resume draft with no future occurrence keeps the preview null", async () => {
	fixedNow = Date.parse("2030-03-09T08:00:00Z");
	const {
		plans: [plan],
	} = await api.scheduleCommand({
		command: {
			action: "save",
			draft: { ...draft, rule: { type: "once", date: "2030-03-10", time: "09:00" } },
		},
	});
	await api.scheduleCommand({ command: { action: "pause", planId: plan.id } });
	fixedNow = Date.parse("2030-03-10T08:00:00Z");
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	expect(await scheduleTool(sessionId, { action: "resume", planId: plan.id })).toMatchObject({
		status: "pending_confirmation",
		previewNextAt: null,
		previewNextAtLocal: null,
	});
});

test("new drafts show ordered local previews across the spring DST gap", async () => {
	fixedNow = Date.parse("2030-03-09T08:00:00Z");
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const result = await scheduleTool(sessionId, {
		action: "create",
		prompt: "Daily brief",
		rule: { type: "daily", time: "02:30" },
		timeZone: "America/New_York",
	});
	expect(result).toMatchObject({
		status: "pending_confirmation",
		preview: [
			Date.parse("2030-03-11T06:30:00Z"),
			Date.parse("2030-03-12T06:30:00Z"),
			Date.parse("2030-03-13T06:30:00Z"),
		],
		previewLocal: [
			"2030-03-11 02:30 (America/New_York)",
			"2030-03-12 02:30 (America/New_York)",
			"2030-03-13 02:30 (America/New_York)",
		],
	});
});

test("chat cannot resume an ended plan and is guided to create a new one without changing anything", async () => {
	const plan = await create();
	await api.scheduleCommand({ command: { action: "end", planId: plan.id } });
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const before = await api.getSchedule();

	expect(await scheduleTool(sessionId, { action: "resume", planId: plan.id })).toMatchObject({
		status: "error",
		code: "state_conflict",
		planId: plan.id,
		planStatus: "ended",
		allowedStatuses: ["paused"],
		message: expect.stringMatching(/resume.*ended.*paused/i),
		next: expect.stringMatching(/create a new plan.*original configuration/i),
	});
	expect(await api.getSchedule()).toEqual(before);
});

test.each([
	{ action: "pause", planStatus: "paused", allowedStatuses: ["active"] },
	{ action: "resume", planStatus: "active", allowedStatuses: ["paused"] },
	{ action: "end", planStatus: "ended", allowedStatuses: ["active", "paused"] },
	{
		action: "update",
		planStatus: "ended",
		allowedStatuses: ["active", "paused"],
		patch: { name: "New name" },
	},
] as const)(
	"chat cannot $action a plan in state $planStatus",
	async ({ action, planStatus, allowedStatuses, ...fields }) => {
		const plan = await create();
		if (planStatus === "paused") await api.scheduleCommand({ command: { action: "pause", planId: plan.id } });
		if (planStatus === "ended") await api.scheduleCommand({ command: { action: "end", planId: plan.id } });
		const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
		const before = await api.getSchedule();

		expect(await scheduleTool(sessionId, { action, planId: plan.id, ...fields })).toMatchObject({
			status: "error",
			code: "state_conflict",
			planId: plan.id,
			planStatus,
			allowedStatuses,
			next: expect.any(String),
		});
		expect(await api.getSchedule()).toEqual(before);
	},
);

test("chat changes still treat deleted plans as not found", async () => {
	const plan = await create();
	await api.scheduleCommand({ command: { action: "delete", planId: plan.id } });
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });

	expect(await scheduleTool(sessionId, { action: "resume", planId: plan.id })).toMatchObject({
		status: "error",
		code: "not_found",
	});
});

test("a proposal is inert until confirmed, and even a fully trusted source cannot grant its own plan full access", async () => {
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	await api.setPermissionMode({ sessionId, mode: "fullAccess" });
	const result = await scheduleTool(sessionId, {
		action: "create",
		prompt: "Daily brief",
		rule: draft.rule,
		timeZone: draft.timeZone,
	});
	expect(result).toMatchObject({
		status: "pending_confirmation",
		proposalId: expect.any(String),
		preview: [expect.any(Number), expect.any(Number), expect.any(Number)],
	});
	expect(result).not.toHaveProperty("planId");
	const {
		proposals: [proposal],
		plans,
	} = await api.getSchedule();
	expect(plans).toHaveLength(0);
	assert(proposal);
	expect(proposal).toMatchObject({
		source: { sessionId },
		draft: { mode: "dedicated", cwd, prompt: "Daily brief" },
	});
	expect(proposal.draft.settings?.permission).not.toBe("fullAccess");
	const proposed = { ...proposal.draft, settings: draft.settings };
	const accepted = await api.scheduleCommand({
		command: { action: "save", draft: proposed, proposalId: proposal.id },
	});
	expect(accepted.proposals).toHaveLength(0);
	expect(accepted.plans).toHaveLength(1);
	expect(accepted.plans[0]?.target).toBeUndefined();
	await expect(
		api.scheduleCommand({ command: { action: "save", draft: proposed, proposalId: proposal.id } }),
	).rejects.toThrow();
});

test("busy dedicated chat consumes the original instruction with the new model, thinking level and permission", async () => {
	draft.settings.permission = "fullAccess";
	const plan = await create();
	const first = Promise.withResolvers<void>();
	fake.stream.mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	try {
		await run(plan.id);
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		const queued = await run(plan.id);
		expect(queued.runs.at(-1)?.status).toBe("queued");
		await api.scheduleCommand({
			command: {
				action: "save",
				planId: plan.id,
				draft: {
					...draft,
					prompt: "changed",
					settings: { provider: "fixture", modelId: "other", thinkingLevel: "high", permission: "default" },
				},
			},
		});
	} finally {
		first.resolve();
	}
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["done", "done"]),
	);
	const { runs } = await api.getSchedule();
	expect(runs[0]?.settings).toMatchObject({ modelId: "fast", permission: "fullAccess" });
	expect(runs[1]).toMatchObject({
		version: 1,
		settings: { modelId: "other", thinkingLevel: "high", permission: "default" },
	});
	expect(fake.stream.mock.calls[1]?.[0].id).toBe("other");
	const last = fake.stream.mock.calls[1]?.[1].messages.findLast((m: { role: string }) => m.role === "user");
	expect(last.content).toEqual([{ type: "text", text: "Check CI" }]);
});

test("two fresh chats can overlap; changing the first chat updates the next, not historical snapshots", async () => {
	const plan = await create("fresh");
	const first = Promise.withResolvers<void>();
	fake.stream.mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	try {
		await run(plan.id);
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		await run(plan.id);
		await wait(async () =>
			expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["running", "done"]),
		);
	} finally {
		first.resolve();
	}
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const {
		runs: [a, b],
	} = await api.getSchedule();
	assert(a?.session && b?.session);
	expect(a.session).not.toEqual(b.session);
	const sessionId = a.session.sessionId;
	await api.setModel({ sessionId, provider: "fixture", modelId: "other" });
	await api.setThinkingLevel({ sessionId, level: "high" });
	await api.setPermissionMode({ sessionId, mode: "fullAccess" });
	expect((await api.getSchedule()).plans[0]?.settings).toMatchObject({
		modelId: "other",
		thinkingLevel: "high",
		permission: "fullAccess",
	});
	expect(await api.getPermissionMode({ sessionId: b.session.sessionId })).toBe("fullAccess");
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[2]?.status).toBe("done"));
	const runs = (await api.getSchedule()).runs;
	expect(runs.map((r) => r.settings?.modelId)).toEqual(["fast", "fast", "other"]);
	expect(new Set(runs.map((r) => r.session?.sessionId)).size).toBe(3);
});

async function alarms() {
	const { sessionId, sessionFile } = await api.createSession({
		options: { cwd, provider: "fixture", modelId: "fast" },
	});
	fake.stream.mockImplementationOnce(() =>
		reply(
			["Review PR", "Prepare release summary"].map((prompt, i) => ({
				type: "toolCall" as const,
				name: "schedule",
				id: `alarm-${i}`,
				arguments: { action: "create", mode: "wake", prompt, stopCondition: "The fixture check passes" },
			})),
		),
	);
	await api.prompt({ sessionId, text: "In this chat schedule both PR checks and release summaries" });
	await wait(async () => expect((await api.getSchedule()).proposals).toHaveLength(2));
	const { proposals } = await api.getSchedule();
	for (const proposal of proposals) {
		await api.scheduleCommand({
			command: { action: "save", draft: proposal.draft, proposalId: proposal.id },
		});
	}
	const { plans } = await api.getSchedule();
	for (const plan of plans) {
		expect(plan.target).toEqual({ sessionId, sessionFile });
		expect(plan.settings).toBeUndefined();
	}
	await wait(() => expect(backend.listActiveSessionRuntime()[0]?.streaming).toBe(false));
	const [first, second] = plans;
	assert(first && second);
	return { sessionId, ids: [first.id, second.id] as const };
}

test("two alarms and a human follow-up share one answer without sharing end or failure attribution", async () => {
	const { sessionId, ids } = await alarms();
	const unrelated = await create();
	const first = Promise.withResolvers<void>();
	fake.stream.mockClear().mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	invoke("schedule", { action: "end", planId: unrelated.id });
	invoke("schedule", { action: "end", planId: ids[0] });
	invoke("report_schedule_failure", { planId: ids[0], reason: "Fixture A is missing" });
	try {
		await api.prompt({ sessionId, text: "Busy right now" });
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		await run(ids[0]);
		await api.prompt({ sessionId, text: "Human follow-up" });
		await run(ids[1]);
		await api.setModel({ sessionId, provider: "fixture", modelId: "other" });
	} finally {
		first.resolve();
	}
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["failed", "done"]),
	);
	const { plans, runs, proposals } = await api.getSchedule();
	expect(plans.map((p) => p.status)).toEqual(["ended", "active", "active"]);
	expect(runs[0]?.summary).toBe("Fixture A is missing");
	expect(runs[1]?.summary).not.toBe("Fixture A is missing");
	expect(proposals).toEqual([
		expect.objectContaining({ change: expect.objectContaining({ planId: unrelated.id }) }),
	]);
	expect(runs.map((r) => r.session?.sessionId)).toEqual([sessionId, sessionId]);
	expect(runs.map((r) => r.settings?.modelId)).toEqual(["other", "other"]);
	const users = fake.stream.mock.calls[1]?.[1].messages.filter((m: { role: string }) => m.role === "user");
	expect(users.slice(-3).map((m: { content: { text: string }[] }) => m.content[0]?.text)).toEqual([
		plans[0]?.prompt,
		"Human follow-up",
		plans[1]?.prompt,
	]);
});

test("stopping one shared response stops both runs without pausing either plan", async () => {
	const { sessionId, ids } = await alarms();
	const first = Promise.withResolvers<void>();
	fake.stream.mockClear().mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	fake.stream.mockImplementationOnce(async (_model, _context, options) => {
		if (!options.signal.aborted)
			await new Promise((resolve) => options.signal.addEventListener("abort", resolve, { once: true }));
		const stream = createAssistantMessageEventStream();
		const error = await reply().result();
		stream.push({
			type: "error",
			reason: "aborted",
			error: { ...error, content: [], stopReason: "aborted" },
		});
		return stream;
	});
	try {
		await api.prompt({ sessionId, text: "Start first" });
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		for (const id of ids) await run(id);
	} finally {
		first.resolve();
	}
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["running", "running"]),
	);
	await api.abort({ sessionId });
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["stopped", "stopped"]),
	);
	expect((await api.getSchedule()).plans.map((p) => p.status)).toEqual(["active", "active"]);
});

test("standard approvals hold a real out-of-project write; changing future permissions cannot answer it", async () => {
	const target = join(dir, "outside.txt");
	const plan = await create();
	invoke("write", { path: target, content: "after approval" });
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("approval"));
	const request = backend.getPendingPermissionRequests()[0];
	assert(request);
	expect(existsSync(target)).toBe(false);
	await api.setPermissionMode({ sessionId: request.sessionId, mode: "fullAccess" });
	expect(backend.getPendingPermissionRequests()).toHaveLength(1);
	expect(existsSync(target)).toBe(false);
	await api.respondPermission({ requestId: request.id, answer: "allow" });
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	expect(readFileSync(target, "utf8")).toBe("after approval");
	expect((await api.getSchedule()).runs[0]?.settings?.permission).toBe("default");
});

test("revoking project trust while queued blocks that message, without mistaking the first reply for its result", async () => {
	const plan = await create();
	const first = Promise.withResolvers<void>();
	fake.stream.mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	try {
		await run(plan.id);
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		await run(plan.id);
		new ProjectTrustStore(getAgentDir()).set(cwd, false);
	} finally {
		first.resolve();
	}
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((r) => r.status)).toEqual(["done", "failed"]),
	);
	expect(fake.stream).toHaveBeenCalledTimes(1);
	expect((await api.getSchedule()).plans[0]).toMatchObject({
		status: "paused",
		problem: expect.stringMatching(/trust/i),
	});
});

test("a dedicated schedule cannot acquire a second execution owner via a session goal", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).plans[0]?.target;
	assert(target);
	await expect(
		api.setSessionGoal({ sessionId: target.sessionId, action: "start", text: "Keep going" }),
	).rejects.toThrow("regular main session");
	expect(fake.stream).toHaveBeenCalledTimes(1);
});

test("unloading is reversible, archiving a dedicated target pauses it, and no fallback chat is created", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).plans[0]?.target;
	assert(target);
	await wait(async () =>
		expect(await api.closeSession({ sessionId: target.sessionId, intent: "gc" })).toEqual({ closed: true }),
	);
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[1]?.status).toBe("done"));
	expect((await api.getSchedule()).runs[1]?.session).toEqual(target);
	await wait(() => expect(backend.listActiveSessionRuntime()[0]?.streaming).toBe(false));
	await api.archiveSession({ ...target, expectedRevision: 0 });
	expect((await api.getSchedule()).plans[0]?.status).toBe("paused");
	await run(plan.id);
	expect((await api.getSchedule()).runs.at(-1)).toMatchObject({
		status: "failed",
		summary: "SCHEDULE:archived",
	});
	expect(fake.stream).toHaveBeenCalledTimes(2);
});

test("removing the editor's reasoning override restores the new-chat default, including on reuse", async () => {
	draft.settings = { provider: "fixture", modelId: "other", thinkingLevel: "high", permission: "default" };
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	await api.scheduleCommand({
		command: {
			action: "save",
			planId: plan.id,
			draft: { ...draft, settings: { ...draft.settings, thinkingLevel: undefined } },
		},
	});
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[1]?.status).toBe("done"));
	expect((await api.getSchedule()).runs.map((r) => r.settings?.thinkingLevel)).toEqual(["high", "medium"]);
});

test("restart uses transcript evidence for the exact earlier response, without replay or repeat notification", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const {
		runs: [record],
	} = await api.getSchedule();
	assert(record?.session);
	const sessionId = record.session.sessionId;
	fake.stream.mockImplementationOnce(() => reply([{ type: "text", text: "Later response" }]));
	await api.prompt({ sessionId, text: "manual question" });
	await wait(() => expect(backend.listActiveSessionRuntime()[0]?.streaming).toBe(false));
	await backend.shutdown();
	// Restore the last pre-settlement checkpoint, as if the process exited after the SDK append.
	const path = join(getAgentDir(), "scheduled-tasks.json");
	const checkpoint = JSON.parse(readFileSync(path, "utf8"));
	Object.assign(checkpoint.runs[0], { status: "running", summary: undefined, endedAt: undefined });
	writeFileSync(path, JSON.stringify(checkpoint));
	backend = new PiBackend({ projectTrust: false });
	const notify = vi.fn();
	backend.onScheduledRunFinished(notify);
	await backend.startSchedules();
	const { plans, runs } = await backend.getSchedule();
	expect(runs[0]).toMatchObject({
		id: record.id,
		status: "done",
		summary: "CI failed",
		entryId: record.entryId,
	});
	expect(plans[0]?.status).toBe("active");
	expect(backend.getLoadedSessions()).toHaveLength(0);
	expect(fake.stream).toHaveBeenCalledTimes(2);
	expect(notify).not.toHaveBeenCalled();
});

test("a cold wake-up displays the source's current settings without loading a chat, then uses them", async () => {
	const { sessionId, ids } = await alarms();
	await api.setModel({ sessionId, provider: "fixture", modelId: "other" });
	await api.setThinkingLevel({ sessionId, level: "high" });
	await api.setPermissionMode({ sessionId, mode: "fullAccess" });
	await backend.shutdown();
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	api = createExecutionHandlers(backend);
	const expected = { provider: "fixture", modelId: "other", thinkingLevel: "high", permission: "fullAccess" };
	const { plans } = await api.getSchedule();
	expect(plans.map((p) => p.currentSettings)).toEqual([expected, expected]);
	expect(await api.getLoadedSessions()).toHaveLength(0);
	await run(ids[0]);
	await wait(async () =>
		expect((await api.getSchedule()).runs[0]).toMatchObject({
			status: "done",
			settings: expected,
			session: { sessionId },
		}),
	);
});

test.each([
	{ oldModel: "missing", newModel: "other", result: "done", planStatus: "active" },
	{ oldModel: "fast", newModel: "missing", result: "failed", planStatus: "paused" },
])(
	"cold wake-up validates $newModel after its display previously read $oldModel",
	async ({ oldModel, newModel, result, planStatus }) => {
		const { sessionId, ids } = await alarms();
		const { plans } = await api.getSchedule();
		const target = plans[0]?.target;
		assert(target);
		await wait(async () =>
			expect(await api.closeSession({ sessionId, intent: "gc" })).toEqual({ closed: true }),
		);
		const source = SessionManager.open(target.sessionFile);
		source.appendModelChange("fixture", oldModel);
		const displays = await Promise.all([api.getSchedule(), api.getSchedule()]);
		for (const display of displays) {
			expect(display.plans.map((plan) => plan.currentSettings?.modelId)).toEqual([oldModel, oldModel]);
		}
		source.appendModelChange("fixture", newModel);
		expect(await api.getLoadedSessions()).toHaveLength(0);
		fake.stream.mockClear();
		await run(ids[0]);
		await wait(async () => expect((await api.getSchedule()).runs[0]).toMatchObject({ status: result }));
		const final = await api.getSchedule();
		expect(final.plans.find((plan) => plan.id === ids[0])?.status).toBe(planStatus);
		if (result === "done") {
			expect(final.runs[0]).toMatchObject({ session: { sessionId }, settings: { modelId: newModel } });
			expect(fake.stream).toHaveBeenCalled();
		} else {
			expect(fake.stream).not.toHaveBeenCalled();
		}
	},
);

test("an isolated admission failure doesn't disable future triggers", async () => {
	const plan = await create();
	const attempt = vi
		.spyOn(backend, "createSession")
		.mockRejectedValueOnce(new Error("Transient admission error"));
	try {
		await run(plan.id);
		await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("failed"));
		expect((await api.getSchedule()).plans[0]).toMatchObject({ status: "active", nextAt: plan.nextAt });
	} finally {
		attempt.mockRestore();
	}
});

test("a fresh result is searchable by its task name after plan deletion, until the user deletes that chat", async () => {
	draft.name = "Morning tools report";
	const plan = await create("fresh");
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).runs[0]?.session;
	assert(target);
	await wait(async () =>
		expect(await api.closeSession({ sessionId: target.sessionId, intent: "gc" })).toEqual({ closed: true }),
	);
	await api.scheduleCommand({ command: { action: "delete", planId: plan.id } });
	const search = async () => {
		await backend.getSessionCatalog().refresh();
		return (
			await api.querySessionCatalog({ query: { search: "Morning tools report", archived: false } })
		).sessions.map((s) => s.sessionId);
	};
	expect(await search()).toEqual([target.sessionId]);
	expect((await api.openSession({ filePath: target.sessionFile })).sessionId).toBe(target.sessionId);
	await api.deleteSession(target);
	expect(await search()).toEqual([]);
	expect((await api.verifySessionCatalog({ references: [target] }))[0]?.status).toBe("missing");
	expect((await api.getSchedule()).runs[0]?.status).toBe("done");
});

test("stopping a busy chat restores only human input, not a withdrawn scheduled message", async () => {
	const { sessionId, ids } = await alarms();
	const first = Promise.withResolvers<void>();
	fake.stream.mockClear().mockImplementationOnce(async () => {
		await first.promise;
		return reply();
	});
	try {
		await api.prompt({ sessionId, text: "Keep busy" });
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		await run(ids[0]);
		await api.prompt({ sessionId, text: "Human only" });
		const cleared = await api.clearQueue({ sessionId });
		expect(cleared.followUp).toEqual(["Human only"]);
		expect(cleared.followUpInputs).toHaveLength(1);
	} finally {
		first.resolve();
	}
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("stopped"));
});

test("a scheduled reply cut off at its output limit does not own the next human reply", async () => {
	const { sessionId, ids } = await alarms();
	const release = Promise.withResolvers<void>();
	const replies: [string | undefined, boolean][] = [];
	const finished = vi.fn();
	let settlements = 0;
	backend.onScheduledRunFinished(finished);
	backend.onEvent((id, event) => {
		if (id !== sessionId) return;
		if (event.type === "agent_settled") settlements++;
		if (event.type === "turn_end" && event.message.role === "assistant") {
			const text = event.message.content.find((part) => part.type === "text")?.text;
			replies.push([text, backend.isScheduledSessionRunning(id)]);
		}
	});
	fake.stream.mockClear().mockImplementationOnce(async (model) => {
		await release.promise;
		const message = await reply([{ type: "text", text: "Truncated check" }]).result();
		message.stopReason = "length";
		message.usage.output = model.maxTokens;
		message.usage.totalTokens = message.usage.input + message.usage.output;
		const stream = createAssistantMessageEventStream();
		stream.push({ type: "done", reason: "length", message });
		return stream;
	});
	fake.stream.mockImplementationOnce(() => reply([{ type: "text", text: "Independent human answer" }]));
	try {
		await run(ids[0]);
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
		await api.prompt({ sessionId, text: "Independent human question" });
	} finally {
		release.resolve();
	}
	await wait(() => expect(finished).toHaveBeenCalledTimes(1));
	expect((await api.getSchedule()).runs[0]).toMatchObject({
		status: "failed",
		summary: "SCHEDULE:outputLimit",
	});
	expect(settlements).toBe(1);
	// These are the ownership flags consumed by the ordinary chat notification observer.
	expect(replies).toEqual([
		["Truncated check", true],
		["Independent human answer", false],
	]);
});

test.each([
	{ action: "pause", planStatus: "paused" },
	{ action: "end", planStatus: "ended" },
] as const)(
	"self-ending reports a state conflict when the plan is $planStatus during the run",
	async ({ action, planStatus }) => {
		const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
		const { proposalId } = await scheduleTool(sessionId, {
			action: "create",
			prompt: "Review CI",
			stopCondition: "The fixture check passes",
		});
		const {
			proposals: [proposal],
		} = await api.getSchedule();
		const {
			plans: [{ id: planId }],
		} = await api.scheduleCommand({
			command: { action: "save", draft: { ...proposal.draft, settings: draft.settings }, proposalId },
		});
		const started = Promise.withResolvers<void>();
		const proceed = Promise.withResolvers<void>();
		fake.stream.mockClear().mockImplementationOnce(async () => {
			started.resolve();
			await proceed.promise;
			return reply([
				{ type: "toolCall", name: "schedule", id: "self-end", arguments: { action: "end", planId } },
			]);
		});
		let before: Awaited<ReturnType<typeof api.getSchedule>>;
		try {
			await run(planId);
			await started.promise;
			await wait(async () =>
				expect((await api.getSchedule()).runs[0]).toMatchObject({ planId, status: "running" }),
			);
			before = await api.scheduleCommand({ command: { action, planId } });
			expect(before.plans).toContainEqual(expect.objectContaining({ id: planId, status: planStatus }));
		} finally {
			proceed.resolve();
		}
		await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
		const result = fake.stream.mock.calls[1][1].messages.find(
			(m: { role: string }) => m.role === "toolResult",
		);
		expect(JSON.parse(result.content[0].text)).toMatchObject({
			status: "error",
			code: "state_conflict",
			planId,
			planStatus,
			allowedStatuses: ["active"],
			next: expect.stringMatching(/do not retry/i),
		});
		const { plans, proposals } = await api.getSchedule();
		expect({ plans, proposals }).toEqual({ plans: before.plans, proposals: before.proposals });
	},
);

test("a run cannot end a plan without a stop condition from a confirmed draft", async () => {
	const {
		plans: [plan],
	} = await api.scheduleCommand({
		command: { action: "save", draft: { ...draft, stopCondition: "Forged authorization" } },
	});
	expect(plan.stopCondition).toBeUndefined();
	invoke("schedule", { action: "end", planId: plan.id });
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const result = fake.stream.mock.calls[1][1].messages.find((m: { role: string }) => m.role === "toolResult");
	expect(JSON.parse(result.content[0].text)).toMatchObject({ status: "error", code: "auto_end_unavailable" });
	expect(await api.getSchedule()).toMatchObject({
		plans: [expect.objectContaining({ id: plan.id, status: "active" })],
		proposals: [],
	});
});

test("only the active scheduled request receives reporting instructions and its exact plan id", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const session = (await api.getSchedule()).runs[0]?.session;
	assert(session);
	const request = (index: number) =>
		JSON.stringify(
			fake.stream.mock.calls[index]?.[1].messages
				.filter((m: { role: string }) => m.role === "system")
				.map((m: { content: unknown }) => m.content),
		);
	expect(request(0)).toContain("report_schedule_failure");
	expect(request(0)).toContain(plan.id);
	expect(getCurrentTools(fake.stream.mock.calls[0][1].messages).map(({ name }) => name)).toContain(
		"report_schedule_failure",
	);
	expect(readFileSync(session.sessionFile, "utf8")).not.toContain("Scheduled run for planId");
	await api.prompt({ sessionId: session.sessionId, text: "Can you explain that?" });
	await wait(() => expect(fake.stream).toHaveBeenCalledTimes(2));
	expect(request(1)).not.toContain("report_schedule_failure");
	expect(getCurrentTools(fake.stream.mock.calls[1][1].messages).map(({ name }) => name)).not.toContain(
		"report_schedule_failure",
	);
});

test("a check that only replies about a missing file is not recorded as complete", async () => {
	const { sessionId } = await api.createSession({ options: { cwd, provider: "fixture", modelId: "fast" } });
	const result = await scheduleTool(sessionId, {
		action: "create",
		prompt: "文件不存在就报告本次检查无法完成。",
		requireResult: true,
		rule: { type: "interval", minutes: 10 },
	});
	expect(result).toMatchObject({ status: "pending_confirmation" });
	const before = await api.getSchedule();
	expect(before.plans).toEqual([]);
	const [proposal] = before.proposals;
	expect(proposal.draft.requireResult).toBe(true);
	const {
		plans: [plan],
	} = await api.scheduleCommand({
		command: {
			action: "save",
			proposalId: proposal.id,
			draft: { ...proposal.draft, settings: draft.settings },
		},
	});
	fake.stream.mockImplementationOnce(() => reply([{ type: "text", text: "文件不存在，本次检查无法完成。" }]));
	await run(plan.id);
	await wait(async () =>
		expect((await api.getSchedule()).runs[0]).toMatchObject({
			status: "unreported",
			summary: "文件不存在，本次检查无法完成。",
		}),
	);
	const { plans } = await api.getSchedule();
	expect(plans[0]).toMatchObject({ status: "active", nextAt: plan.nextAt });
});

test("a check can record that it finished with bad news, but only for its admitted run", async () => {
	const {
		plans: [plan],
	} = await api.scheduleCommand({ command: { action: "save", draft: { ...draft, requireResult: true } } });
	invoke("report_schedule_success", { planId: plan.id, runId: "not-this-run" });
	fake.stream.mockImplementationOnce(async () => {
		const {
			runs: [active],
		} = await api.getSchedule();
		return reply([
			{
				type: "toolCall",
				name: "report_schedule_success",
				id: "valid-success",
				arguments: { planId: plan.id, runId: active.id },
			},
		]);
	});
	fake.stream.mockImplementationOnce(() =>
		reply([{ type: "text", text: "CI is red, and I retrieved the status." }]),
	);
	await run(plan.id);
	await wait(async () =>
		expect((await api.getSchedule()).runs[0]).toMatchObject({
			status: "done",
			summary: "CI is red, and I retrieved the status.",
		}),
	);
	const [first, second] = fake.stream.mock.calls;
	expect(getCurrentTools(first[1].messages).map(({ name }) => name)).toContain("report_schedule_success");
	expect(second[1].messages).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				role: "toolResult",
				toolName: "report_schedule_success",
				isError: true,
			}),
		]),
	);
	const {
		runs: [finished],
	} = await api.getSchedule();
	assert(finished.session);
	await api.prompt({ sessionId: finished.session.sessionId, text: "What happened?" });
	await wait(() => expect(fake.stream).toHaveBeenCalledTimes(4));
	expect(getCurrentTools(fake.stream.mock.calls[3][1].messages).map(({ name }) => name)).not.toContain(
		"report_schedule_success",
	);
});

test.each([
	[false, false],
	[false, true],
	[true, true],
])(
	"an explicit failure is recorded (Code Mode only: %s; result required: %s)",
	async (only, requireResult) => {
		if (only) {
			await api.setCodemodeEnabled({ enabled: true });
			await api.setCodemodeOnly({ only: true });
		}
		const {
			plans: [plan],
		} = await api.scheduleCommand({ command: { action: "save", draft: { ...draft, requireResult } } });
		invoke("report_schedule_failure", { planId: plan.id, reason: "Unable to access CI" });
		fake.stream.mockImplementationOnce(() =>
			reply([{ type: "text", text: "No access to CI, please reconnect." }]),
		);
		await run(plan.id);
		await wait(async () =>
			expect((await api.getSchedule()).runs[0]).toMatchObject({
				status: "failed",
				summary: "Unable to access CI",
			}),
		);
		const { plans, runs } = await api.getSchedule();
		expect(plans[0]?.status).toBe("active");
		const runSession = runs[0]?.session;
		assert(runSession);
		const tools = (index: number) =>
			getCurrentTools(fake.stream.mock.calls[index]?.[1].messages).map(({ name }) => name);
		expect(tools(0)).toContain("report_schedule_failure");
		expect(tools(1)).toContain("report_schedule_failure");
		expect(tools(0).includes("report_schedule_success")).toBe(requireResult);
		if (only) expect(tools(0)).toContain("codemode");
		const persisted = readFileSync(runSession.sessionFile, "utf8");
		expect(persisted).toContain('"toolName":"report_schedule_failure"');
		await api.prompt({ sessionId: runSession.sessionId, text: "What happened?" });
		await wait(() => expect(fake.stream).toHaveBeenCalledTimes(3));
		expect(tools(2)).not.toContain("report_schedule_failure");
	},
);

test("recovery cannot use a sibling answer after the SDK withdrew this scheduled entry", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const record = (await api.getSchedule()).runs[0];
	assert(record?.session);
	await backend.shutdown();
	const path = join(getAgentDir(), "scheduled-tasks.json");
	const checkpoint = JSON.parse(readFileSync(path, "utf8"));
	Object.assign(checkpoint.runs[0], {
		status: "queued",
		summary: undefined,
		endedAt: undefined,
		startedAt: undefined,
		entryId: undefined,
	});
	writeFileSync(path, JSON.stringify(checkpoint));
	const transcript = record.session.sessionFile;
	const entries = readFileSync(transcript, "utf8")
		.trim()
		.split("\n")
		.map((line) => JSON.parse(line));
	const position = entries.findIndex((e) => e.parentId === record.entryId);
	expect(position).toBeGreaterThan(0);
	const edit = {
		type: "context_edit",
		targetId: record.entryId,
		parentId: record.entryId,
		replacement: null,
		id: "cafef00d",
		timestamp: new Date().toISOString(),
	};
	entries[position].parentId = edit.id;
	entries.splice(position, 0, edit);
	writeFileSync(transcript, `${entries.map((e) => JSON.stringify(e)).join("\n")}\n`);
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	const state = await backend.getSchedule();
	expect(state.runs[0]?.status).not.toBe("done");
	expect(fake.stream).toHaveBeenCalledTimes(1);
});

test("changing permission while an old result is unloaded revokes its grant even after plan deletion", async () => {
	const plan = await create("fresh");
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).runs[0]?.session;
	assert(target);
	await api.setPermissionMode({ sessionId: target.sessionId, mode: "fullAccess" });
	await wait(async () =>
		expect(await api.closeSession({ sessionId: target.sessionId, intent: "gc" })).toEqual({ closed: true }),
	);
	await api.scheduleCommand({
		command: { action: "save", planId: plan.id, draft: { ...draft, mode: "fresh" } },
	});
	await api.scheduleCommand({ command: { action: "delete", planId: plan.id } });
	await api.openSession({ filePath: target.sessionFile });
	expect(await api.getPermissionMode({ sessionId: target.sessionId })).toBe("default");
});

test.each([
	["session_start", "dedicated"],
	["before_agent_start", "dedicated"],
	["session_start", "fresh"],
	["before_agent_start", "fresh"],
] as const)("%s prompts are reachable before the first %s scheduled chat is on disk", async (event, mode) => {
	const extensions = join(getAgentDir(), "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(
		join(extensions, "startup.ts"),
		`export default function(pi) {
		pi.on("${event}", async (_e,ctx) => { await ctx.ui.confirm("Continue?", "Check changes") });
	}`,
	);
	const plan = await create(mode);
	const admission = run(plan.id);
	await wait(() => expect(backend.getPendingInteractions().dialogs).toHaveLength(1));
	const request = backend.getPendingInteractions().dialogs[0];
	assert(request);
	try {
		await vi.waitFor(
			async () => {
				const { plans, runs } = await api.getSchedule();
				expect(runs[0]?.status).toBe("approval");
				expect(runs[0]?.session).toMatchObject({ sessionId: request.sessionId, preparingRunId: runs[0]?.id });
				const session = runs[0]?.session;
				assert(session);
				expect(plans[0]?.target).toEqual(mode === "fresh" ? undefined : session);
				expect(existsSync(session.sessionFile)).toBe(false);
			},
			{ timeout: 2000 },
		);
		expect(fake.stream).not.toHaveBeenCalled();
	} finally {
		backend.respondExtensionDialog(request.id, { confirmed: true });
		await admission;
	}
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const { plans, runs } = await api.getSchedule();
	expect(runs[0]?.session?.preparingRunId).toBeUndefined();
	expect(runs[0]?.session?.sessionId).toBe(request.sessionId);
	expect(plans[0]?.target).toEqual(mode === "fresh" ? undefined : runs[0]?.session);
	expect(fake.stream).toHaveBeenCalledTimes(1);
});

test("a second manual trigger while the first is preparing keeps one real dedicated chat accessible", async () => {
	const extensions = join(getAgentDir(), "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(
		join(extensions, "startup.ts"),
		`export default function(pi) {
		let asked = false;
		pi.on("before_agent_start",async(_e,ctx)=>{
			if(!asked) {asked=true;await ctx.ui.confirm("Continue?","Check changes");}
		});
	}`,
	);
	const neverFinishEarly = Promise.withResolvers<void>();
	fake.stream.mockImplementationOnce(async () => {
		await neverFinishEarly.promise;
		return reply();
	});
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("approval"));
	const question = backend.getPendingInteractions().dialogs[0];
	assert(question);
	try {
		const queued = await run(plan.id);
		expect(queued.runs.map((item) => item.session?.sessionId)).toEqual([
			question.sessionId,
			question.sessionId,
		]);
		backend.respondExtensionDialog(question.id, { confirmed: true });
		await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("running"));
		const { plans, runs } = await api.getSchedule();
		expect(plans[0]?.target).toEqual(runs[0]?.session);
		expect(runs[1]?.session).toEqual(runs[0]?.session);
	} finally {
		neverFinishEarly.resolve();
	}
	await wait(async () =>
		expect((await api.getSchedule()).runs.map((item) => item.status)).toEqual(["done", "done"]),
	);
});

test("a pre-request extension dialog belongs to the pending run; revoked trust wins before consumption", async () => {
	const extensions = join(getAgentDir(), "extensions");
	mkdirSync(extensions, { recursive: true });
	writeFileSync(
		join(extensions, "startup.ts"),
		`export default function(pi) {
		pi.on("before_agent_start",async(_e,ctx)=>{await ctx.ui.confirm("Continue?","Check changes")});
	}`,
	);
	const requests: string[] = [];
	backend.onExtensionDialogRequest((req) => requests.push(req.id));
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("approval"));
	expect(requests).toHaveLength(1);
	expect((await api.getSchedule()).runs[0]?.startedAt).toBeUndefined();
	new ProjectTrustStore(getAgentDir()).set(cwd, false);
	assert(requests[0]);
	backend.respondExtensionDialog(requests[0], { confirmed: true });
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("failed"));
	expect((await api.getSchedule()).plans[0]?.status).toBe("paused");
	expect(fake.stream).not.toHaveBeenCalled();
	// No message was published. A planned file name must not become a permanently missing target.
	expect((await api.getSchedule()).plans[0]?.target).toBeUndefined();
	new ProjectTrustStore(getAgentDir()).set(cwd, true);
	await api.scheduleCommand({ command: { action: "resume", planId: plan.id } });
	await run(plan.id);
	await wait(() => expect(requests).toHaveLength(2));
	assert(requests[1]);
	backend.respondExtensionDialog(requests[1], { confirmed: true });
	await wait(async () => expect((await api.getSchedule()).runs[1]?.status).toBe("done"));
	expect(fake.stream).toHaveBeenCalledTimes(1);
});

test("a crash between plan downgrade and grant cleanup cannot restore full access when detaching a result", async () => {
	const plan = await create("fresh");
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).runs[0]?.session;
	assert(target);
	await api.setPermissionMode({ sessionId: target.sessionId, mode: "fullAccess" });
	await backend.shutdown();

	// Crash fixture: the plan was durably downgraded but the old chat's controls still hold its grant.
	const file = join(getAgentDir(), "scheduled-tasks.json");
	const saved = JSON.parse(readFileSync(file, "utf8"));
	saved.plans[0].settings.permission = "default";
	saved.plans[0].version++;
	writeFileSync(file, JSON.stringify(saved));
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	api = createExecutionHandlers(backend);
	await api.scheduleCommand({ command: { action: "delete", planId: plan.id } });
	await backend.shutdown();
	backend = new PiBackend({ projectTrust: false });
	await backend.startSchedules();
	api = createExecutionHandlers(backend);
	await api.openSession({ filePath: target.sessionFile });
	expect(await api.getPermissionMode({ sessionId: target.sessionId })).toBe("default");

	// Once detached, the chat can still receive an explicit independent grant.
	await api.setPermissionMode({ sessionId: target.sessionId, mode: "fullAccess" });
	expect(await api.getPermissionMode({ sessionId: target.sessionId })).toBe("fullAccess");
});

test("editing task permission revokes the old chat's durable full-access grant even after plan deletion", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).runs[0]?.session;
	assert(target);
	await api.setPermissionMode({ sessionId: target.sessionId, mode: "fullAccess" });
	expect((await api.getSchedule()).plans[0]?.settings?.permission).toBe("fullAccess");
	await api.scheduleCommand({ command: { action: "save", planId: plan.id, draft } });
	await api.scheduleCommand({ command: { action: "delete", planId: plan.id } });
	await wait(async () =>
		expect(await api.closeSession({ sessionId: target.sessionId, intent: "gc" })).toEqual({ closed: true }),
	);
	await api.openSession({ filePath: target.sessionFile });
	expect(await api.getPermissionMode({ sessionId: target.sessionId })).toBe("default");
});

test("a delayed full-access sync cannot restore a grant the user has since revoked", async () => {
	const plan = await create();
	await run(plan.id);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).toBe("done"));
	const target = (await api.getSchedule()).runs[0]?.session;
	assert(target);
	const entered = Promise.withResolvers<void>(),
		release = Promise.withResolvers<void>();
	await api.setPermissionMode({ sessionId: target.sessionId, mode: "fullAccess" });
	const original = ModelRuntime.prototype.checkAuth;
	const auth = vi.spyOn(ModelRuntime.prototype, "checkAuth").mockImplementationOnce(async function (
		this: ModelRuntime,
		...args
	) {
		entered.resolve();
		await release.promise;
		return original.apply(this, args);
	});
	const opening = api.openSession({ filePath: target.sessionFile });
	try {
		await entered.promise;
		await api.setPermissionMode({ sessionId: target.sessionId, mode: "default" });
	} finally {
		release.resolve();
		auth.mockRestore();
	}
	await opening;
	expect(await api.getPermissionMode({ sessionId: target.sessionId })).toBe("default");
});

test("an unloaded chat keeps the human stop fence; an alarm cannot count as a manual resume", async () => {
	const { sessionId, ids } = await alarms();
	const target = (await api.getSchedule()).plans[0]?.target;
	assert(target);
	await api.abort({ sessionId });
	await wait(async () =>
		expect(await api.closeSession({ sessionId, intent: "gc" })).toEqual({ closed: true }),
	);
	fake.stream.mockClear();
	await run(ids[0]);
	await wait(async () => expect((await api.getSchedule()).runs[0]?.status).not.toBe("queued"));
	expect(fake.stream).not.toHaveBeenCalled();
	expect((await api.getSchedule()).plans[0]?.status).toBe("active");
	await api.openSession({ filePath: target.sessionFile });
	await api.prompt({ sessionId, text: "Resume by hand" });
	await wait(() => expect(fake.stream).toHaveBeenCalledTimes(1));
	await run(ids[1]);
	await wait(async () => expect((await api.getSchedule()).runs[1]?.status).toBe("done"));
});
