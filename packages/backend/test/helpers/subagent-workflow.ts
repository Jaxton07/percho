import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import {
	type AssistantMessage,
	type Context,
	createAssistantMessageEventStream,
	type JsonObject,
} from "@earendil-works/pi-ai";
import {
	getAgentDir,
	ModelRuntime,
	ProjectTrustStore,
	SessionManager,
} from "@earendil-works/pi-coding-agent";
import { vi } from "vitest";
import { PiBackend, type PiBackendOptions } from "../../src/pi-backend";

export type { Context };
export function latch() {
	let resolve!: () => void;
	const promise = new Promise<void>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
export function reply(content: AssistantMessage["content"], aborted = false): AssistantMessage {
	return {
		role: "assistant",
		api: "openai-completions",
		provider: "async-fixture",
		model: "fixture",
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
	};
}
export const textReply = (text: string) => reply([{ type: "text", text }]);
export const callReply = (name: string, args: JsonObject, id = name) =>
	reply([{ type: "toolCall", id, name, arguments: args }]);
export const isParentReport = (message: Context["messages"][number]) =>
	message.role === "user" &&
	(typeof message.content === "string"
		? message.content.startsWith("Delegated round reports (")
		: message.content.some(
				(block) => block.type === "text" && block.text.startsWith("Delegated round reports ("),
			));
export const lastUserIndex = (context: Context) =>
	context.messages.findLastIndex((message) => message.role === "user" && !isParentReport(message));
export function lastUser(context: Context): string {
	return JSON.stringify(context.messages[lastUserIndex(context)]?.content);
}

/** Real production backend/SDK/files. Only the external model transport is replaced. */
export async function workflow(
	answer: (context: Context, signal?: AbortSignal) => AssistantMessage | Promise<AssistantMessage>,
	{
		builtinSkillsDir,
		agentDocsDir,
		desktopIntegration,
		tools,
		codemode = false,
		abortResponse,
		onAbort,
		permissionGates = false,
		projectTrust = false,
		channelWatchEnabled = false,
		retry = { enabled: false },
	}: {
		builtinSkillsDir?: string;
		agentDocsDir?: string;
		desktopIntegration?: PiBackendOptions["desktopIntegration"];
		tools?: string[];
		codemode?: boolean;
		abortResponse?: Promise<void>;
		onAbort?: () => void;
		permissionGates?: boolean;
		projectTrust?: boolean;
		channelWatchEnabled?: boolean;
		retry?: { enabled: boolean; maxRetries?: number; baseDelayMs?: number };
	} = {},
) {
	const base = resolve(import.meta.dirname, "../../../../.local/tmp/subagent-async");
	await mkdir(base, { recursive: true });
	const root = await mkdtemp(join(base, "case-"));
	const cwd = join(root, "project"),
		agentDir = join(root, "agent");
	await mkdir(cwd);
	await mkdir(agentDir);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	const actualAgentDir = await realpath(getAgentDir());
	assert.equal(actualAgentDir, await realpath(agentDir));
	const sessionDir = SessionManager.create(cwd).getSessionDir();
	assert.ok(sessionDir.startsWith(join(actualAgentDir, "sessions") + sep));
	await writeFile(
		join(agentDir, "settings.json"),
		JSON.stringify({
			cacheWarming: "off",
			retry,
			compaction: { enabled: false },
			channelWatchEnabled,
		}),
	);
	await writeFile(join(agentDir, "codemode.json"), JSON.stringify({ enabled: codemode, only: codemode }));
	const requests: Context[] = [];
	vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation((_model, context, options) => {
		const stream = createAssistantMessageEventStream();
		let finished = false;
		const finish = (message: AssistantMessage) => {
			if (finished) return;
			finished = true;
			if (message.stopReason === "error" || message.stopReason === "aborted") {
				stream.push({ type: "error", reason: message.stopReason, error: message });
				return;
			}
			stream.push({
				type: "done",
				reason: message.stopReason === "toolUse" ? "toolUse" : "stop",
				message,
			});
		};
		if (options?.signal?.aborted) {
			finish(reply([], true));
			return stream;
		}
		requests.push(structuredClone(context));
		const abort = () => {
			onAbort?.();
			if (abortResponse) void abortResponse.then(() => finish(reply([], true)));
			else finish(reply([], true));
		};
		options?.signal?.addEventListener("abort", abort, { once: true });
		void Promise.resolve(answer(context, options?.signal))
			.then(finish)
			.finally(() => options?.signal?.removeEventListener("abort", abort));
		return stream;
	});
	const backend = new PiBackend({
		nativeAudio: true,
		builtinSkillsDir,
		agentDocsDir,
		desktopIntegration,
		tools,
		projectTrust,
		permissionGates,
		subagentPreferBuiltin: true,
	});
	await backend.settings.addCustomProvider({
		id: "async-fixture",
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		apiKey: "private-fixture",
		models: [{ id: "fixture", contextWindow: 128000, maxTokens: 1024 }],
	});
	return {
		backend,
		cwd,
		agentDir,
		requests,
		trustProject: () => new ProjectTrustStore(agentDir).set(cwd, true),
		create: () => backend.createSession({ cwd, provider: "async-fixture", modelId: "fixture" }),
		async run(id: string, text: string) {
			const settled = latch();
			const unsubscribe = backend.onEvent((sessionId, event) => {
				if (sessionId === id && event.type === "agent_settled") settled.resolve();
			});
			try {
				await backend.prompt(id, text);
				await settled.promise;
				return backend.getSessionBaseline(id);
			} finally {
				unsubscribe();
			}
		},
		async close() {
			try {
				await backend.shutdown();
			} finally {
				vi.restoreAllMocks();
				vi.unstubAllEnvs();
				await rm(root, { recursive: true, force: true });
			}
		},
	};
}
