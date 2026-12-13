import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	type AgentSession,
	type AgentSessionEvent,
	createAgentSession,
	createExtensionRuntime,
	type ModelRuntime,
	type ResourceLoader,
	SessionManager,
	SettingsManager,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";
import { afterEach, describe, expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";
import { createCompactionRequestPolicy } from "../src/tools/compaction-guard/request-policy";
import { decideRequestCompaction } from "../src/tools/compaction-guard/request-trigger";

const model = {
	id: "request-test",
	name: "request-test",
	provider: "test",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 200_000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
} as Model<"openai-completions">;

function answer(text: string, input = 10, error?: string): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now() + 1,
		content: [{ type: "text", text }],
		stopReason: error ? "error" : "stop",
		...(error ? { errorMessage: error } : {}),
		usage: {
			input,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: input + 1,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
	};
}

const fixtures: { session: AgentSession; dir: string }[] = [];
afterEach(() => {
	for (const { session, dir } of fixtures.splice(0)) {
		session.dispose();
		rmSync(dir, { recursive: true, force: true });
	}
});

async function fixture(
	options: {
		enabled?: boolean;
		native?: boolean;
		window?: number;
		usage?: number;
		split?: boolean;
		tools?: ToolDefinition[];
		compaction?: NonNullable<Parameters<typeof SettingsManager.inMemory>[0]>["compaction"];
	} = {},
) {
	const root = process.env.PERCHO_TEST_TMP_DIR
		? resolve(process.env.PERCHO_TEST_TMP_DIR, "compaction-request")
		: resolve(import.meta.dirname, "../../../.local/tmp/compaction-request-tests");
	mkdirSync(root, { recursive: true });
	const dir = mkdtempSync(`${root}/case-`);
	const sm = SessionManager.create(dir, dir);
	for (let n = 0; n < 4; n++) {
		sm.appendMessage({
			role: "user",
			timestamp: n * 2 + 1,
			content: [{ type: "text", text: `old ${n} ${"x".repeat(800)}` }],
		});
		sm.appendMessage({
			...answer(options.split ? "old answer ".repeat(800) : `old answer ${n}`, options.usage ?? 170_000),
			timestamp: n * 2 + 2,
		});
	}
	const resourceLoader: ResourceLoader = {
		getExtensions: () => ({ extensions: [], errors: [], runtime: createExtensionRuntime() }),
		getSkills: () => ({ skills: [], diagnostics: [] }),
		getPrompts: () => ({ prompts: [], diagnostics: [] }),
		getThemes: () => ({ themes: [], diagnostics: [] }),
		getAgentsFiles: () => ({ agentsFiles: [] }),
		getSystemPrompt: () => "Test assistant",
		getSystemPromptSource: () => undefined,
		getAppendSystemPrompt: () => [],
		getAppendSystemPromptSources: () => [],
		extendResources: () => {},
		reload: async () => {},
	};
	const selected = { ...model, contextWindow: options.window ?? model.contextWindow };
	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		model: selected,
		resourceLoader,
		noTools: options.tools ? undefined : "all",
		customTools: options.tools,
		sessionManager: sm,
		modelRuntime: {
			getModel: () => selected,
			getPhysicalModel: () => selected,
			hasConfiguredAuth: () => true,
			checkAuth: async () => ({ type: "api_key", key: "test-key" }),
			getAuth: async () => undefined,
		} as unknown as ModelRuntime,
		settingsManager: SettingsManager.inMemory({
			compaction: {
				enabled: options.native ?? true,
				// A split must keep the newest input and prompt sections, then cut inside the older turn.
				keepRecentTokens: options.split ? 1_000 : 50,
				...options.compaction,
			},
			retry: { enabled: false },
			cacheWarming: "off",
		}),
	});
	fixtures.push({ session, dir });
	const policy = createCompactionRequestPolicy(dir);
	if (options.enabled !== false) session.setCompactionPolicy(policy);
	const requests: { summary: boolean; messages: unknown[]; model: { id: string; contextWindow: number } }[] =
		[];
	const events: AgentSessionEvent[] = [];
	session.subscribe((event) => events.push(event));
	let summarize: () => Promise<AssistantMessage> = async () => answer("short summary");
	let normal: () => Promise<AssistantMessage> = async () => answer("done");
	session.agent.streamFunction = async (_model, context) => {
		const summary = JSON.stringify(context.messages[0]).includes("context summarization assistant");
		requests.push({
			summary,
			messages: structuredClone(context.messages),
			model: { id: _model.id, contextWindow: _model.contextWindow },
		});
		const result = summary ? await summarize() : await normal();
		const stream = createAssistantMessageEventStream();
		if (result.stopReason === "error" || result.stopReason === "aborted")
			stream.push({ type: "error", reason: result.stopReason, error: result });
		else if (result.stopReason === "pending") throw new Error("pending is not a terminal response");
		else stream.push({ type: "done", reason: result.stopReason, message: result });
		return stream;
	};
	return {
		session,
		sm,
		policy,
		requests,
		events,
		setSummary: (fn: typeof summarize) => {
			summarize = fn;
		},
		setNormal: (fn: typeof normal) => {
			normal = fn;
		},
	};
}

// Watch for an actual pause signal, not the former SDK getter that always returned null.
function expectNoLegacyPause(events: readonly { type: string }[]): void {
	expect(events).not.toContainEqual(expect.objectContaining({ type: "compaction_pause" }));
}

function requestParts(requests: Awaited<ReturnType<typeof fixture>>["requests"]) {
	return requests.map((request) => {
		if (!request.summary) return "dispatch";
		return JSON.stringify(request.messages).includes("Create a concise checkpoint of the user's request")
			? "turn prefix"
			: "history";
	});
}

function expectSingleSummaryBeforeDispatch(requests: Awaited<ReturnType<typeof fixture>>["requests"]) {
	const parts = requestParts(requests);
	// A split turn can require two different requests, but never repeat either part.
	expect([
		["history", "dispatch"],
		["history", "turn prefix", "dispatch"],
	]).toContainEqual(parts);
}

function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}

function virtualModel() {
	return { ...model, id: "router", api: "pi-virtual" as const, contextWindow: 0 };
}

