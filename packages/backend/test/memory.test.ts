import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	getCurrentSystemMessage,
	getCurrentTools,
} from "@earendil-works/pi-ai";
import { getAgentDir, SessionManager } from "@earendil-works/pi-coding-agent";

import { afterEach, beforeEach, expect, test, vi } from "vitest";

import { PiBackend } from "../src/pi-backend";
import { scheduleInstance } from "./helpers/schedule-instance";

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

let dir: string, cwd: string, backend: PiBackend;

vi.setConfig({ testTimeout: 20000 });
const prior = process.env.PI_CODING_AGENT_DIR;
beforeEach(async () => {
	dir = scheduleInstance();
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
	await backend.startMemory();
});
afterEach(async () => {
	await backend?.shutdown();
	if (prior === undefined) delete process.env.PI_CODING_AGENT_DIR;
	else process.env.PI_CODING_AGENT_DIR = prior;
	rmSync(dir, { recursive: true, force: true });
});

const command = (action: "enable" | "disable" | "consolidate") => backend.memoryCommand({ action });
test("opt-in creates a private repository and respects edits across disable and restart", async () => {
	const initial = await backend.getMemory();
	expect(initial.settings.enabled).toBe(false);
	expect(existsSync(initial.directory)).toBe(false);
	const { directory } = await command("enable");
	expect(directory).toBe(join(dir, "agent", "memory"));
	expect(readFileSync(join(directory, "AGENTS.md"), "utf8")).toContain("CORE.md");
	writeFileSync(join(directory, "CORE.md"), "手工偏好");
	await command("disable");
	await backend.shutdown();
	backend = new PiBackend({ projectTrust: false });
	await backend.startMemory();
	expect((await backend.getMemory()).settings.enabled).toBe(false);
	await command("enable");
	expect(readFileSync(join(directory, "CORE.md"), "utf8")).toBe("手工偏好");
	expect(fake.stream).not.toHaveBeenCalled();
});

async function chat() {
	const { sessionId } = await backend.createSession({ cwd, provider: "fixture", modelId: "fast" });
	return async (text: string) => {
		await backend.prompt(sessionId, text);
		await vi.waitFor(() =>
			expect(
				backend.listActiveSessionRuntime().find((e) => e.sessionId === sessionId)?.streaming,
			).toBeFalsy(),
		);
		const context: Context = fake.stream.mock.calls.at(-1)?.[1];
		return {
			tools: getCurrentTools(context.messages).map((tool) => tool.name),
			systemPrompt: JSON.stringify(getCurrentSystemMessage(context.messages)),
		};
	};
}
test("an open local chat refreshes core and tool access only while enabled", async () => {
	const send = await chat();
	const tools = (ctx: { tools: string[] }) => ctx.tools;
	expect(tools(await send("before"))).not.toContain("memory_save");
	const { directory } = await command("enable");
	writeFileSync(join(directory, "CORE.md"), "prefer visible options");
	const enabled = await send("design");
	expect(enabled.systemPrompt).toContain("prefer visible options");
	expect(tools(enabled)).toContain("memory_save");
	writeFileSync(join(directory, "CORE.md"), "new rule");
	expect((await send("refresh")).systemPrompt).toContain("new rule");
	await command("disable");
	const after = await send("after");
	expect(after.systemPrompt).not.toContain("new rule");
	expect(tools(after)).not.toContain("memory_query");
});

test("save is accepted from a real chat, writes in a separate session and does not wake the chat", async () => {
	const { directory } = await command("enable");
	writeFileSync(join(directory, "note.md"), "手改");
	const send = await chat();
	const requests: Context[] = [];
	fake.stream.mockImplementation((_model, ctx: Context) => {
		const keeper = getCurrentTools(ctx.messages).some((t) => t.name === "session_read");
		if (keeper) requests.push(ctx);
		const tool = keeper ? "write" : "memory_save";
		if (ctx.messages.some((m) => m.role === "toolResult")) return reply([{ type: "text", text: "done" }]);
		return reply([
			{
				type: "toolCall",
				name: tool,
				id: "save-test",
				arguments: keeper ? { path: "CORE.md", content: "显示常用设置" } : { content: "显示常用设置" },
			},
		]);
	});
	await send("记住常用设置");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0]?.status).toBe("done"), {
		timeout: 4000,
	});
	const task = (await backend.getMemory()).tasks[0];
	expect(task.source?.cwd).toBe(cwd);
	expect(task.attempts[0].sessionId).not.toBe(task.source?.sessionId);
	expect(readFileSync(join(directory, "CORE.md"), "utf8")).toBe("显示常用设置");
	expect(getCurrentTools(requests[0].messages).map((t) => t.name)).not.toContain("bash");
	expect(fake.stream.mock.calls.length - requests.length).toBe(2);
	expect(task.changed).toContain("CORE.md");
	expect(task.commit).toBeTruthy();
	const log = execFileSync("git", ["log", "--format=%s"], { cwd: directory, encoding: "utf8" });
	expect(log).toContain(task.id);
	expect(log).toContain("User edits");
	const logEntries = await backend.memoryLog(task.attempts[0].sessionId);
	expect(logEntries.some((line) => line.role === "tool")).toBe(true);
});

