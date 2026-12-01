import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import {
	type AgentSession,
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import {
	emptyTranscript,
	extractSubagentRuns,
	extractUiResult,
	reduceEvent,
	type SubagentRunData,
} from "@percho/shared";
import { expect, test, vi } from "vitest";
import { PermissionGate } from "../src/permissions/gate";
import { AutomaticDelivery } from "../src/session/automatic-delivery";
import { SessionTraces } from "../src/session/traces";
import { SubagentGroup } from "../src/tools/subagent/group";
import { makeSubagentTool } from "../src/tools/subagent/tool";

const model: Model<"openai-completions"> = {
	id: "title-fixture",
	name: "title-fixture",
	provider: "title-fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

async function fixture(responseGate?: { started: () => void; released: Promise<void> }) {
	const base = resolve("../../.local/tmp/subagent-title");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const cwd = join(root, "project"),
		agentDir = join(root, "agent");
	await mkdir(cwd);
	await mkdir(agentDir);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } }),
	);
	const runtime = await ModelRuntime.create({
		authPath: join(root, "auth-fixture.json"),
		modelsPath: null,
		modelsStorePath: join(root, "models-fixture.json"),
		refreshOnCreate: false,
		allowModelNetwork: false,
	});
	runtime.registerProvider(model.provider, {
		api: model.api,
		baseUrl: model.baseUrl,
		apiKey: "private-fixture",
		models: [model],
	});
	const modelRequests: unknown[] = [];
	// Only the external model transport is replaced; child creation, tools, SDK and files remain real.
	vi.spyOn(runtime, "streamSimple").mockImplementation((_model, context) => {
		modelRequests.push(structuredClone(context));
		const message: AssistantMessage = {
			role: "assistant",
			api: model.api,
			provider: model.provider,
			model: model.id,
			timestamp: Date.now(),
			stopReason: "stop",
			content: [{ type: "text", text: "Child report" }],
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		};
		const stream = createAssistantMessageEventStream();
		if (responseGate) {
			responseGate.started();
			void responseGate.released.then(() => stream.push({ type: "done", reason: "stop", message }));
		} else stream.push({ type: "done", reason: "stop", message });
		return stream;
	});
	const traces = new SessionTraces();
	const gate = new PermissionGate(() => {
		throw new Error("Unexpected permission request");
	});
	const deps = {
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		getSubagentThinkingLevel: async () => undefined,
		gate,
		traces,
	};
	let parent: AgentSession | undefined;
	const snapshots: SubagentRunData[][] = [];
	const group = new SubagentGroup({
		...deps,
		delivery: new AutomaticDelivery(),
		parent: () => {
			if (!parent) throw new Error("Missing fixture parent");
			return parent;
		},
		onSnapshot: (_id, runs) => snapshots.push(structuredClone(runs)),
		onError: (error) => {
			throw error;
		},
	});
	const tool = makeSubagentTool({ group });
	let context: ExtensionContext | undefined;
	const settingsManager = SettingsManager.inMemory({
		cacheWarming: "off",
		retry: { enabled: false },
		compaction: { enabled: false },
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		extensionFactories: [
			{
				name: "title-test-host",
				factory(pi) {
					pi.registerTool(tool);
					pi.on("session_start", (_event, ctx) => {
						context = ctx;
					});
				},
			},
		],
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model,
		modelRuntime: runtime,
		settingsManager,
		resourceLoader,
		noTools: "builtin",
		sessionManager: SessionManager.create(cwd, join(root, "parent-sessions")),
	});
	await session.bindExtensions({ mode: "rpc" });
	parent = session;
	session.sessionManager.appendMessage({
		role: "user",
		content: "Title boundary fixture",
		timestamp: Date.now(),
	});
	if (!context) throw new Error("Missing real SDK extension context");
	const ctx = context;
	let callSequence = 0;
	let lastExecution: { id: string; params: object } | undefined;
	return {
		modelRequests,
		snapshots,
		call: async (params: object, updates?: unknown[]) => {
			const id = `title-call-${++callSequence}`;
			const validated = validateToolArguments(tool, {
				type: "toolCall",
				id,
				name: tool.name,
				arguments: params,
			});
			lastExecution = { id, params: validated };
			const sourceEntryId = session.sessionManager.appendMessage({
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: "toolUse",
				content: [{ type: "toolCall", id, name: tool.name, arguments: params }],
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			});
			group.noteCall({ sourceEntryId, rootToolCallId: id, toolCallId: id, order: 0 }, (type, data) => {
				session.sessionManager.appendCustomEntry(type, data);
			});
			return tool.execute(id, validated, undefined, (result) => updates?.push(structuredClone(result)), ctx);
		},
		replayLast: () => {
			if (!lastExecution) throw new Error("Missing accepted fixture call");
			return tool.execute(lastExecution.id, lastExecution.params, undefined, undefined, ctx);
		},
		async finish() {
			await expect.poll(() => group.hasActive()).toBe(false);
			return group.inspect(ctx);
		},
		async close() {
			await group.stopAll();
			await session.abort();
			session.dispose();
			gate.dispose();
			await traces.disposeAll();
			await runtime.settleCredentialWrites();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			await rm(root, { recursive: true, force: true });
		},
	};
}

test("new subagent requests reject a missing title before executing the task", async () => {
	const f = await fixture();
	try {
		await expect(f.call({ task: "Task body is not a title" })).rejects.toThrow(/title/i);
		expect(f.modelRequests).toHaveLength(0);
	} finally {
		await f.close();
	}
});

