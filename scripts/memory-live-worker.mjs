// A separate SDK process per group. Only the user-authorized DEV runtime resolves authentication.
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import {
	mkdirSync,
	readdirSync,
	readFileSync,
	realpathSync,
	renameSync,
	rmdirSync,
	writeFileSync,
} from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { getCurrentTools } from "@earendil-works/pi-ai";
import {
	CURRENT_SESSION_VERSION,
	ExtensionRunner,
	getAgentDir,
	ModelRuntime,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { PiBackend } from "../packages/backend/src/pi-backend";

const { DEV_HANDLE, STUDY, MEMORY_API_ORIGIN } = process.env;
assert(DEV_HANDLE && STUDY && /^[a-f0-9-]{36}$/.test(DEV_HANDLE) && /^[a-z0-9-]+$/.test(STUDY));
assert(process.env.PI_CODING_AGENT_DIR);

const agent = getAgentDir();
const dir = dirname(agent);
const [mode, mainLevel = "off", keeperLevel = "off", variant] = basename(dir).split("-");
const requestLimit = variant === "sync" ? null : 24;
const group = ["single", "natural"].includes(mode) ? "C" : mode === "verified" ? "B" : mode;
const trial = dirname(dir),
	id = basename(trial),
	base = dirname(trial);
const cwd = join(dir, "project"),
	memory = join(cwd, "memory");
const dev = join(process.cwd(), ".local/tmp/desktop-verification", DEV_HANDLE, "agent");
assert.equal(base, join(process.cwd(), ".local/tmp/memory-live", STUDY));
assert.equal(agent, process.env.PI_CODING_AGENT_DIR);
assert.equal(realpathSync(agent), agent);
assert.equal(dirname(SessionManager.create(cwd).getSessionDir()), join(agent, "sessions"));
assert.equal(realpathSync(cwd), cwd);
assert.equal(realpathSync(dev), dev);
const json = (path) => JSON.parse(readFileSync(path, "utf8"));
assert.equal(realpathSync(join(base, "ledger")), join(base, "ledger"));
const { input, question } = json(join(dir, "case.json"));
const write = (path, o) => writeFileSync(path, JSON.stringify(o, null, 2), { mode: 0o600 });
const start = Date.now();
const ledger = join(base, "ledger");
const identified = { provider: "deepseek", modelId: "deepseek-flash" };
for (const file of ["auth.json", "models.json"]) {
	const path = join(dev, file);
	assert.equal(realpathSync(path), path);
}
const runtime = await ModelRuntime.create({
	authPath: join(dev, "auth.json"),
	modelsPath: join(dev, "models.json"),
	allowModelNetwork: false,
});
const model = runtime.getModel(identified.provider, identified.modelId);
assert(model && new URL(model.baseUrl).origin === MEMORY_API_ORIGIN && model.api === "openai-completions");
assert(await runtime.checkAuth(model.provider));
assert(model.cost.input <= 0.3 && model.cost.output <= 1.2 && model.cost.cacheRead <= 0.006);
ModelRuntime.create = async () => runtime;
const calls = [];
let receivedQueries = [];
const violations = [];
const flow = ["instant", "digest", "mixed", "shared"].includes(mode);
const rules = /^R\d{3}$/.test(id);
const large = /^L\d{3}$/.test(id);
const cap = variant === "sync" ? 8192 : 1800;
const budget = Number(process.env.MEMORY_BUDGET_CNY ?? 20);
assert(Number.isFinite(budget) && budget > 0);
const settled = new Map();
const money = (input, output, cache = 0) => ((input * 0.3 + output * 1.2 + cache * 0.006) * 8) / 1e6;
// Pre-reserve a conservative input envelope before sending, settle with reported usage afterward.
async function reserve(bytes) {
	const lock = join(base, "lock");
	for (let i = 0; ; i++) {
		try {
			mkdirSync(lock);
			break;
		} catch (e) {
			if (e.code !== "EEXIST" || i > 500) throw e;
			await delay(15);
		}
	}
	try {
		const used = readdirSync(ledger)
			.filter((f) => f.endsWith(".json"))
			.reduce((s, f) => {
				if (settled.has(f)) return s + settled.get(f);
				const entry = json(join(ledger, f));
				if (!entry.reserved) settled.set(f, entry.cny);
				return s + entry.cny;
			}, 0);
		const cny = money(bytes * 2 + 4096, cap);
		assert(used + cny < budget, "budget limit");
		const path = join(ledger, `${randomUUID()}.json`);
		write(path, { id, group: basename(dir), cny, reserved: true });
		return path;
	} finally {
		rmdirSync(lock);
	}
}
const original = runtime.streamSimple.bind(runtime);
const reading = ["read", "grep", "ls", "find"];
const allowedMain = [
	...reading,
	...(flow
		? ["memory_query", "memory_save"]
		: group === "C"
			? ["memory_query"]
			: group === "save"
				? ["memory_save"]
				: []),
];
const allowedKeeper = [
	...reading,
	"session_list",
	"session_read",
	"todo",
	...(group === "C" ? [] : ["write", "edit"]),
];
const emit = ExtensionRunner.prototype.emitToolCall;
ExtensionRunner.prototype.emitToolCall = async function (e) {
	const keeper = this.cwd === memory;
	const allowed = keeper ? allowedKeeper : allowedMain;
	const path = resolve(this.cwd, String(e.input.path ?? ".").replace(/^@/, ""));
	if (
		!allowed.includes(e.toolName) ||
		relative(keeper ? memory : cwd, path).startsWith("..") ||
		String(e.input.path ?? "").startsWith("~") ||
		path.split("/").includes(".git")
	) {
		violations.push(e.toolName);
		return { block: true, reason: "Outside the isolated study scope" };
	}
	return emit.call(this, e);
};
runtime.streamSimple = (m, ctx, opts) => {
	assert(m.id === identified.modelId && m.provider === identified.provider);
	const keeper = getCurrentTools(ctx.messages).some((t) => t.name === "session_read");
	if (requestLimit !== null && calls.length >= requestLimit) {
		result.blockedRequests.push({ keeper, at: Date.now() - start });
		throw Error("turn cap");
	}
	const allowed = keeper ? allowedKeeper : allowedMain;
	const messages = ctx.messages.map((msg) => {
		if (msg.role !== "system") return msg;
		const content =
			typeof msg.content === "string" && !keeper
				? msg.content
						.split("\n")
						.filter(
							(line) =>
								!line.includes("使用 memory_save 提交") || group === "save" || mode === "natural" || flow,
						)
						.join("\n")
				: msg.content;
		return { ...msg, content, toolsAdded: msg.toolsAdded?.filter((t) => allowed.includes(t.name)) };
	});
	if (!keeper)
		receivedQueries = messages.filter((m) => m.role === "toolResult" && m.toolName === "memory_query");
	const call = {
		queryResults: keeper ? undefined : receivedQueries.map((m) => (m.isError ? "error" : "ok")),
		keeper,
		at: Date.now() - start,
		tools: [],
		available: getCurrentTools(messages).map((t) => t.name),
	};
	calls.push(call);
	let reservation;
	const guarded = async (url, options) => {
		const u = new URL(typeof url === "string" ? url : (url.url ?? url.href));
		assert.equal(u.origin, MEMORY_API_ORIGIN);
		assert(u.pathname.endsWith("/chat/completions") && !reservation);
		const body = JSON.parse(options.body);
		const level = keeper ? keeperLevel : mainLevel;
		call.effort = body.reasoning_effort ?? "off";
		assert.equal(body.thinking?.type, level === "off" ? "disabled" : "enabled");
		assert.equal(call.effort, level, "Unexpected reasoning effort on the wire");
		assert(body.model === m.id && Number(body.max_tokens ?? body.max_completion_tokens) <= cap);
		assert((body.tools ?? []).every((t) => allowed.includes(t.function.name)));
		reservation = await reserve(Buffer.byteLength(options.body));
		const response = await fetch(url, { ...options, redirect: "error" });
		call.http = response.status;
		return response;
	};
	const stream = original(
		m,
		{ ...ctx, messages },
		{ ...opts, fetch: guarded, maxTokens: cap, maxRetries: 0, timeoutMs: 60000 },
	);
	stream.result().then((msg) => {
		const { input, output, cacheRead, cacheWrite } = msg.usage;
		call.stop = msg.stopReason;
		call.thinking = msg.content.some((c) => c.type === "thinking" && c.thinking?.length > 0);
		call.reasoningTokens = msg.usage.reasoning;
		call.ms = Date.now() - start - call.at;
		call.tools = msg.content
			.filter((c) => c.type === "toolCall")
			.map((c) => ({ name: c.name, path: c.arguments?.path }));
		call.text = msg.content
			.filter((c) => c.type === "text")
			.map((c) => c.text)
			.join("\n");
		call.usage = { input, output, cacheRead, cacheWrite };
		if (reservation && input + cacheRead > 0 && output > 0) {
			const cny = money(input + cacheWrite, output, cacheRead);
			write(`${reservation}.tmp`, { id, group: basename(dir), cny });
			renameSync(`${reservation}.tmp`, reservation);
			call.cny = cny;
		}
		if (msg.errorMessage) call.error = "Model request failed";
		write(join(dir, "calls.json"), calls);
	});
	return stream;
};
write(join(agent, "settings.json"), {
	cacheWarming: "off",
	retry: { enabled: false },
	channelWatchEnabled: false,
	defaultProvider: "deepseek",
	defaultModel: "deepseek-flash",
});
write(join(agent, "codemode.json"), { enabled: false });
const createBackend = () => new PiBackend({ projectTrust: false, tools: allowedMain, webFetch: false });
let backend = createBackend();
const result = {
	id,
	group,
	calls,
	violations,
	requestLimit,
	outputLimit: cap,
	blockedRequests: [],
	ok: false,
	single: mode === "single",
};
async function wait(check) {
	for (let i = 0; i < 21000; i++) {
		if (await check()) return;
		if (calls.at(-1)?.stop === "error" && !calls.at(-1).keeper) throw Error("stream failed");
		await delay(100);
	}
	throw Error("deadline");
}
function documents(folder) {
	return readdirSync(folder, { recursive: true, withFileTypes: true })
		.filter((f) => f.isFile() && f.name.endsWith(".md"))
		.map((f) => relative(folder, join(f.parentPath, f.name)))
		.sort()
		.map((path) => [path, readFileSync(join(folder, path), "utf8")]);
}
function installHistory(sessions) {
	const folder = SessionManager.create(cwd).getSessionDir();
	mkdirSync(folder, { recursive: true });
	assert.equal(realpathSync(folder), folder);
	assert.equal(dirname(folder), join(agent, "sessions"));
	for (const { sid, messages } of sessions) {
		const timestamp = new Date(messages[0].timestamp).toISOString();
		const header = { type: "session", version: CURRENT_SESSION_VERSION, id: sid, timestamp, cwd };
		const entries = messages.map(({ id, timestamp, text }, n) => ({
			type: "message",
			id,
			parentId: messages[n - 1]?.id ?? null,
			timestamp: new Date(timestamp).toISOString(),
			message:
				n % 2 === 0
					? { role: "user", timestamp, content: text }
					: {
							role: "assistant",
							timestamp,
							content: [{ type: "text", text }],
							api: "openai-completions",
							provider: identified.provider,
							model: identified.modelId,
							stopReason: "stop",
							usage: {
								input: 0,
								output: 0,
								cacheRead: 0,
								cacheWrite: 0,
								totalTokens: 0,
								cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
							},
						},
		}));
		const file = join(folder, `${timestamp.replace(/[:.]/g, "-")}_${sid}.jsonl`);
		writeFileSync(file, `${[header, ...entries].map((e) => JSON.stringify(e)).join("\n")}\n`, {
			flag: "wx",
			mode: 0o600,
		});
	}
}
const digest = (docs) => createHash("sha256").update(JSON.stringify(docs)).digest("hex");
try {
	const fixture =
		rules && !flow
			? (await import("./memory-rule-fixture.mjs")).corpus()
			: large
				? (await import("./memory-large-fixture.mjs")).corpus()
				: null;
	if (fixture) {
		installHistory(fixture.sessions);
		const visible = await backend.listAllSessions();
		const ids = new Set(visible.map((s) => s.sessionId));
		assert.equal(visible.length, fixture.sessions.length);
		assert(fixture.sessions.every((s) => ids.has(s.sid)));
		assert(
			visible.every(
				(s) => s.sessionFile && realpathSync(s.sessionFile).startsWith(`${join(agent, "sessions")}/`),
			),
		);
		result.history = digest(fixture.sessions);
	}
	await backend.startMemory(memory);
	assert.equal((await backend.getMemory()).directory, memory);
	if (group !== "A") {
		await backend.memoryCommand({ action: "enable" });
		assert.equal(realpathSync(memory), memory);
		await backend.memoryCommand({ action: "configure", model: identified, thinkingLevel: keeperLevel });
	}
	if (flow) {
		const { runFlow } = await import("./memory-flow-worker.mjs");
		await runFlow({
			id,
			mode,
			agent,
			cwd,
			memory,
			model: { ...identified, thinkingLevel: mainLevel },
			input,
			question,
			calls,
			wait,
			documents,
			digest,
			installHistory,
			result,
			backend,
			restart: async () => {
				await backend.shutdown();
				backend = createBackend();
				await backend.startMemory(memory);
				return backend;
			},
		});
	} else if (group === "seed") {
		for (const [i, text] of input.entries()) {
			const sm = SessionManager.create(cwd);
			const date = text.match(/^2026-\d\d-\d\d/)?.[0] ?? "2026-10-09";
			const timestamp = Date.parse(`${date}T${id === "T06" ? "23:59" : "09:00"}:00+08:00`) + i * 1000;
			sm.appendMessage({ role: "user", timestamp, content: text });
			sm.appendMessage({
				role: "assistant",
				timestamp: timestamp + 1,
				content: [{ type: "text", text: "收到。" }],
				api: "openai-completions",
				provider: "deepseek",
				model: "deepseek-flash",
				stopReason: "stop",
				usage: {
					input: 0,
					output: 0,
					totalTokens: 0,
					cacheRead: 0,
					cacheWrite: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
		}
		const preview = await backend.previewMemory("all");
		assert.equal(preview.count, input.length);
		await backend.memoryCommand({ action: "backfill", preview });
		await wait(async () => !["queued", "running"].includes((await backend.getMemory()).tasks[0].status));
	} else {
		if (group === "B" || group === "C") {
			const frozen = fixture
				? [...documents(memory).filter(([name]) => name === "AGENTS.md"), ...fixture.documents].sort(
						([a], [b]) => (a < b ? -1 : a > b ? 1 : 0),
					)
				: documents(join(trial, mode === "verified" ? "reviewed" : "seed/project/memory"));
			assert(frozen.some(([p]) => p === "AGENTS.md") && frozen.some(([p]) => p === "CORE.md"));
			for (const [path, text] of frozen) {
				mkdirSync(dirname(join(memory, path)), { recursive: true });
				writeFileSync(join(memory, path), text);
			}
			result.frozen = digest(frozen);
			assert.equal(digest(documents(memory)), result.frozen);
		}
		const { sessionId } = await backend.createSession({ cwd, ...identified, thinkingLevel: mainLevel });
		const prompt =
			group === "save"
				? input[0]
				: question +
					(result.single
						? "\n仅调用一次 memory_query，依据工具结果作答。"
						: group === "C" && id !== "control" && mode !== "natural"
							? "\n本题请先调用 memory_query 查证，等证据返回后再回答。"
							: "");
		await backend.prompt(sessionId, prompt);
		await wait(async () => {
			if (!calls.length || backend.listActiveSessionRuntime().some((s) => s.streaming)) return false;
			const tasks = (await backend.getMemory()).tasks;
			if (tasks.some((t) => ["queued", "running"].includes(t.status))) return false;

			return true;
		});
		await delay(150);
		result.answer = calls.findLast((c) => !c.keeper)?.text;
		if (result.frozen) assert.equal(digest(documents(memory)), result.frozen);
	}
	const { tasks } = await backend.getMemory();
	result.tasks = tasks.map(({ kind, status, completed, total, changed, error }) => ({
		kind,
		status,
		completed,
		total,
		changed,
		error,
	}));
	result.files = group === "A" ? [] : documents(memory).map(([path]) => path);
	const queries = tasks.filter((task) => task.kind === "query");
	// Check ownership as well as count. A duplicate receipt cannot cover a missing task.
	const returned =
		receivedQueries.length === queries.length &&
		queries.every((task) =>
			receivedQueries.some(
				(message) =>
					!message.isError &&
					message.toolCallId === task.source.toolCallId &&
					message.details?.memoryTaskId === task.id,
			),
		);
	result.ok =
		calls.length > 0 &&
		(group === "seed" || Boolean(result.answer?.trim())) &&
		calls.every((c) => c.http === 200 && c.cny >= 0 && c.stop !== "error") &&
		tasks.every((t) => t.status === "done") &&
		(group !== "C" || (returned && (id === "control" || mode === "natural" || queries.length > 0)));
	result.status = result.ok ? "complete" : "incomplete";
} finally {
	await backend.shutdown();
	result.ms = Date.now() - start;
	write(join(dir, "result.json"), result);
}