test("deep research is read-only and returns exactly once to the requesting session", async () => {
	await command("enable");
	const send = await chat();
	const outputs: Context[] = [];
	fake.stream.mockImplementation((_model, ctx: Context) => {
		const names = getCurrentTools(ctx.messages).map((t) => t.name);
		if (names.includes("session_read")) {
			outputs.push(ctx);
			return reply([{ type: "text", text: "Evidence E09" }]);
		}
		if (ctx.messages.some((m) => m.role === "toolResult")) return reply([{ type: "text", text: "thanks" }]);
		return reply([
			{ type: "toolCall", name: "memory_query", id: "ask-1", arguments: { content: "history?" } },
		]);
	});
	await send("history?");
	await vi.waitFor(
		() =>
			expect(
				fake.stream.mock.calls.some(([, ctx]) => JSON.stringify(ctx.messages).includes("Evidence E09")),
			).toBe(true),
		{ timeout: 3000 },
	);
	expect(getCurrentTools(outputs[0].messages).map((t) => t.name)).not.toContain("write");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].delivered).toBe(true));
});

test("preview is local, daily windows skip disabled time and completed history is not reprocessed", async () => {
	const send = await chat();
	await send("before");
	await command("enable");
	const before = fake.stream.mock.calls.length;
	const preview = await backend.previewMemory(7);
	expect(preview.count).toBe(1);
	expect(fake.stream.mock.calls.length).toBe(before);
	await command("consolidate");
	const wait = async (index: number) =>
		vi.waitFor(async () => expect((await backend.getMemory()).tasks[index]?.status).toBe("done"), {
			timeout: 5000,
		});
	await wait(0);
	expect((await backend.getMemory()).tasks[0].total).toBe(0);
	await send("after");
	const pages: string[] = [];
	let step = 0;
	fake.stream.mockImplementation((_model, ctx: Context) => {
		const result = ctx.messages.at(-1);
		const value = result?.role === "toolResult" ? result.content[0].text : "";
		const next = (name: string, args: Record<string, unknown>) =>
			reply([{ type: "toolCall", name, id: `history-${step++}`, arguments: args }]);
		if (!value) return next("session_list", {});
		const data = JSON.parse(value);
		if (data.sessions) return next("session_read", { sessionId: data.sessions[0].sessionId });
		if (data.messages) {
			pages.push(value);
			return next("session_read", {
				sessionId: data.sessionId,
				confirm: data.messages.map((m: { id: string }) => m.id),
				outcome: "nothing new",
			});
		}
		return reply([{ type: "text", text: "nothing new" }]);
	});
	await command("consolidate");
	await wait(1);
	expect(pages.join("")).toContain("after");
	expect(pages.join("")).not.toContain("before");
	await backend.memoryCommand({ action: "backfill", preview });
	await wait(2);
	expect(pages.at(-1)).toContain("before");
	await command("consolidate");
	await wait(3);
	expect((await backend.getMemory()).tasks[3].total).toBe(0);
});

test("one built-in plan follows the real job without opening a chat or moving the next alarm", async () => {
	await backend.startSchedules();
	await command("enable");
	await command("enable");
	const { plans } = await backend.getSchedule();
	expect(plans).toHaveLength(1);
	const [plan] = plans;
	expect(plan.rule).toEqual({ type: "daily", time: "03:00" });
	await backend.scheduleCommand({ action: "run", planId: plan.id });
	await vi.waitFor(async () => expect((await backend.getSchedule()).runs[0]?.status).toBe("done"), {
		timeout: 5000,
	});
	expect((await backend.getSchedule()).plans[0].nextAt).toBe(plan.nextAt);
	expect(backend.getLoadedSessions()).toHaveLength(0);
	await backend.scheduleCommand({ action: "pause", planId: plan.id });
	await backend.memoryCommand({ action: "time", time: "08:30" });
	await backend.shutdown();
	backend = new PiBackend({ projectTrust: false });
	await backend.startMemory();
	await backend.startSchedules();
	expect((await backend.getSchedule()).plans[0]).toMatchObject({ status: "paused", rule: { time: "08:30" } });
	await expect(backend.scheduleCommand({ action: "delete", planId: plan.id })).rejects.toThrow();
});