describe("compaction cross-scenario regressions", () => {
	it.each(["stop", "error", "aborted", "zero"] as const)(
		"uses model-aware accounting without a host policy after %s replies",
		async (result) => {
			const f = await fixture({ enabled: false, compaction: { keepRecentTokens: 20_000 } });
			const selected = { ...model, id: "new-model" };
			await f.session.setModel(selected);
			const compact = vi.spyOn(
				f.session as unknown as { _runAutoCompaction: (...args: unknown[]) => Promise<boolean> },
				"_runAutoCompaction",
			);
			f.setNormal(async () => ({
				...answer("new reply", result === "stop" ? 100 : 0, result === "error" ? "401 denied" : undefined),
				model: selected.id,
				stopReason: result === "zero" ? "stop" : result,
				...(result === "zero" ? { usage: { ...answer("", 0).usage, output: 0, totalTokens: 0 } } : {}),
			}));
			await f.session.prompt("continue on new model");
			expect(compact).not.toHaveBeenCalled();
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
			expect(f.session.getContextUsage()?.tokens).toBeLessThan(20_000);
		},
	);

	it.each(["before-request", "after-reply"] as const)(
		"uses the physical model's retention budget for native compaction %s",
		async (boundary) => {
			const physical = { ...model, id: "physical-route", contextWindow: 1_000 };
			const f = await fixture({
				enabled: false,
				usage: 100,
				compaction: {
					keepRecentTokens: 20_000,
					modelOverrides: {
						[`${physical.provider}/${physical.id}`]: { keepRecentTokens: 50, reserveTokens: 900 },
					},
				},
			});
			f.session.modelRuntime.getPhysicalModel = (_provider, id) => (id === physical.id ? physical : model);
			f.session.modelRuntime.resolveModel = async () => ({ model: physical, thinkingLevel: "off" });
			await f.session.setModel(virtualModel());
			if (boundary === "after-reply") {
				f.sm.appendMessage({ ...answer("physical reply", 200), model: physical.id });
				f.session.refreshContext();
			}
			const compact = vi.spyOn(
				f.session as unknown as { _runAutoCompaction: (...args: unknown[]) => Promise<boolean> },
				"_runAutoCompaction",
			);
			f.setNormal(async () => ({ ...answer("done", 10), model: physical.id }));
			await f.session.prompt("continue");
			expect(compact).toHaveBeenCalledWith("threshold", false, physical);
			expect(f.requests.some((request) => request.summary)).toBe(true);
		},
	);

	it.each(["error", "stop"] as const)(
		"uses the physical model's retention budget for native overflow recovery: %s",
		async (result) => {
			const physical = { ...model, id: "overflow-route" };
			const f = await fixture({
				enabled: false,
				usage: 100,
				compaction: {
					keepRecentTokens: 20_000,
					modelOverrides: { [`${physical.provider}/${physical.id}`]: { keepRecentTokens: 50 } },
				},
			});
			f.session.modelRuntime.getPhysicalModel = (_provider, id) => (id === physical.id ? physical : model);
			f.session.modelRuntime.resolveModel = async () => ({ model: physical, thinkingLevel: "off" });
			await f.session.setModel(virtualModel());
			let replies = 0;
			f.setNormal(async () => {
				const firstReply = replies++ === 0;
				return {
					...answer(
						"reply",
						firstReply ? 300_000 : 100,
						result === "error" && firstReply ? "prompt is too long" : undefined,
					),
					model: physical.id,
				};
			});
			const compact = vi.spyOn(
				f.session as unknown as { _runAutoCompaction: (...args: unknown[]) => Promise<boolean> },
				"_runAutoCompaction",
			);
			await f.session.prompt("continue");
			expect(compact).toHaveBeenCalledWith("overflow", result === "error", physical);
			expect(f.requests.some((request) => request.summary)).toBe(true);
			expect(replies).toBe(result === "error" ? 2 : 1);
		},
	);

	it("keeps usage unknown after compaction until a valid reply, even after switching models", async () => {
		const f = await fixture({ usage: 100 });
		await f.session.compact();
		await f.session.setModel({ ...model, id: "new-model", contextWindow: 100_000 });
		const usage = f.session.getContextUsage();
		expect(usage).toEqual({ tokens: null, contextWindow: 100_000, percent: null });
	});

	it.each(["same", "model", "provider", "back-to-original"] as const)(
		"does not reuse another model's post-compaction usage: %s",
		async (change) => {
			const f = await fixture({ usage: 100 });
			await f.session.compact();
			f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
			f.setNormal(async () => answer("post-compaction answer", 170_000));
			await f.session.prompt("first request after compaction");
			const oldUsage = f.session.getContextUsage()?.tokens;
			expect(oldUsage).toBeGreaterThan(160_000);
			if (change === "back-to-original") await f.session.setModel({ ...model, id: "temporary" });
			await f.session.setModel({
				...model,
				id: change === "model" ? "other-model" : model.id,
				provider: change === "provider" ? "other-provider" : model.provider,
			});
			f.requests.length = 0;
			f.setNormal(async () => answer("continued", 100));
			await f.session.prompt("continue after selection");
			expectNoLegacyPause(f.events);
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
		},
	);

	it.each(["error", "aborted", "zero"] as const)(
		"does not revive old usage after a model switch followed by %s",
		async (failure) => {
			const f = await fixture({ usage: 100 });
			await f.session.compact();
			f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
			f.setNormal(async () => answer("old model usage", 170_000));
			await f.session.prompt("first request after compaction");
			const selected = { ...model, id: "new-model" };
			await f.session.setModel(selected);
			f.setNormal(async () => ({
				...answer("", 0),
				model: selected.id,
				stopReason: failure === "zero" ? "stop" : failure,
				usage: { ...answer("", 0).usage, output: 0, totalTokens: 0 },
			}));
			await f.session.prompt("new model failed");
			expect(f.session.getContextUsage()?.tokens).toBeLessThan(160_000);
			f.requests.length = 0;
			f.setNormal(async () => ({ ...answer("recovered", 100), model: selected.id }));
			await f.session.prompt("manual continuation");
			expectNoLegacyPause(f.events);
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
		},
	);

	it.each([false, true])(
		"checks physical route usage after virtual selection, changed: %s",
		async (changed) => {
			const f = await fixture({ usage: 100 });
			await f.session.compact();
			f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
			f.setNormal(async () => answer("old route usage", 170_000));
			await f.session.prompt("first request after compaction");
			f.session.modelRuntime.resolveModel = async () => ({
				model: { ...model, id: changed ? "other-physical-model" : model.id },
				thinkingLevel: "off",
			});
			await f.session.setModel(virtualModel());
			f.requests.length = 0;
			f.setNormal(async () => answer("continued", 100));
			await f.session.prompt("virtual selection continuation");
			expectNoLegacyPause(f.events);
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
		},
	);

	it.each(["disabled", "uninstalled"] as const)(
		"uses actual response usage, not later appended context, at the native threshold (%s policy)",
		async (policy) => {
			const f = await fixture({ enabled: false, usage: 100, compaction: { reserveTokens: 40_000 } });
			if (policy === "disabled") f.session.setCompactionPolicy({ ...f.policy, enabled: () => false });
			f.setNormal(async () => answer("at the native boundary", 159_999));
			f.session.subscribe((event) => {
				if (event.type === "agent_end") {
					f.sm.appendCustomMessageEntry("late-context", "Context for a future request".repeat(50), false);
				}
			});
			await f.session.prompt("complete this request");
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
			expect(f.events.some((event) => event.type === "compaction_start")).toBe(false);
		},
	);

	it.each([false, true])(
		"waits for the actual virtual route before evaluating a new request's context budget (guard: %s)",
		async (enabled) => {
			const f = await fixture({ enabled, usage: 190_000 });
			const next = { ...model, id: "new-physical-model", provider: "other-provider" };
			f.session.modelRuntime.resolveModel = async (_selection, _messages, { reason }) => ({
				model: reason === "direct" ? model : next,
				thinkingLevel: "off",
			});
			await f.session.setModel(virtualModel());
			f.setNormal(async () => ({
				...answer("new route reply", 100),
				model: next.id,
				provider: next.provider,
			}));
			await f.session.prompt("route this to the other provider");
			expect(f.requests.map((request) => [request.summary, request.model.id])).toEqual([[false, next.id]]);
			expect(f.events.some((event) => event.type === "compaction_start")).toBe(false);
		},
	);

	it.each(["selection", "branch", "cancelled-branch", "policy", "reload"] as const)(
		"shows the current virtual route before its first reply and handles %s changes",
		async (change) => {
			const f = await fixture({ usage: 100 });
			await f.session.compact();
			f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
			f.setNormal(async () => answer("previous physical route", 100_000));
			await f.session.prompt("previous request");
			const previousUsage = f.session.getContextUsage();
			const previousLeaf = f.sm.getLeafId();
			if (!previousLeaf || !previousUsage) throw new Error("Missing previous request state");
			const nextModel = { ...model, id: "next-physical-model", contextWindow: 20_000 };
			f.session.modelRuntime.resolveModel = async () => ({ model: nextModel, thinkingLevel: "off" });
			const selection = virtualModel();
			await f.session.setModel(selection);
			f.requests.length = 0;
			let usageAtDispatch: ReturnType<AgentSession["getContextUsage"]>;
			f.setNormal(async () => {
				usageAtDispatch = f.session.getContextUsage();
				return { ...answer("route reply", 100), model: nextModel.id };
			});
			await f.session.prompt("pending input ".repeat(3_000));
			expectNoLegacyPause(f.events);
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
			const usage = f.session.getContextUsage();
			expect(usageAtDispatch?.contextWindow).toBe(nextModel.contextWindow);
			expect(usage?.contextWindow).toBe(nextModel.contextWindow);
			expect(usage?.tokens).toBeLessThan(20_000);
			expect(previousUsage.tokens).toBeGreaterThan(90_000);
			expect(usage?.percent).toBe(((usage?.tokens ?? 0) / nextModel.contextWindow) * 100);
			if (change === "cancelled-branch") {
				const runner = f.session.extensionRunner;
				const handlers = vi.spyOn(runner, "hasHandlers").mockReturnValue(true);
				const emit = vi.spyOn(runner, "emit").mockResolvedValue({ cancel: true } as never);
				try {
					expect(await f.session.navigateTree(previousLeaf)).toMatchObject({ cancelled: true });
					expect(f.session.getContextUsage()).toEqual(usage);
				} finally {
					handlers.mockRestore();
					emit.mockRestore();
				}
				return;
			}
			if (change === "selection") await f.session.setModel(selection);
			else if (change === "branch") {
				const pausedLeaf = f.sm.getLeafId();
				if (!pausedLeaf) throw new Error("Missing paused request leaf");
				await f.session.navigateTree(previousLeaf);
				expect(f.session.getContextUsage()).toEqual(previousUsage);
				await f.session.navigateTree(pausedLeaf);
			} else if (change === "policy") f.session.setCompactionPolicy(f.policy);
			else await f.session.reload();
			expect(f.session.getContextUsage()?.contextWindow).toBe(model.contextWindow);
			expect(f.session.getContextUsage()?.tokens).toBeLessThan(20_000);
		},
	);

	it.each(["stop", "error", "aborted", "zero"] as const)(
		"shows the dispatched virtual route after its first %s reply",
		async (result) => {
			const f = await fixture({ usage: 100 });
			await f.session.compact();
			f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
			f.setNormal(async () => answer("previous physical route", 100_000));
			await f.session.prompt("previous request");
			const nextModel = { ...model, id: "next-physical-model", contextWindow: 100_000 };
			f.session.modelRuntime.getPhysicalModel = (provider, id) =>
				provider === nextModel.provider && id === nextModel.id ? nextModel : model;
			f.session.modelRuntime.resolveModel = async () => ({ model: nextModel, thinkingLevel: "off" });
			await f.session.setModel(virtualModel());
			let usageAtDispatch: ReturnType<AgentSession["getContextUsage"]>;
			f.setNormal(async () => {
				usageAtDispatch = f.session.getContextUsage();
				return {
					...answer("new route reply", 40_000, result === "error" ? "401 denied" : undefined),
					model: nextModel.id,
					stopReason: result === "zero" ? "stop" : result,
					...(result === "zero" ? { usage: { ...answer("", 0).usage, output: 0, totalTokens: 0 } } : {}),
				};
			});
			await f.session.prompt("request on new route");
			expectNoLegacyPause(f.events);
			expect(usageAtDispatch?.contextWindow).toBe(nextModel.contextWindow);
			expect(usageAtDispatch?.tokens).toBeLessThan(20_000);
			expect(f.session.getContextUsage()?.contextWindow).toBe(nextModel.contextWindow);
			if (result === "stop") expect(f.session.getContextUsage()?.tokens).toBeGreaterThan(40_000);
			else expect(f.session.getContextUsage()?.tokens).toBeLessThan(20_000);
		},
	);

	it("uses fresh usage from the new model rather than permanently ignoring usage", async () => {
		const f = await fixture({ usage: 100 });
		await f.session.compact();
		f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
		await f.session.setModel({ ...model, id: "new-model" });
		f.setNormal(async () => ({ ...answer("new model usage", 170_000), model: "new-model" }));
		await f.session.prompt("new model request");
		expect(f.session.getContextUsage()?.tokens).toBeGreaterThan(160_000);
		f.requests.length = 0;
		await f.session.prompt("over threshold again");
		expectNoLegacyPause(f.events);
		expect(f.requests.map((request) => request.summary)).toEqual([false]);
	});

	it("dispatches an oversized projection after switching models without a host pause", async () => {
		const f = await fixture({ usage: 100 });
		await f.session.compact();
		f.session.settingsManager.applyOverrides({ compaction: { keepRecentTokens: 20_000 } });
		await f.session.setModel({ ...model, id: "new-model" });
		await f.session.prompt("new input ".repeat(100_000));
		expectNoLegacyPause(f.events);
		expect(f.requests.filter((request) => !request.summary)).toHaveLength(1);
	});

	it("saves input on normal routing failure and allows an ordinary manual retry", async () => {
		const f = await fixture({ usage: 100 });
		const route = vi.fn(async () => {
			throw new Error("401 router authentication failed");
		});
		f.session.modelRuntime.resolveModel = route;
		f.session.modelRuntime.getPhysicalModel = () => undefined;
		await f.session.setModel(virtualModel());
		await f.session.prompt("unique human requirement");
		expect(route).toHaveBeenCalledTimes(1);
		expect(f.requests).toEqual([]);
		expect(f.session.agent.getQueuedMessages()).toEqual([]);
		expect(f.session.isIdle).toBe(true);
		expectNoLegacyPause(f.events);
		expect(JSON.stringify(f.sm.buildSessionProjection().messages)).toContain("unique human requirement");
		const terminal = f.sm.getBranch().at(-1);
		if (terminal?.type !== "message" || terminal.message.role !== "assistant") throw Error("no failure");
		expect(terminal.message.errorMessage).toBe("401 router authentication failed");
		f.session.modelRuntime.resolveModel = async () => ({ model, thinkingLevel: "off" });
		await f.session.retryLastFailedTurn({ timestamp: terminal.message.timestamp, entryId: terminal.id });
		expect(f.requests).toHaveLength(1);
		expect(JSON.stringify(f.requests[0].messages).split("unique human requirement")).toHaveLength(2);
	});

	it("uses ordinary automatic retry for a transient route failure without duplicating a resumed batch", async () => {
		vi.useFakeTimers();
		try {
			const f = await fixture({ usage: 100 });
			await f.session.abort();
			await f.session.sendUserMessage("older queued instruction", { deliverAs: "followUp" });
			f.session.settingsManager.setRetryEnabled(true);
			const route = vi.fn().mockRejectedValueOnce(new Error("fetch failed")).mockResolvedValue({
				model,
				thinkingLevel: "off",
			});
			f.session.modelRuntime.resolveModel = route;
			f.session.modelRuntime.getPhysicalModel = () => undefined;
			await f.session.setModel(virtualModel());
			const running = f.session.prompt("newest human correction");
			await vi.advanceTimersByTimeAsync(10_000);
			await running;
			expect(route).toHaveBeenCalledTimes(2);
			expect(f.requests).toHaveLength(1);
			const text = JSON.stringify(f.requests[0].messages);
			expect(text.split("older queued instruction")).toHaveLength(2);
			expect(text.split("newest human correction")).toHaveLength(2);
			expect(text.indexOf("older queued instruction")).toBeLessThan(text.indexOf("newest human correction"));
			expect(f.session.agent.getQueuedMessages()).toEqual([]);
			expect(f.session.isIdle).toBe(true);
		} finally {
			vi.useRealTimers();
		}
	});

	it.each(["cancel", "model", "branch"] as const)(
		"preserves cancellation and reports routing errors after %s",
		async (operation) => {
			const f = await fixture({ usage: 100 });
			const target = f.sm.getBranch()[1].id;
			const entered = deferred<void>(),
				release = deferred<void>();
			f.session.modelRuntime.resolveModel = async () => {
				entered.resolve();
				await release.promise;
				throw new Error("late route failure");
			};
			await f.session.setModel(virtualModel());
			const running = f.session.prompt("retain rejected route input");
			await entered.promise;
			let stopping: Promise<void> | undefined;
			if (operation === "cancel") stopping = f.session.abort();
			else if (operation === "model") await f.session.setModel(model);
			else {
				f.sm.branch(target);
				f.session.refreshContext();
			}
			release.resolve();
			await running;
			await stopping;
			expect(f.requests).toEqual([]);
			if (operation === "cancel") {
				expect(
					f.events.some((event) => event.type === "message_end" && event.message.role === "assistant"),
				).toBe(false);
				expect(f.session.getFollowUpMessages()).toEqual(["retain rejected route input"]);
			} else {
				expect(JSON.stringify(f.sm.buildSessionProjection().messages)).toContain("late route failure");
				expect(f.session.getFollowUpMessages()).toEqual([]);
			}
			expectNoLegacyPause(f.events);
			expect(f.session.isIdle).toBe(true);
		},
	);

	it.each([false, true])(
		"clears queued input after a model change without resurrecting it, branch changed: %s",
		async (branch) => {
			const f = await fixture({ usage: 100 });
			const target = f.sm.getBranch()[1].id;
			const prepare = f.session.agent.prepareRequest;
			let change = true;
			f.session.agent.prepareRequest = async (request, signal) => {
				const update = await prepare?.(request, signal);
				if (change) {
					change = false;
					await f.session.setModel({ ...model, contextWindow: 1_000_000 });
				}
				return update ?? undefined;
			};
			await f.session.prompt("withdraw this paused directive");
			expectNoLegacyPause(f.events);
			expect(JSON.stringify(f.requests[0].messages)).toContain("withdraw this paused directive");
			await f.session.abort();
			await f.session.sendUserMessage("withdraw queued directive", { deliverAs: "followUp" });
			if (branch) await f.session.navigateTree(target);
			expect(f.session.clearQueue().followUp).toEqual(["withdraw queued directive"]);
			f.session.clearQueue();
			await f.session.prompt("new instruction replaces withdrawn draft");
			const text = JSON.stringify(f.requests.at(-1)?.messages);
			expect(text).not.toContain("withdraw queued directive");
			expect(text).toContain("new instruction replaces withdrawn draft");
			expect(text).toContain("old 0");
			expect(JSON.stringify(f.sm.getEntries())).toContain("withdraw this paused directive");
			expect(f.session.agent.getQueuedMessages()).toEqual([]);
		},
	);

	it("can retry a model error after idle manual compaction", async () => {
		const f = await fixture({ usage: 100 });
		f.setNormal(async () => answer("", 0, "fetch failed"));
		await f.session.prompt("inspect the project");
		const terminal = f.sm.getBranch().at(-1);
		if (terminal?.type !== "message" || terminal.message.role !== "assistant") throw Error("no failure");
		await f.session.compact();
		f.setNormal(async () => answer("manual recovery success"));
		const before = f.requests.filter((request) => !request.summary).length;
		await f.session.retryLastFailedTurn({ timestamp: terminal.message.timestamp, entryId: terminal.id });
		expect(f.requests.filter((request) => !request.summary)).toHaveLength(before + 1);
		expectNoLegacyPause(f.events);
		expect(f.session.isIdle).toBe(true);
	});

	it.each(["guard", "sdk", "uninstalled"] as const)(
		"allows native automatic wakeups after idle manual compaction with control disabled: %s",
		async (disabled) => {
			const f = await fixture({
				usage: 100,
				native: disabled !== "sdk",
				enabled: disabled !== "uninstalled",
			});
			if (disabled === "guard") f.policy.enabled = () => false;
			await f.session.compact();
			const before = f.requests.length;
			await f.session.sendUserMessage("automatic native wake", { deliverAs: "followUp" });
			expect(f.requests).toHaveLength(before + 1);
			expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("automatic native wake");
			expect(f.session.agent.getQueuedMessages()).toEqual([]);
		},
	);

	it("does not unfreeze a real user stop through manual compaction", async () => {
		const f = await fixture({ usage: 100 });
		await f.session.abort();
		await f.session.compact();
		const before = f.requests.length;
		await f.session.sendUserMessage("automatic wake after user stop", { deliverAs: "followUp" });
		expect(f.requests).toHaveLength(before);
		expect(f.session.getFollowUpMessages()).toEqual(["automatic wake after user stop"]);
		await f.session.prompt("human resumes after stop");
		expect(f.requests).toHaveLength(before + 1);
		expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("automatic wake after user stop");
	});

	it("rejects an error retry after a real stop without omitting the failed response", async () => {
		const f = await fixture({ usage: 100 });
		f.setNormal(async () => answer("", 0, "fetch failed"));
		await f.session.prompt("failing request");
		const terminal = f.sm.getBranch().at(-1);
		if (terminal?.type !== "message" || terminal.message.role !== "assistant") throw Error("no failure");
		await f.session.abort();
		const before = f.sm.getEntries().length;
		await expect(
			f.session.retryLastFailedTurn({ timestamp: terminal.message.timestamp, entryId: terminal.id }),
		).rejects.toThrow("send a new message");
		expect(f.sm.getEntries()).toHaveLength(before);
		expect(f.requests).toHaveLength(1);
	});
});

