import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	getAgentDir,
	type InlineExtension,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { afterEach, assert, expect, it, vi } from "vitest";
import { admitScheduled, cancelScheduled, scheduledRunId } from "../src/schedule/admission";
import { scheduleInstance } from "./helpers/schedule-instance";

const model: Model<"openai-completions"> = {
	id: "initial",
	name: "Synthetic model",
	provider: "test",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128_000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
	try {
		for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
	} finally {
		vi.unstubAllEnvs();
	}
});

async function fixture(extension?: InlineExtension) {
	const fixtureRoot = scheduleInstance();
	cleanups.push(() => rmSync(fixtureRoot, { recursive: true, force: true }));
	const agentDir = join(fixtureRoot, "agent");
	const cwd = join(fixtureRoot, "project");
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	expect(getAgentDir()).toBe(agentDir);
	const manager = SessionManager.create(cwd);
	expect(dirname(manager.getSessionDir())).toBe(join(agentDir, "sessions"));
	const file = manager.getSessionFile();
	assert(file);
	expect(dirname(file)).toBe(manager.getSessionDir());
	mkdirSync(cwd);
	mkdirSync(agentDir, { recursive: true });
	const settingsManager = SettingsManager.inMemory({
		followUpMode: "all",
		compaction: { enabled: false, keepRecentTokens: 1 },
		retry: { enabled: false },
		cacheWarming: "off",
	});
	const resourceLoader = new DefaultResourceLoader({
		cwd,
		agentDir,
		settingsManager,
		noExtensions: true,
		extensionFactories: extension ? [extension] : [],
		noSkills: true,
		noPromptTemplates: true,
		noThemes: true,
		noContextFiles: true,
	});
	await resourceLoader.reload();
	const { session } = await createAgentSession({
		cwd,
		agentDir,
		model,
		settingsManager,
		resourceLoader,
		noTools: "all",
		sessionManager: manager,
		modelRuntime: {
			getModel: () => model,
			hasConfiguredAuth: () => true,
			checkAuth: async () => ({ type: "api_key", key: "synthetic" }),
			getAuth: async () => undefined,
		} as unknown as ModelRuntime,
	});
	session.setCompactionPolicy({
		enabled: () => false,
		evaluate: () => ({ trigger: false, thresholdTokens: 0 }),
	});
	type Request = { modelId: string; users: string[] };
	const requests: Request[] = [];
	const reasoning: unknown[] = [];
	const firstReply = Promise.withResolvers<void>();
	cleanups.push(async () => {
		firstReply.resolve();
		await session.abort();
		session.dispose();
	});
	session.agent.streamFunction = async (selection, context, options) => {
		reasoning.push(options?.reasoning);
		requests.push({
			modelId: selection.id,
			users: context.messages.flatMap((m) =>
				m.role !== "user"
					? []
					: typeof m.content === "string"
						? [m.content]
						: m.content.flatMap((block) => (block.type === "text" ? [block.text] : [])),
			),
		});
		if (requests.length === 1) await firstReply.promise;
		const stream = createAssistantMessageEventStream();
		stream.push({
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				api: selection.api,
				provider: selection.provider,
				model: selection.id,
				timestamp: Date.now(),
				stopReason: "stop",
				content: [{ type: "text", text: "done" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		return stream;
	};
	return { session, file, requests, reasoning, firstReply };
}

it("busy session consumes unchanged timer instructions together, after preparing against current settings", async () => {
	const { session, file, requests, reasoning, firstReply } = await fixture();
	const original = session.prompt("manual original");
	await vi.waitFor(() => expect(requests).toHaveLength(1));
	const prepared: string[] = [];
	const rejected = vi.fn();
	let selectedModel = model;
	for (const runId of ["one", "two"]) {
		await admitScheduled(session, {
			runId,
			text: `/${runId} unchanged`,
			rejected,
			prepare: async () => {
				prepared.push(runId);
				await session.setModel(selectedModel);
				session.setThinkingLevel("high");
			},
		});
	}
	expect(prepared).toEqual([]);
	selectedModel = { ...model, id: "changed-while-queued", reasoning: true };
	await session.followUp("manual follow-up");
	firstReply.resolve();
	await original;
	expect(prepared).toEqual(["one", "two"]);
	expect(rejected).not.toHaveBeenCalled();
	expect(requests).toEqual([
		{ modelId: "initial", users: ["manual original"] },
		{
			modelId: "changed-while-queued",
			users: ["manual original", "/one unchanged", "/two unchanged", "manual follow-up"],
		},
	]);
	expect(reasoning).toEqual([undefined, "high"]);
	const persisted = SessionManager.open(file).getBranch();
	expect(
		persisted.flatMap((entry) => {
			const runId = entry.type === "message" && scheduledRunId(entry.message);
			return runId ? [runId] : [];
		}),
	).toEqual(["one", "two"]);
});

it("idle admission starts a normal request, but a stopped session waits for manual input", async () => {
	const { session, requests, firstReply } = await fixture();
	const rejected = vi.fn();
	const prepare = vi.fn(async () => {});
	firstReply.resolve();
	await admitScheduled(session, { runId: "idle", text: "idle instruction", prepare, rejected });
	await vi.waitFor(() => expect(requests).toHaveLength(1));
	await session.waitForIdle();
	await session.abort();
	await admitScheduled(session, { runId: "after-stop", text: "wait behind stop", prepare, rejected });
	await session.waitForIdle();
	expect(prepare).toHaveBeenCalledTimes(1);
	await session.prompt("resume manually");
	expect(requests).toEqual([
		{ modelId: "initial", users: ["idle instruction"] },
		{ modelId: "initial", users: ["idle instruction", "wait behind stop", "resume manually"] },
	]);
	expect(rejected).not.toHaveBeenCalled();
});

it("rejects only the follow-up whose current authorization check fails", async () => {
	const { session, file, requests, firstReply } = await fixture();
	const original = session.prompt("manual original");
	await vi.waitFor(() => expect(requests).toHaveLength(1));
	const invalid = new Error("trust was revoked");
	const rejected = vi.fn();
	const failedStart = vi.fn();
	const acceptedStart = vi.fn();
	await admitScheduled(session, {
		runId: "rejected",
		text: "must not be seen",
		rejected,
		started: failedStart,
		prepare: async () => {
			throw invalid;
		},
	});
	await session.followUp("manual follow-up");
	await admitScheduled(session, {
		runId: "accepted",
		text: "must be seen",
		rejected,
		started: acceptedStart,
		prepare: async () => {},
	});
	firstReply.resolve();
	await original;
	expect(rejected).toHaveBeenCalledExactlyOnceWith(invalid);
	expect(failedStart).not.toHaveBeenCalled();
	expect(acceptedStart).toHaveBeenCalledExactlyOnceWith({
		entryId: expect.any(String),
		messageTimestamp: expect.any(Number),
	});
	const call = acceptedStart.mock.calls[0];
	assert(call);
	const [{ entryId }] = call;
	const persisted = SessionManager.open(file).getEntry(entryId);
	expect(persisted?.type === "message" && scheduledRunId(persisted.message)).toBe("accepted");
	expect(requests).toEqual([
		{ modelId: "initial", users: ["manual original"] },
		{ modelId: "initial", users: ["manual original", "manual follow-up", "must be seen"] },
	]);
});

it("removes a leased follow-up and clears another without restoring either to the manual editor", async () => {
	const { session, requests, firstReply } = await fixture();
	firstReply.resolve();
	const preparing = Promise.withResolvers<void>();
	const rejected = vi.fn();
	const started = vi.fn();
	await admitScheduled(session, {
		runId: "leased",
		text: "cancel at preparation",
		rejected,
		started,
		prepare: async (signal) => {
			preparing.resolve();
			assert(signal);
			await new Promise<void>((_resolve, reject) =>
				signal.addEventListener("abort", () => reject(signal.reason), { once: true }),
			);
		},
	});
	await preparing.promise;
	const clearedPrepare = vi.fn(async () => {});
	await admitScheduled(session, {
		runId: "queued",
		text: "clear at preparation",
		prepare: clearedPrepare,
		rejected,
		started,
	});
	await session.followUp("restore to editor");
	expect(cancelScheduled(session, "leased")).toBe(true);
	expect(cancelScheduled(session, "leased")).toBe(false);
	expect(session.clearQueue()).toEqual({ steering: [], followUp: ["restore to editor"] });
	await session.waitForIdle();
	expect(rejected).toHaveBeenCalledTimes(2);
	for (const [error] of rejected.mock.calls) expect(error).toMatchObject({ name: "AbortError" });
	expect(clearedPrepare).not.toHaveBeenCalled();
	expect(started).not.toHaveBeenCalled();
	expect(requests).toEqual([]);
	await session.prompt("manual after clear");
	expect(requests).toEqual([{ modelId: "initial", users: ["manual after clear"] }]);
});

it("can withdraw a published follow-up before the provider accepts it, without leaking it into later chat", async () => {
	const { session, requests, firstReply } = await fixture();
	firstReply.resolve();
	const preparingRequest = Promise.withResolvers<void>();
	const credentialsReady = Promise.withResolvers<void>();
	session.agent.getApiKey = async () => {
		preparingRequest.resolve();
		await credentialsReady.promise;
		return undefined;
	};
	const rejected = vi.fn();
	const started = vi.fn();
	await admitScheduled(session, {
		runId: "not-dispatched",
		text: "withdraw before dispatch",
		prepare: async () => {},
		rejected,
		started,
	});
	await preparingRequest.promise;
	const cancelled = cancelScheduled(session, "not-dispatched");
	credentialsReady.resolve();
	await session.waitForIdle();
	expect(cancelled).toBe(true);
	expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
	expect(started).not.toHaveBeenCalled();
	expect(requests).toEqual([]);
	await session.prompt("manual after withdrawal");
	expect(requests).toEqual([{ modelId: "initial", users: ["manual after withdrawal"] }]);
});

it("keeps surviving inputs in one request when another published follow-up is withdrawn", async () => {
	const { session, requests, firstReply } = await fixture();
	const preparingRequest = Promise.withResolvers<void>();
	const credentialsReady = Promise.withResolvers<void>();
	let authChecks = 0;
	session.agent.getApiKey = async () => {
		if (++authChecks > 1) {
			preparingRequest.resolve();
			await credentialsReady.promise;
		}
		return undefined;
	};
	const original = session.prompt("manual original");
	await vi.waitFor(() => expect(requests).toHaveLength(1));
	const started = vi.fn();
	const rejected = vi.fn();
	for (const runId of ["cancel", "keep"]) {
		await admitScheduled(session, { runId, text: runId, prepare: async () => {}, rejected, started });
	}
	await session.followUp("manual follow-up");
	firstReply.resolve();
	await preparingRequest.promise;
	const cancelled = cancelScheduled(session, "cancel");
	credentialsReady.resolve();
	await original;
	expect(cancelled).toBe(true);
	expect(rejected).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ name: "AbortError" }));
	expect(started).toHaveBeenCalledTimes(1);
	expect(requests).toEqual([
		{ modelId: "initial", users: ["manual original"] },
		{ modelId: "initial", users: ["manual original", "keep", "manual follow-up"] },
	]);
});

it("refreshes the model after a slow startup hook without repeating the hook or publishing the old preparation", async () => {
	const inHook = Promise.withResolvers<void>();
	const releaseHook = Promise.withResolvers<void>();
	let hooks = 0;
	const { session, requests, firstReply } = await fixture({
		name: "slow-start",
		factory: (pi) => {
			pi.on("before_agent_start", async () => {
				hooks++;
				inHook.resolve();
				await releaseHook.promise;
			});
		},
	});
	firstReply.resolve();
	let selection = model;
	let preparedModel: string | undefined;
	const preparations: string[] = [];
	const published: string[] = [];
	session.subscribe((event) => {
		if (event.type !== "message_start") return;
		const id = scheduledRunId(event.message);
		if (id) published.push(`${id}:${preparedModel}`);
	});
	await admitScheduled(session, {
		runId: "timer",
		text: "timer instruction",
		prepare: async () => {
			const latest = selection;
			await session.setModel(latest);
			preparedModel = latest.id;
			preparations.push(latest.id);
		},
		isCurrent: () => preparedModel === selection.id,
		rejected: vi.fn(),
	});
	await inHook.promise;
	selection = { ...model, id: "reconfigured" };
	releaseHook.resolve();
	await session.waitForIdle();
	expect(hooks).toBe(1);
	expect(preparations).toEqual(["initial", "reconfigured"]);
	expect(published).toEqual(["timer:reconfigured"]);
	expect(requests).toEqual([{ modelId: "reconfigured", users: ["timer instruction"] }]);
});

it.each(["changed model", "revoked trust"])(
	"rechecks a published follow-up with %s before dispatch",
	async (change) => {
		const { session, file, requests, firstReply } = await fixture();
		const waiting = Promise.withResolvers<void>();
		const credentialsReady = Promise.withResolvers<void>();
		cleanups.push(() => credentialsReady.resolve());
		let authChecks = 0;
		session.agent.getApiKey = async () => {
			if (++authChecks === 2) {
				waiting.resolve();
				await credentialsReady.promise;
			}
			return undefined;
		};
		const published: string[] = [];
		session.subscribe((event) => {
			if (event.type !== "message_start") return;
			const id = scheduledRunId(event.message);
			if (id) published.push(id);
		});
		const original = session.prompt("manual original");
		await vi.waitFor(() => expect(requests).toHaveLength(1));
		let version = 0;
		let preparedVersion: number | undefined;
		const revoked = change === "revoked trust";
		const rejection = new Error("trust was revoked");
		const rejected = vi.fn();
		const started = vi.fn();
		await admitScheduled(session, {
			runId: "leased",
			text: "timer instruction",
			prepare: async () => {
				const latest = version;
				if (latest > 0) {
					if (revoked) throw rejection;
					await session.setModel({ ...model, id: "refreshed" });
				}
				preparedVersion = latest;
			},
			isCurrent: () => preparedVersion === version,
			rejected,
			started,
		});
		await session.followUp("manual follow-up");
		firstReply.resolve();
		await waiting.promise;
		version++;
		credentialsReady.resolve();
		await original;
		expect(published).toEqual(["leased"]);
		if (revoked) {
			expect(started).not.toHaveBeenCalled();
			expect(rejected).toHaveBeenCalledExactlyOnceWith(rejection);
		} else {
			expect(started).toHaveBeenCalledTimes(1);
			expect(rejected).not.toHaveBeenCalled();
		}
		const persisted = SessionManager.open(file).buildSessionContext().messages;
		expect(persisted.flatMap((message) => scheduledRunId(message) ?? [])).toEqual(revoked ? [] : ["leased"]);
		expect(requests).toEqual([
			{ modelId: "initial", users: ["manual original"] },
			{
				modelId: revoked ? "initial" : "refreshed",
				users: revoked
					? ["manual original", "manual follow-up"]
					: ["manual original", "timer instruction", "manual follow-up"],
			},
		]);
	},
);

it("does not summarize an unconsumed instruction while its authorization can still be revoked", async () => {
	const { session, file, requests, firstReply } = await fixture();
	const inSummary = Promise.withResolvers<void>();
	const releaseSummary = Promise.withResolvers<void>();
	cleanups.push(() => releaseSummary.resolve());
	let armed = true;
	const summarized: string[] = [];
	const normalStream = session.agent.streamFunction;
	session.agent.streamFunction = async (selection, context, options) => {
		if (!JSON.stringify(context.messages[0]).includes("context summarization assistant")) {
			return normalStream(selection, context, options);
		}
		summarized.push(JSON.stringify(context.messages));
		inSummary.resolve();
		await releaseSummary.promise;
		armed = false;
		const stream = createAssistantMessageEventStream();
		stream.push({
			type: "done",
			reason: "stop",
			message: {
				role: "assistant",
				api: selection.api,
				provider: selection.provider,
				model: selection.id,
				timestamp: Date.now(),
				stopReason: "stop",
				content: [{ type: "text", text: "history summary" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		return stream;
	};
	session.setCompactionPolicy({
		enabled: () => true,
		evaluate: () => ({
			trigger: armed && session.messages.some((message) => scheduledRunId(message) === "revoked"),
			thresholdTokens: 0,
		}),
	});
	session.setAutoCompactionEnabled(true);
	const original = session.prompt("manual before compaction");
	await vi.waitFor(() => expect(requests).toHaveLength(1));
	let trusted = true;
	const rejection = new Error("revoked during compaction");
	const rejected = vi.fn();
	await admitScheduled(session, {
		runId: "revoked",
		text: "instruction to withdraw",
		rejected,
		prepare: async () => {
			if (!trusted) throw rejection;
		},
		isCurrent: () => trusted,
	});
	await admitScheduled(session, {
		runId: "survivor",
		text: "instruction to retain",
		prepare: async () => {},
		rejected,
	});
	firstReply.resolve();
	await inSummary.promise;
	trusted = false;
	releaseSummary.resolve();
	await original;
	expect(summarized).toHaveLength(1);
	expect(summarized[0]).not.toContain("instruction to withdraw");
	expect(rejected).toHaveBeenCalledExactlyOnceWith(rejection);
	const users = SessionManager.open(file).buildSessionContext().messages;
	expect(users.flatMap((message) => scheduledRunId(message) ?? [])).toEqual(["survivor"]);
	expect(requests).toHaveLength(2);
	expect(requests[1]?.users).toContain("instruction to retain");
	expect(requests[1]?.users).not.toContain("instruction to withdraw");
});
