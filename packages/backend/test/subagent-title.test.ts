import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	type AssistantMessage,
	createAssistantMessageEventStream,
	type Model,
	validateToolArguments,
} from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ExtensionContext,
	ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { emptyTranscript, extractSubagentRuns, extractUiResult, reduceEvent } from "@percho/shared";
import { expect, test, vi } from "vitest";
import { PermissionGate } from "../src/permissions/gate";
import { SessionTraces } from "../src/session/traces";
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
	const tool = makeSubagentTool({
		getModelRuntime: async () => runtime,
		getSubagentModel: async () => undefined,
		getSubagentThinkingLevel: async () => undefined,
		gate,
		traces,
	});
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
	if (!context) throw new Error("Missing real SDK extension context");
	const ctx = context;
	let callSequence = 0;
	return {
		modelRequests,
		call: async (params: object, updates?: unknown[]) => {
			const id = `title-call-${++callSequence}`;
			return tool.execute(
				id,
				validateToolArguments(tool, { type: "toolCall", id, name: tool.name, arguments: params }),
				undefined,
				(result) => updates?.push(structuredClone(result)),
				ctx,
			);
		},
		async close() {
			await session.abort();
			session.dispose();
			gate.dispose();
			traces.disposeAll();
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

test("title support retains synchronous completion rather than returning an accepted task", async () => {
	let entered!: () => void, release!: () => void;
	const started = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const released = new Promise<void>((resolve) => {
		release = resolve;
	});
	const f = await fixture({ started: entered, released });
	const pending = f.call({ title: "Wait for report", task: "Complete this task" });
	let finished = false;
	void pending.then(
		() => {
			finished = true;
		},
		() => {
			finished = true;
		},
	);
	try {
		await Promise.race([
			started,
			pending.then(() => {
				throw new Error("Tool returned before model response");
			}),
		]);
		expect(finished).toBe(false);
		release();
		expect((await pending).content[0]).toMatchObject({ text: expect.stringContaining("Child report") });
	} finally {
		release();
		await Promise.allSettled([pending]);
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
		expect(result.details).toMatchObject({ results: [{ title, status: "done" }] });
	} finally {
		await f.close();
	}
});

test("title validation follows the SDK's common scalar normalization", async () => {
	const f = await fixture();
	try {
		const numeric = await f.call({ title: 12, task: "Numeric title" });
		expect(numeric.details).toMatchObject({ results: [{ title: "12", status: "done" }] });
		const batch = await f.call({ tasks: [{ title: null, task: "Batch scalar title" }] });
		expect(batch.details).toMatchObject({ results: [{ title: "null", status: "done" }] });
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
		const children = (result.details as { results: Array<{ artifactPaths: { jsonlPath: string } }> }).results;
		expect(children[0].artifactPaths.jsonlPath).not.toBe(children[1].artifactPaths.jsonlPath);
		for (const child of children)
			expect(SessionManager.open(child.artifactPaths.jsonlPath).getSessionName()).toBe(title);
	} finally {
		await f.close();
	}
});

test("accepted title stays separate from the task in progress, report and the actual child session", async () => {
	const f = await fixture();
	try {
		const title = "检查工具标题";
		const task = "Full task body\nKeep this separate from the title.";
		const updates: unknown[] = [];
		const result = await f.call({ title, task }, updates);
		expect(result.details).toMatchObject({ results: [{ title, task, status: "done" }] });
		expect(result.content[0]).toMatchObject({ text: expect.stringContaining(title) });
		for (const update of updates) expect(update).toMatchObject({ details: { results: [{ title, task }] } });
		const child = (result.details as { results: Array<{ artifactPaths: { jsonlPath: string } }> }).results[0];
		const manager = SessionManager.open(child.artifactPaths.jsonlPath);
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
		expect(live.streaming?.subagentRuns).toMatchObject([{ title, task, status: "done" }]);
		expect(f.modelRequests).toHaveLength(1);
	} finally {
		await f.close();
	}
});