describe("request boundary compaction", () => {
	it.each([1_000_000, 200_000, 64_000, 32_000])("takes the earlier trigger at window %i", (window) => {
		const limit = Math.min(Math.ceil(window * 0.8), window - 16_384 + 1);
		const decision = (tokens: number) =>
			decideRequestCompaction({ tokens, contextWindow: window, reserveTokens: 16_384, thresholdPct: 80 });
		expect(decision(limit - 1).trigger).toBe(false);
		expect(decision(limit)).toEqual({ trigger: true, thresholdTokens: limit });
	});

	it("compacts before the first request and keeps the native settings unchanged", async () => {
		const f = await fixture();
		const settings = f.session.settingsManager.getSettings();
		await f.session.prompt("new request");
		expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
		expect(f.events.findIndex((e) => e.type === "compaction_end")).toBeLessThan(
			f.events.findIndex((e) => e.type === "agent_settled"),
		);
		expectNoLegacyPause(f.events);
		expect(f.session.settingsManager.getSettings()).toEqual(settings);
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("continues the original request after permanent summary failure without a host pause", async () => {
		const f = await fixture();
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("modify configuration");
		expect(f.sm.getBranch().some((e) => e.type === "compaction")).toBe(false);
		expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
		expect(JSON.stringify(f.requests[1].messages).split("modify configuration")).toHaveLength(2);
		expect(
			f.events.some((event) => event.type === "compaction_end" && event.errorMessage?.includes("401")),
		).toBe(true);
		expect(f.session.getFollowUpMessages()).toEqual([]);
		expectNoLegacyPause(f.events);
		expect(f.events.at(-1)?.type).toBe("agent_settled");
		expect(f.session.isIdle).toBe(true);
	});

	it.each(["creation", "result"] as const)(
		"does not retry a thrown summary %s failure when retries are disabled",
		async (fault) => {
			const f = await fixture();
			let attempts = 0;
			f.setSummary(async () => {
				attempts++;
				if (fault === "creation") throw new Error("fetch failed");
				return answer("unused summary");
			});
			if (fault === "result") {
				const stream = f.session.agent.streamFunction;
				f.session.agent.streamFunction = async (...args) => {
					const result = await stream(...args);
					if (JSON.stringify(args[1].messages[0]).includes("context summarization assistant")) {
						result.result = async () => {
							throw new Error("fetch failed");
						};
					}
					return result;
				};
			}
			await f.session.prompt("continue");
			expect(attempts).toBe(1);
			expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
			expect(f.events.some((e) => e.type === "summarization_retry_scheduled")).toBe(false);
			expectNoLegacyPause(f.events);
		},
	);

	it("attempts compaction before dispatching an oversized first input", async () => {
		const f = await fixture({ usage: 100 });
		const input = "x".repeat(650_000);
		await f.session.prompt(input);
		expectSingleSummaryBeforeDispatch(f.requests);
		expect(
			f.events.filter((e) => e.type === "compaction_start" || e.type === "compaction_end").map((e) => e.type),
		).toEqual(["compaction_start", "compaction_end"]);
		expect(f.sm.getBranch().filter((e) => e.type === "compaction")).toHaveLength(1);
		expect(JSON.stringify(f.requests.at(-1)?.messages).split(input)).toHaveLength(2);
		expectNoLegacyPause(f.events);
	});

	it("does not auto-compact or pause when the native switch is off", async () => {
		const f = await fixture({ native: false });
		await f.session.prompt("continue");
		expect(f.requests.map((r) => r.summary)).toEqual([false]);
		expectNoLegacyPause(f.events);
	});

	it("does not retry the first split-summary part when retries are disabled", async () => {
		const f = await fixture({ split: true });
		let attempts = 0;
		f.setSummary(async () => {
			attempts++;
			return answer("", 0, "fetch failed");
		});
		await f.session.prompt("continue");
		expect(attempts).toBe(1);
		expect(f.sm.getBranch().filter((e) => e.type === "compaction")).toHaveLength(0);
		expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
		expect(f.events.some((e) => e.type === "summarization_retry_scheduled")).toBe(false);
	});

	it("honors larger original reserves and exact threshold edges without inventing an unknown window", () => {
		expect(
			decideRequestCompaction({
				tokens: 140_000,
				contextWindow: 200_000,
				reserveTokens: 60_000,
				thresholdPct: 80,
			}).trigger,
		).toBe(false);
		expect(
			decideRequestCompaction({
				tokens: 140_001,
				contextWindow: 200_000,
				reserveTokens: 60_000,
				thresholdPct: 80,
			}).trigger,
		).toBe(true);
		expect(
			decideRequestCompaction({
				tokens: 200_000,
				contextWindow: 200_000,
				reserveTokens: 0,
				thresholdPct: 100,
			}).trigger,
		).toBe(true);
		expect(
			decideRequestCompaction({ tokens: 1_000, contextWindow: 0, reserveTokens: 100, thresholdPct: 80 })
				.trigger,
		).toBe(false);
	});

	it.each([false, true])(
		"checks between tool results without repeating the tool, virtual: %s",
		async (virtual) => {
			const execute = vi.fn(async () => ({
				content: [{ type: "text" as const, text: "tool result" }],
				details: {},
			}));
			const f = await fixture({
				usage: 100,
				tools: [{ name: "probe", label: "Probe", description: "test", parameters: Type.Object({}), execute }],
			});
			if (virtual) {
				f.session.modelRuntime.resolveModel = async () => ({ model, thinkingLevel: "off" });
				await f.session.setModel(virtualModel());
			}
			let responses = 0;
			f.setNormal(async () => {
				const turn = responses++;
				if (turn >= 2) return answer("finished");
				return {
					...answer("", turn === 0 ? 100 : 170_000),
					stopReason: "toolUse",
					content: [{ type: "toolCall", id: `probe-${turn}`, name: "probe", arguments: {} }],
				};
			});
			await f.session.prompt("use probe");
			expect(execute).toHaveBeenCalledTimes(2);
			expect(f.requests.slice(0, 2).map((r) => r.summary)).toEqual([false, false]);
			expectSingleSummaryBeforeDispatch(f.requests.slice(2));
			const timeline = f.events.flatMap((e) =>
				e.type === "tool_execution_end" || e.type === "compaction_start" || e.type === "compaction_end"
					? [e.type]
					: [],
			);
			expect(timeline).toEqual([
				"tool_execution_end",
				"tool_execution_end",
				"compaction_start",
				"compaction_end",
			]);
			expect(f.sm.getBranch().filter((e) => e.type === "compaction")).toHaveLength(1);
		},
	);

	it("does not commit the first half of a split summary when the second half fails", async () => {
		const f = await fixture({ split: true });
		let parts = 0;
		f.setSummary(async () => (++parts === 1 ? answer("history summary") : answer("", 0, "401 Unauthorized")));
		await f.session.prompt("continue");
		expect(parts).toBe(2);
		expect(f.sm.getBranch().filter((entry) => entry.type === "compaction")).toEqual([]);
		expectNoLegacyPause(f.events);
		expect(f.requests.map((r) => r.summary)).toEqual([true, true, false]);
	});

	it("dispatches an oversized input after successful compaction without a host pause", async () => {
		const f = await fixture();
		await f.session.prompt("x".repeat(650_000));
		expectNoLegacyPause(f.events);
		expect(f.sm.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
		expect(JSON.stringify(f.requests[1].messages)).toContain("x".repeat(650_000));
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("stops an in-flight summary without committing it or dispatching the request", async () => {
		const f = await fixture();
		const entered = deferred<void>();
		const release = deferred<void>();
		f.setSummary(async () => {
			entered.resolve();
			await release.promise;
			return answer("late summary");
		});
		const running = f.session.prompt("continue");
		await entered.promise;
		const stopped = f.session.abort();
		release.resolve();
		await running;
		await stopped;
		expect(f.session.isIdle).toBe(true);
		expect(f.sm.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		expect(f.requests.map((r) => r.summary)).toEqual([true]);
		expectNoLegacyPause(f.events);
	});

	it("consumes queued messages after overflow recovery failure without a host pause", async () => {
		const f = await fixture({ usage: 100 });
		let sent = false;
		f.setNormal(async () => {
			if (sent) return answer("queued response");
			sent = true;
			f.session.agent.followUp({ role: "user", content: "queued", timestamp: Date.now() });
			return answer("", 0, "Your input exceeds the context window of this model");
		});
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("continue");
		expectNoLegacyPause(f.events);
		expect(f.requests.filter((r) => !r.summary)).toHaveLength(3);
		expect(JSON.stringify(f.requests.at(-1)?.messages).split('queued"')).toHaveLength(2);
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("allows native compaction after a completed response exceeds the window", async () => {
		const f = await fixture({ usage: 100 });
		f.setNormal(async () => answer("complete", 210_000));
		await f.session.prompt("continue");
		expect(f.requests.map((r) => r.summary)).toEqual([false, true]);
		expectNoLegacyPause(f.events);
	});

	it("commits a summary if the model changes before commit", async () => {
		const f = await fixture();
		f.setSummary(async () => {
			await f.session.setModel({ ...model, contextWindow: 1_000_000 });
			return answer("summary for old model");
		});
		await f.session.prompt("continue");
		expect(f.sm.getBranch().some((e) => e.type === "compaction")).toBe(true);
		expectNoLegacyPause(f.events);
		expect(f.requests.map((r) => r.summary)).toEqual([true, false]);
	});

	it("keeps duplicate directives separate across failed recovery attempts", async () => {
		const f = await fixture();
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("same directive");
		await f.session.prompt("same directive");
		expect(f.session.getFollowUpMessages()).toEqual([]);
		const normal = f.requests.filter((request) => !request.summary);
		expect(normal).toHaveLength(2);
		expect(JSON.stringify(normal[1].messages).match(/same directive/g)).toHaveLength(2);
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("commits a summary if the branch changes before commit", async () => {
		const f = await fixture();
		const first = f.sm.getBranch()[0].id;
		f.setSummary(async () => {
			f.sm.branch(first);
			return answer("old branch summary");
		});
		await f.session.prompt("continue");
		expect(f.sm.getEntries().some((e) => e.type === "compaction")).toBe(true);
		expectNoLegacyPause(f.events);
	});

	it("reports no pause or queue after failure and allows idle GC", async () => {
		const f = await fixture();
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("pending");
		const backend = new PiBackend({ projectTrust: false, permissionGates: false });
		const registry = (backend as unknown as { registry: SessionRegistry }).registry;
		registry.add({
			session: f.session,
			cwd: f.sm.getCwd(),
			modeRef: { current: "default" },
			unsubscribe: () => {},
			gate: { dispose: () => {} },
			dialogs: { dispose: () => {} },
		} as never);
		const count = f.requests.length;
		expectNoLegacyPause(f.events);
		const [summary] = backend.getLoadedSessions();
		expect(summary).toMatchObject({ streaming: false, compacting: false, pendingMessages: [] });
		expect(summary.compactionPause).toBeUndefined();
		expect(backend.getSessionBaseline(f.session.sessionId).transcript).toMatchObject({
			compactionPause: null,
			pendingMessages: [],
		});
		expect(await backend.closeSession(f.session.sessionId, "gc")).toEqual({ closed: true });
		expect(f.requests).toHaveLength(count);
		registry.delete(f.session.sessionId);
		backend.dispose();
	});

	it("consumes queued corrections and attachments once during a summary", async () => {
		const f = await fixture();
		const image = { type: "image" as const, data: "isolated-image-payload", mimeType: "image/png" };
		const entered = deferred<void>();
		const release = deferred<void>();
		f.setSummary(async () => {
			entered.resolve();
			await release.promise;
			return answer("short summary");
		});
		const running = f.session.prompt("original instruction");
		await entered.promise;
		f.session.agent.followUp({
			role: "user",
			timestamp: Date.now(),
			content: [{ type: "text", text: "attachment" }, image],
		});
		await f.session.prompt("latest correction", { streamingBehavior: "followUp" });
		release.resolve();
		await running;
		const normal = f.requests.filter((r) => !r.summary);
		const text = JSON.stringify(normal.at(-1)?.messages);
		for (const value of ["original instruction", "attachment", image.data, "latest correction"]) {
			expect(text.split(value)).toHaveLength(2);
		}
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("reads original settings after save/reload and model switches without retained overrides", async () => {
		const f = await fixture({ usage: 100 });
		const manager = f.session.settingsManager;
		manager.applyOverrides({ compaction: { reserveTokens: 99_000 } });
		manager.setDefaultThinkingLevel("off");
		expect(manager.getCompactionSettings(model).reserveTokens).toBe(16_384);
		await manager.reload();
		expect(manager.getCompactionSettings(model).reserveTokens).toBe(16_384);
		await f.session.setModel({ ...model, contextWindow: 1_000_000 });
		await f.session.prompt("larger window");
		expect(f.requests.map((r) => r.summary)).toEqual([false]);
		expect(manager.getCompactionSettings(model).reserveTokens).toBe(16_384);
		expect(manager.getRetrySettings().enabled).toBe(false);
	});

	it("keeps explicit overflow recovery bounded even if the retried normal request still overflows", async () => {
		const f = await fixture({ usage: 100 });
		f.setNormal(async () => answer("", 0, "Your input exceeds the context window of this model"));
		await f.session.prompt("continue");
		expect(f.requests.filter((r) => !r.summary)).toHaveLength(2);
		expect(f.sm.getBranch().filter((e) => e.type === "compaction")).toHaveLength(1);
		expectNoLegacyPause(f.events);
	});

	it("keeps an already dispatched input after clearing the queue during preparation", async () => {
		const f = await fixture();
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("withdraw this directive");
		f.setSummary(async () => answer("short summary"));
		const prepare = f.session.agent.prepareRequest;
		let clear = true;
		f.session.agent.prepareRequest = async (request, signal) => {
			const update = await prepare?.(request, signal);
			if (clear) {
				clear = false;
				f.session.clearQueue();
			}
			return update ?? undefined;
		};
		await f.session.prompt("resume");
		expect(f.session.getFollowUpMessages()).toEqual([]);
		await f.session.prompt("inspect only");
		expect(f.requests.at(-1)?.summary).toBe(false);
		expect(JSON.stringify(f.requests.at(-1)?.messages).split("withdraw this directive")).toHaveLength(2);
	});

	it("dispatches after a model change during asynchronous request preparation", async () => {
		const f = await fixture({ usage: 100 });
		const prepare = f.session.agent.prepareRequest;
		f.session.agent.prepareRequest = async (request, signal) => {
			const update = await prepare?.(request, signal);
			await f.session.setModel({ ...model, contextWindow: 1_000_000 });
			return update ?? undefined;
		};
		await f.session.prompt("continue");
		expect(f.requests).toHaveLength(1);
		expect(JSON.stringify(f.requests[0].messages)).toContain("continue");
		expectNoLegacyPause(f.events);
		expect(f.session.getFollowUpMessages()).toEqual([]);
	});

	it("retains next-turn and steering custom payloads across a failed preparation", async () => {
		const f = await fixture();
		await f.session.sendCustomMessage(
			{ customType: "fixture", content: "next-turn evidence", display: false, details: { marker: 1 } },
			{ deliverAs: "nextTurn" },
		);
		f.session.agent.steer({
			role: "user",
			content: [{ type: "text", text: "steering evidence" }],
			timestamp: Date.now(),
		});
		f.setSummary(async () => answer("", 0, "401 Unauthorized"));
		await f.session.prompt("pending user");
		const requests = f.requests.filter((request) => !request.summary);
		for (const text of ["next-turn evidence", "steering evidence", "pending user"]) {
			expect(JSON.stringify(requests.at(-1)?.messages).split(text)).toHaveLength(2);
		}
		expect(f.session.agent.getQueuedMessages()).toEqual([]);
	});

	it.each(["reload", "dispose"] as const)("handles %s while a summary is in flight", async (operation) => {
		const f = await fixture();
		let entered = () => {};
		const started = new Promise<void>((resolve) => {
			entered = resolve;
		});
		let release = () => {};
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		f.setSummary(async () => {
			entered();
			await gate;
			return answer("late summary");
		});
		const running = f.session.prompt("pending");
		await started;
		try {
			if (operation === "reload")
				await expect(f.session.reload()).rejects.toThrow(/finish before reloading/i);
			else f.session.dispose();
		} finally {
			release();
		}
		if (operation === "dispose") await expect(running).rejects.toThrow("Session is disposed");
		else await running;
		if (operation === "reload") {
			expect(f.sm.getEntries().some((entry) => entry.type === "compaction")).toBe(true);
			expect(f.requests.filter((request) => !request.summary)).toHaveLength(1);
			expect(f.events.at(-1)?.type).toBe("agent_settled");
		} else {
			expect(f.sm.getEntries().some((entry) => entry.type === "compaction")).toBe(false);
			expect(f.requests.filter((request) => !request.summary)).toEqual([]);
		}
	});
	it("keeps custom wakeups after stop frozen without starting or spinning a run", async () => {
		const f = await fixture({ usage: 100 });
		await f.session.prompt("first");
		await f.session.abort();
		let endings = 0;
		// Make a regression fail rather than leave the worker in an unbounded microtask loop.
		const off = f.session.subscribe((event) => {
			if (event.type === "agent_end" && ++endings === 5) void f.session.abort();
		});
		const calls = f.requests.length;
		try {
			await f.session.sendCustomMessage(
				{ customType: "fixture", content: "automatic wake", display: false, details: { marker: 1 } },
				{ triggerTurn: true },
			);
		} finally {
			off();
		}
		expect(endings).toBe(0);
		expect(f.requests).toHaveLength(calls);
		expect(f.session.isIdle).toBe(true);
		expect(f.session.agent.getQueuedMessages()).toMatchObject([{ role: "custom", details: { marker: 1 } }]);
		await f.session.prompt("human resumes");
		expect(f.requests).toHaveLength(calls + 1);
		expect(JSON.stringify(f.requests.at(-1)?.messages)).toContain("automatic wake");
		expect(f.session.agent.getQueuedMessages()).toEqual([]);
	});

	it.each([false, true])(
		"preserves duplicate inputs and attachments after model and branch changes: %s",
		async (changeBranch) => {
			const f = await fixture({ usage: 100 });
			const target = f.sm.getBranch()[1].id;
			const prepare = f.session.agent.prepareRequest;
			let change = true;
			f.session.agent.prepareRequest = async (request, signal) => {
				const update = await prepare?.(request, signal);
				if (change) {
					change = false;
					await f.session.setModel({ ...model, contextWindow: 1_000_000 });
				}
				return update ?? undefined;
			};
			await f.session.prompt("retain this directive");
			expectNoLegacyPause(f.events);
			const image = { type: "image" as const, data: "isolated-image-data", mimeType: "image/png" };
			f.session.agent.followUp({
				role: "user",
				content: [{ type: "text", text: "retain this directive" }, image],
				timestamp: Date.now(),
			});
			if (changeBranch) await f.session.navigateTree(target);
			await f.session.prompt("latest correction");
			const normal = f.requests.filter((request) => !request.summary);
			expect(normal).toHaveLength(2);
			const text = JSON.stringify(normal[1].messages);
			expect(text.split("retain this directive")).toHaveLength(changeBranch ? 2 : 3);
			expect(text).toContain(image.data);
			expect(text.indexOf("retain this directive")).toBeLessThan(text.indexOf("latest correction"));
			expect(f.session.agent.getQueuedMessages()).toEqual([]);
		},
	);

	it("accepts virtual router state updates and routes each normal request only once", async () => {
		const f = await fixture({ usage: 100 });
		let count = 0;
		const route = vi.fn(async () => ({ model, thinkingLevel: "off" as const, state: { count: ++count } }));
		f.session.modelRuntime.resolveModel = route;
		await f.session.setModel(virtualModel());
		await f.session.prompt("first routed request");
		await f.session.prompt("second routed request");
		expectNoLegacyPause(f.events);
		expect(f.requests.map((request) => request.summary)).toEqual([false, false]);
		expect(route).toHaveBeenCalledTimes(2);
		expect(f.requests.every((request) => request.model.id === model.id)).toBe(true);
		expect(
			f.sm
				.getBranch()
				.filter((entry) => entry.type === "custom" && entry.customType === "pi.virtual-model-state"),
		).toHaveLength(2);
	});

	it.each([false, true])(
		"uses the routed physical window and model-specific reserves: %s",
		async (override) => {
			const f = await fixture({
				usage: override ? 145_000 : 170_000,
				compaction: override
					? {
							modelOverrides: { "test/request-test": { reserveTokens: 60_000, keepRecentTokens: 100 } },
						}
					: undefined,
			});
			const route = vi.fn(async () => ({ model, thinkingLevel: "off" as const }));
			f.session.modelRuntime.resolveModel = route;
			await f.session.setModel(virtualModel());
			const original = f.session.settingsManager.getSettings();
			const evaluate = vi.spyOn(f.policy, "evaluate");
			await f.session.prompt("routed request over the effective line");
			expect(f.requests.map((request) => request.summary)).toEqual([true, false]);
			expect(evaluate).toHaveBeenCalledWith(
				expect.objectContaining({
					contextWindow: 200_000,
					settings: expect.objectContaining({ reserveTokens: override ? 60_000 : 16_384 }),
				}),
			);
			expect(route).toHaveBeenCalledTimes(2); // normal request + its independent summary
			expect(f.session.settingsManager.getSettings()).toEqual(original);
			expect(f.sm.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		},
	);

	it.each(["cancel", "model", "branch"] as const)(
		"preserves cancellation and otherwise dispatches a virtual route after %s during routing",
		async (operation) => {
			const f = await fixture({ usage: 100 });
			const target = f.sm.getBranch()[1].id;
			const entered = deferred<void>(),
				release = deferred<void>();
			f.session.modelRuntime.resolveModel = async () => {
				entered.resolve();
				await release.promise;
				return { model, thinkingLevel: "off", state: { stale: true } };
			};
			await f.session.setModel(virtualModel());
			const running = f.session.prompt("pending routed input");
			await entered.promise;
			let stopping: Promise<void> | undefined;
			if (operation === "cancel") stopping = f.session.abort();
			else if (operation === "model") await f.session.setModel({ ...model, contextWindow: 1_000_000 });
			else {
				f.sm.branch(target);
				f.session.refreshContext();
			}
			release.resolve();
			await running;
			await stopping;
			expect(f.requests).toHaveLength(operation === "cancel" ? 0 : 1);
			expect(f.session.isIdle).toBe(true);
			expectNoLegacyPause(f.events);
			if (operation === "cancel") expect(f.session.getFollowUpMessages()).toContain("pending routed input");
			else expect(JSON.stringify(f.requests[0].messages)).toContain("pending routed input");
		},
	);

	it.each(["auth", "route"] as const)(
		"reports thrown %s preparation failures without scheduled retries when disabled",
		async (phase) => {
			const f = await fixture();
			let preparations = 0;
			if (phase === "auth") {
				const { streamSimple } = await import("@earendil-works/pi-ai/compat");
				f.session.agent.streamFunction = streamSimple;
				f.session.modelRuntime.getAuth = async () => {
					preparations++;
					throw new Error("fetch failed");
				};
			} else {
				f.session.modelRuntime.resolveModel = async (_model, _messages, options) => {
					if (options.reason === "direct") {
						preparations++;
						throw new Error("fetch failed");
					}
					return { model, thinkingLevel: "off" };
				};
				await f.session.setModel(virtualModel());
			}
			await f.session.prompt("temporary summary preparation failure");
			// Missing normal-request auth leaves a failed response whose post-run
			// budget is checked separately; the routed normal response succeeds.
			const expected = phase === "auth" ? 2 : 1;
			expect(preparations).toBe(expected);
			expect(f.events.filter((event) => event.type === "compaction_start")).toHaveLength(expected);
			expect(
				f.events.filter(
					(event) => event.type === "compaction_end" && event.errorMessage?.includes("fetch failed"),
				),
			).toHaveLength(expected);
			expect(f.events.some((event) => event.type === "summarization_retry_scheduled")).toBe(false);
			expectNoLegacyPause(f.events);
			expect(f.sm.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		},
	);

	it("uses one summary route for both parts of a successful split summary", async () => {
		const f = await fixture({ split: true });
		let preparations = 0;
		f.session.modelRuntime.resolveModel = async (_model, _messages, options) => {
			if (options.reason === "direct") preparations++;
			return { model, thinkingLevel: "off" };
		};
		await f.session.setModel(virtualModel());
		await f.session.prompt("split routed summary");
		expect(preparations).toBe(1);
		expect(requestParts(f.requests)).toEqual(["history", "turn prefix", "dispatch"]);
		expect(f.sm.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expectNoLegacyPause(f.events);
	});

	it("reports permanent summary route failure and continues the normal request", async () => {
		const f = await fixture();
		let preparations = 0;
		f.session.modelRuntime.resolveModel = async (_model, _messages, options) => {
			if (options.reason === "direct") {
				preparations++;
				throw new Error("401 Unauthorized");
			}
			return { model, thinkingLevel: "off" };
		};
		await f.session.setModel(virtualModel());
		await f.session.prompt("summary preparation should stop");
		expect(preparations).toBe(1);
		expect(f.events.filter((event) => event.type === "compaction_end")).toEqual([
			expect.objectContaining({
				errorMessage: expect.stringContaining("401 Unauthorized"),
				willRetry: false,
			}),
		]);
		expect(f.requests.map((request) => request.summary)).toEqual([false]);
		expect(f.session.isIdle).toBe(true);
		expectNoLegacyPause(f.events);
	});

	it("checks the physical route after overflow recovery without a second compaction", async () => {
		// Retain recent complete turns, not just the input and a variable-length prompt section.
		const f = await fixture({ usage: 100, compaction: { keepRecentTokens: 500 } });
		const reasons: string[] = [];
		f.session.modelRuntime.resolveModel = async (_model, _messages, options) => {
			reasons.push(options.reason);
			return { model, thinkingLevel: "off" };
		};
		await f.session.setModel(virtualModel());
		let normal = 0;
		f.setNormal(async () =>
			normal++ === 0
				? answer("", 0, "Your input exceeds the context window of this model")
				: answer("recovered"),
		);
		await f.session.prompt("overflow routed request");
		expect(reasons).toEqual(["user", "direct", "retry"]);
		expect(f.events.filter((event) => event.type === "compaction_start")).toHaveLength(1);
		expect(requestParts(f.requests)).toEqual(["dispatch", "history", "dispatch"]);
		expect(f.sm.getBranch().filter((entry) => entry.type === "compaction")).toHaveLength(1);
		expectNoLegacyPause(f.events);
	});

	it("does not commit a summary after its slow route ignores cancellation and returns late", async () => {
		const f = await fixture();
		const entered = deferred<void>(),
			release = deferred<void>();
		f.session.modelRuntime.resolveModel = async (_model, _messages, options) => {
			if (options.reason === "direct") {
				entered.resolve();
				await release.promise;
			}
			return { model, thinkingLevel: "off" };
		};
		await f.session.setModel(virtualModel());
		const running = f.session.prompt("summary route cancellation");
		await entered.promise;
		const stopping = f.session.abort();
		release.resolve();
		await running;
		await stopping;
		expect(f.requests.map((request) => request.summary)).toEqual([true]);
		expect(f.sm.getBranch().some((entry) => entry.type === "compaction")).toBe(false);
		expect(f.events.some((event) => event.type === "summarization_retry_scheduled")).toBe(false);
		expectNoLegacyPause(f.events);
		expect(f.session.isIdle).toBe(true);
	});
	it.each(["sdk", "guard", "uninstalled"] as const)(
		"keeps virtual routing compatible when host control is disabled: %s",
		async (disabled) => {
			const f = await fixture({ native: disabled !== "sdk", enabled: disabled !== "uninstalled" });
			if (disabled === "guard") f.policy.enabled = () => false;
			const route = vi.fn(async () => ({ model, thinkingLevel: "off" as const, state: { valid: true } }));
			f.session.modelRuntime.resolveModel = route;
			await f.session.setModel(virtualModel());
			await f.session.prompt("native routed request");
			expect(route).toHaveBeenCalledTimes(1);
			expect(f.requests.map((request) => request.summary)).toEqual([false]);
			expectNoLegacyPause(f.events);
		},
	);
});