test("a missing explicit model pauses the job without provider fallback; retry uses the new selection", async () => {
	await command("enable");
	await backend.memoryCommand({ action: "configure", model: { provider: "fixture", modelId: "gone" } });
	const send = await chat();
	fake.stream.mockImplementationOnce(() =>
		reply([{ type: "toolCall", name: "memory_save", id: "lost", arguments: { content: "记住偏好" } }]),
	);
	await send("save");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].status).toBe("paused"));
	const job = (await backend.getMemory()).tasks[0];
	expect(job.attempts).toHaveLength(0);
	await backend.memoryCommand({ action: "configure", model: { provider: "fixture", modelId: "other" } });
	await backend.memoryCommand({ action: "resume", taskId: job.id });
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].status).toBe("done"));
	expect((await backend.getMemory()).tasks[0].attempts[0].model).toBe("fixture/other");
});
test("conflicting user change survives a delayed keeper and the job reports failure", async () => {
	const { directory } = await command("enable");
	const file = join(directory, "CORE.md");
	const send = await chat();
	fake.stream.mockImplementation((_model, ctx: Context) => {
		if (ctx.messages.some((m) => m.role === "toolResult")) return reply();
		const keeper = getCurrentTools(ctx.messages).some((t) => t.name === "session_list");
		if (keeper) writeFileSync(file, "用户手改");
		return reply([
			{
				type: "toolCall",
				name: keeper ? "write" : "memory_save",
				id: "update",
				arguments: keeper ? { path: "CORE.md", content: "覆盖" } : { content: "偏好" },
			},
		]);
	});
	await send("edit");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].status).toBe("failed"), {
		timeout: 4000,
	});
	expect(readFileSync(file, "utf8")).toBe("用户手改");
});
test("credentials are withheld from the keeper and blocked if the model attempts to write them", async () => {
	const { directory } = await command("enable");
	const secret = "sk-" + "simulatedprivatevalue";
	const send = await chat();
	let keeperInput = "";
	fake.stream.mockImplementation((_model, ctx: Context) => {
		if (ctx.messages.some((m) => m.role === "toolResult")) return reply();
		const keeper = getCurrentTools(ctx.messages).some((t) => t.name === "session_list");
		if (keeper) keeperInput = JSON.stringify(ctx.messages);
		return reply([
			{
				type: "toolCall",
				name: keeper ? "write" : "memory_save",
				id: "secret",
				arguments: keeper ? { path: "CORE.md", content: secret } : { content: `apiKey=${secret}` },
			},
		]);
	});
	await send("save");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].endedAt).toBeTruthy(), {
		timeout: 4000,
	});
	expect(keeperInput).not.toContain(secret);
	expect(readFileSync(join(directory, "CORE.md"), "utf8")).not.toContain(secret);
});
test("SSH hosts cannot install local memory", async () => {
	const remote = new PiBackend({ validateWorkspace: true });
	try {
		await expect(remote.startMemory()).rejects.toThrow(/remote/);
	} finally {
		await remote.shutdown();
	}
});

test("a failed version step can be retried without invoking another keeper or overwriting user files", async () => {
	const { directory } = await command("enable");
	const lock = join(directory, ".git", "index.lock");
	const send = await chat();
	let keeperCalls = 0;
	fake.stream.mockImplementation((_model, ctx: Context) => {
		const keeper = getCurrentTools(ctx.messages).some((t) => t.name === "session_list");
		if (keeper) keeperCalls++;
		if (ctx.messages.some((m) => m.role === "toolResult")) {
			if (keeper) writeFileSync(lock, "blocked");
			return reply();
		}
		return reply([
			{
				type: "toolCall",
				name: keeper ? "write" : "memory_save",
				id: "version",
				arguments: keeper ? { path: "note.md", content: "只记一次" } : { content: "偏好" },
			},
		]);
	});
	await send("save");
	const first = async () => (await backend.getMemory()).tasks[0];
	await vi.waitFor(async () => expect((await first()).status).toBe("failed"), { timeout: 5000 });
	const calls = keeperCalls;
	rmSync(lock);
	await backend.memoryCommand({ action: "retry", taskId: (await first()).id });
	await vi.waitFor(async () => expect((await first()).status).toBe("done"), { timeout: 3000 });
	expect(keeperCalls).toBe(calls);
	expect((await first()).commit).toBeTruthy();
});
test("no git is required, and a missing repository policy cannot silently fall back to a project", async () => {
	const priorPath = process.env.PATH;
	try {
		process.env.PATH = dir;
		const state = await command("enable");
		expect(state.git).toBe(false);
		await command("disable");
		rmSync(join(state.directory, "AGENTS.md"));
		await expect(command("enable")).rejects.toThrow(/AGENTS.md/);
		expect((await backend.getMemory()).settings.enabled).toBe(false);
	} finally {
		process.env.PATH = priorPath;
	}
});
test("user edits to an oversized or missing core never block an existing chat", async () => {
	const { directory } = await command("enable");
	const file = join(directory, "CORE.md");
	const send = await chat();
	const oversized = `${"偏好".repeat(5000)}TRUNCATED_END`;
	writeFileSync(file, oversized);
	expect((await send("long")).systemPrompt).not.toContain("TRUNCATED_END");
	expect(readFileSync(file, "utf8")).toBe(oversized);
	rmSync(file);
	expect((await send("missing")).tools).toContain("memory_save");
});