test("single title cannot silently override the per-item batch contract", async () => {
	const f = await fixture();
	try {
		await expect(
			f.call({ title: "Single", task: "Single body", tasks: [{ title: "Batch", task: "Batch body" }] }),
		).rejects.toThrow(/mutually exclusive/i);
		expect(f.modelRequests).toHaveLength(0);
	} finally {
		await f.close();
	}
});

test("title creation returns acceptance separately from the eventual report", async () => {
	let entered!: () => void, release!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const f = await fixture({ started: entered, released });
	try {
		const result = await f.call({ title: "Wait for report", task: "Complete this task" });
		expect(result.details).toMatchObject({ results: [{ shortId: "A1", status: "queued" }] });
		await started;
		expect(result.content[0]).not.toMatchObject({ text: expect.stringContaining("Child report") });
		release();
		expect(await f.finish()).toMatchObject([{ shortId: "A1", report: "Child report", status: "done" }]);
	} finally {
		release();
		await f.close();
	}
});

test("repeating one authenticated acceptance keeps the same task and does not issue another model request", async () => {
	let entered!: () => void, release!: () => void;
	const started = new Promise<void>((done) => {
		entered = done;
	});
	const released = new Promise<void>((done) => {
		release = done;
	});
	const f = await fixture({ started: entered, released });
	try {
		await f.call({ title: "Same acceptance", task: "Held task" });
		await started;
		expect((await f.replayLast()).details).toMatchObject({
			results: [{ shortId: "A1", title: "Same acceptance" }],
		});
		expect(f.modelRequests).toHaveLength(1);
		release();
		expect(await f.finish()).toHaveLength(1);
	} finally {
		release();
		await f.close();
	}
});

test("title boundaries apply to every task before any model request", async () => {
	const f = await fixture();
	try {
		for (const title of [null, "", " \t ", "x".repeat(81), "line\nbreak"]) {
			await expect(f.call({ title, task: "Valid task" })).rejects.toThrow(/title/i);
		}
		await expect(
			f.call({ tasks: [{ title: "Accepted", task: "First" }, { task: "Missing title" }] }),
		).rejects.toThrow(/title/i);
		expect(f.modelRequests).toHaveLength(0);
		const title = "🦉".repeat(80);
		const result = await f.call({ title, task: "Unicode boundary" });
		expect(result.details).toMatchObject({ results: [{ title, status: "queued" }] });
	} finally {
		await f.close();
	}
});

test("title validation follows the SDK's common scalar normalization", async () => {
	const f = await fixture();
	try {
		const numeric = await f.call({ title: 12, task: "Numeric title" });
		expect(numeric.details).toMatchObject({ results: [{ title: "12", status: "queued" }] });
		const batch = await f.call({ tasks: [{ title: null, task: "Batch scalar title" }] });
		expect(batch.details).toMatchObject({ results: [{ title: "null", status: "queued" }] });
	} finally {
		await f.close();
	}
});

test("duplicate titles preserve separate child identities and batch order", async () => {
	const f = await fixture();
	try {
		const title = "Repeated title";
		const result = await f.call({
			tasks: [
				{ title, task: "First task" },
				{ title, task: "Second task" },
			],
		});
		expect(result.details).toMatchObject({
			mode: "parallel",
			results: [
				{ title, task: "First task", index: 1 },
				{ title, task: "Second task", index: 2 },
			],
		});
		const children = await f.finish();
		expect(children[0]?.sessionFile).not.toBe(children[1]?.sessionFile);
		for (const child of children)
			expect(SessionManager.open(child.sessionFile ?? "").getSessionName()).toBe(title);
	} finally {
		await f.close();
	}
});

test("accepted title stays separate from the task in progress, report and the actual child session", async () => {
	const f = await fixture();
	try {
		const title = "检查工具标题";
		const task = "Full task body\nKeep this separate from the title.";
		const result = await f.call({ title, task });
		expect(result.details).toMatchObject({ results: [{ title, task, status: "queued" }] });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining(title) });
		const finished = await f.finish();
		for (const snapshot of f.snapshots) expect(snapshot).toMatchObject([{ title, task }]);
		const manager = SessionManager.open(finished[0]?.sessionFile ?? "");
		expect(manager.getSessionName()).toBe(title);
		expect(JSON.stringify(manager.getBranch())).toContain("Full task body");
		expect(extractSubagentRuns(result.details)).toMatchObject([{ title, task }]);
		expect(extractUiResult("subagent", result.details, false)).toMatchObject({
			kind: "subagent",
			runs: [{ title, task }],
		});
		let live = reduceEvent(emptyTranscript(), { type: "agent_start" });
		live = reduceEvent(live, {
			type: "tool_execution_start",
			toolName: "subagent",
			toolCallId: "live-title",
			args: { title, task },
		});
		expect(live.streaming?.subagentRuns).toMatchObject([{ title, task, status: "queued" }]);
		live = reduceEvent(live, {
			type: "tool_execution_end",
			toolName: "subagent",
			toolCallId: "live-title",
			result,
			isError: false,
		});
		live = reduceEvent(live, { type: "subagent_update", runs: finished });
		expect(live.streaming?.subagentRuns).toMatchObject([{ title, task, status: "done" }]);
		expect(f.modelRequests).toHaveLength(1);
	} finally {
		await f.close();
	}
});
