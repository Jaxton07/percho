import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, test, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";

const model: Model<"openai-completions"> = {
	id: "async-fixture",
	name: "async-fixture",
	provider: "async-fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const response = (content: AssistantMessage["content"], aborted = false): AssistantMessage => ({
	role: "assistant",
	api: model.api,
	provider: model.provider,
	model: model.id,
	timestamp: Date.now(),
	stopReason: aborted ? "aborted" : content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
	content,
	usage: {
		input: 1,
		output: 1,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 2,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	},
});
const deferred = () => {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
};

test("accepted delegation returns while its model is held and parent can run an ordinary tool", async () => {
	const base = resolve("../../.local/tmp/subagent-async");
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
	await writeFile(join(agentDir, "codemode.json"), JSON.stringify({ enabled: false, only: false }));
	const started = deferred(),
		release = deferred(),
		probe = deferred();
	let childFinished = false,
		parentCalls = 0;
	const requests: unknown[] = [];
	// Only model transport is substituted. Backend, permissions, SDK tools, lifecycle and files are real.
	vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation((_model, context, options) => {
		requests.push(structuredClone(context));
		const stream = createAssistantMessageEventStream();
		const child = JSON.stringify(context.messages.findLast((m) => m.role === "user")).includes("CHILD_TASK");
		if (child) {
			started.resolve();
			const finish = () => {
				if (childFinished) return;
				childFinished = true;
				const message = response(
					[{ type: "text", text: "Report: blocked on review, no files changed" }],
					options?.signal?.aborted,
				);
				stream.push({ type: "done", reason: options?.signal?.aborted ? "aborted" : "stop", message });
			};
			void release.promise.then(finish);
			options?.signal?.addEventListener("abort", finish, { once: true });
		} else {
			const n = parentCalls++;
			const content: AssistantMessage["content"] =
				n === 0
					? [
							{
								type: "toolCall",
								id: "delegate",
								name: "subagent",
								arguments: { title: "Held child", task: "CHILD_TASK" },
							},
						]
					: n === 1
						? [{ type: "toolCall", id: "probe", name: "read", arguments: { path: "parent-proof.txt" } }]
						: [{ type: "text", text: "PARENT_CONTINUED" }];
			if (n === 2) probe.resolve();
			stream.push({
				type: "done",
				reason: content[0]?.type === "toolCall" ? "toolUse" : "stop",
				message: response(content),
			});
		}
		return stream;
	});
	await writeFile(join(cwd, "parent-proof.txt"), "ordinary parent work");
	const backend = new PiBackend({ projectTrust: false, permissionGates: false, subagentPreferBuiltin: true });
	let sessionId = "";
	try {
		await backend.settings.addCustomProvider({
			id: model.provider,
			api: model.api,
			baseUrl: model.baseUrl,
			apiKey: "private-fixture",
			models: [model],
		});
		const parent = await backend.createSession({ cwd, provider: model.provider, modelId: model.id });
		sessionId = parent.sessionId;
		await backend.prompt(sessionId, "PARENT_TASK");
		await started.promise;
		await expect.poll(() => parentCalls, { timeout: 1000 }).toBeGreaterThanOrEqual(3);
		await probe.promise;
		expect(childFinished).toBe(false);
		const baseline = backend.getSessionBaseline(sessionId);
		expect(JSON.stringify(baseline)).toContain("ordinary parent work");
		expect(JSON.stringify(baseline)).toContain("A1");
		expect(requests).toHaveLength(4);
	} finally {
		release.resolve();
		if (sessionId) {
			await backend.abort(sessionId);
			await expect
				.poll(() => backend.getLoadedSessions().find((s) => s.meta.sessionId === sessionId)?.streaming)
				.toBe(false);
		}
		backend.dispose();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		await rm(root, { recursive: true, force: true });
	}
});