test("two queued saves and a simultaneous query do not block each other or duplicate an event", async () => {
	const { directory } = await command("enable");
	const sendA = await chat(),
		sendB = await chat(),
		ask = await chat();
	let begin!: () => void;
	const started = new Promise<void>((resolve) => {
		begin = resolve;
	});
	let release!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let writers = 0;
	fake.stream.mockImplementation(async (_model, ctx: Context) => {
		const names = getCurrentTools(ctx.messages).map((x) => x.name);
		if (ctx.messages.some((m) => m.role === "toolResult")) return reply();
		if (names.includes("session_read")) {
			if (!names.includes("write")) return reply([{ type: "text", text: "unknown" }]);
			writers++;
			if (writers === 1) {
				begin();
				await gate;
			}
			const path = "events.md";
			const file = join(directory, path);
			return reply([
				{
					type: "toolCall",
					name: "write",
					id: "write",
					arguments: { path, content: (existsSync(file) ? readFileSync(file, "utf8") : "") + writers },
				},
			]);
		}
		const query = JSON.stringify(ctx.messages.at(-1)).includes("ask");
		return reply([
			{
				type: "toolCall",
				name: query ? "memory_query" : "memory_save",
				id: "shared",
				arguments: { content: "same" },
			},
		]);
	});
	try {
		await sendA("one");
		await started;
		await sendB("two");
		await ask("ask");
		await vi.waitFor(async () => expect((await backend.getMemory()).tasks[2]?.status).toBe("done"));
		expect(writers).toBe(1);
	} finally {
		release();
	}
	await vi.waitFor(
		async () => expect((await backend.getMemory()).tasks.filter((t) => t.status === "done")).toHaveLength(3),
		{ timeout: 5000 },
	);
	expect(readFileSync(join(directory, "events.md"), "utf8")).toBe("12");
});
test("partial progress survives a restart and skips eight independently confirmed messages", async () => {
	await command("enable");
	const send = await chat();
	for (let i = 0; i < 5; i++) await send(`event${i}`);
	let round = 0;
	let read: string[] = [];
	let partial = true;
	fake.stream.mockImplementation((_model, ctx: Context) => {
		const last = ctx.messages.at(-1);
		const data = last?.role === "toolResult" ? JSON.parse(last.content[0].text) : {};
		const call = (name: string, args: Record<string, unknown>) =>
			reply([{ type: "toolCall", name, id: `confirm${round++}`, arguments: args }]);
		if (data.confirmed) return reply();
		if (data.sessions) return call("session_read", { sessionId: data.sessions[0].sessionId });
		if (!data.messages) return call("session_list", {});
		read = data.messages.map((msg: { id: string }) => msg.id);
		return call("session_read", {
			sessionId: data.sessionId,
			confirm: partial ? read.slice(2) : read,
			outcome: "No new material",
		});
	});
	await command("consolidate");
	const first = async () => (await backend.getMemory()).tasks[0];
	await vi.waitFor(async () => expect((await first()).status).toBe("failed"), { timeout: 5000 });
	expect(await first()).toMatchObject({ completed: 8, total: 10 });
	const missing = read.slice(0, 2);
	await backend.shutdown();
	backend = new PiBackend({ projectTrust: false });
	await backend.startMemory();
	partial = false;
	await backend.memoryCommand({ action: "retry", taskId: (await first()).id });
	await vi.waitFor(async () => expect((await first()).status).toBe("done"), { timeout: 5000 });
	expect(read).toEqual(missing);
	expect(await first()).toMatchObject({ completed: 10, total: 10 });
});
test("a chat from a disabled interval is excluded from daily review but eligible for explicit history", async () => {
	await command("enable");
	await command("disable");
	const send = await chat();
	await send("private interval");
	await command("enable");
	await command("consolidate");
	await vi.waitFor(async () => expect((await backend.getMemory()).tasks[0].status).toBe("done"), {
		timeout: 5000,
	});
	expect((await backend.getMemory()).tasks[0].total).toBe(0);
	for (const range of [7, 30, "all"] as const) expect((await backend.previewMemory(range)).count).toBe(1);
});
