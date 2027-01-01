import { readFile, realpath, rename, writeFile } from "node:fs/promises";
import { join, sep } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { expect, it, vi } from "vitest";
import { PiBackend } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";
import { lifecycleRoot } from "./helpers/lifecycle-root";
import { latch, textReply } from "./helpers/subagent-workflow";

async function withHistory(run: (fixture: Awaited<ReturnType<typeof openHistory>>) => Promise<void>) {
	const root = await lifecycleRoot();
	const backend = new PiBackend({ projectTrust: false, permissionGates: false, webFetch: false });
	try {
		await run(await openHistory(root, backend));
	} finally {
		try {
			await backend.shutdown();
		} finally {
			await root.dispose();
		}
	}
}

async function openHistory(root: Awaited<ReturnType<typeof lifecycleRoot>>, backend: PiBackend) {
	const provider = "history-fixture";
	await backend.settings.addCustomProvider({
		id: provider,
		api: "openai-completions",
		baseUrl: "https://example.invalid",
		apiKey: "offline-fixture",
		models: ["reasoning", "also-reasoning", "plain"].map((id) => ({
			id,
			reasoning: id !== "plain",
			contextWindow: 32000,
			maxTokens: 1024,
		})),
	});
	const manager = root.session;
	manager.appendModelChange(provider, "reasoning");
	manager.appendThinkingLevelChange("high");
	let firstReply = "";
	for (let turn = 0; turn < 6; turn++) {
		manager.appendMessage({ role: "user", content: `Question ${turn}`, timestamp: turn * 2 });
		const reply = manager.appendMessage({
			role: "assistant",
			api: "openai-completions",
			provider,
			model: "reasoning",
			content: [{ type: "text", text: `Answer ${turn}` }],
			stopReason: "stop",
			timestamp: turn * 2 + 1,
			usage: {
				input: 1,
				output: 1,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 2,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
		} satisfies AssistantMessage);
		if (turn === 0) firstReply = reply;
	}
	const file = manager.getSessionFile();
	if (!file) throw new Error("Missing fixture session file");
	expect((await realpath(file)).startsWith(join(root.agent, "sessions") + sep)).toBe(true);
	const { sessionId } = await backend.openSession(file);
	const baseline = () => backend.getSessionBaseline(sessionId, { historyTurns: 2 }).transcript.history;
	const history = baseline();
	if (!history?.cursor) throw new Error("Fixture has no earlier history");
	const cursor = history.cursor;
	return {
		backend,
		provider,
		file,
		sessionId,
		firstReply,
		baseline,
		history,
		page: () => backend.getSessionHistoryPage(sessionId, cursor),
	};
}

it.each([
	{ model: "also-reasoning", writes: ["model_change"] },
	{ model: undefined, writes: ["thinking_level_change"] },
	{ model: "plain", writes: ["model_change", "thinking_level_change"] },
])("keeps the old cursor after persisting $writes", async ({ model, writes }) => {
	await withHistory(async ({ backend, provider, file, sessionId, page, history, baseline }) => {
		const previous = page();
		const before = await readFile(file, "utf8");
		if (model) await backend.setModel(sessionId, provider, model);
		else await backend.setThinkingLevel(sessionId, "medium");
		const after = await readFile(file, "utf8");
		expect(after.startsWith(before)).toBe(true);
		expect(
			after
				.slice(before.length)
				.trim()
				.split("\n")
				.map((line) => JSON.parse(line).type),
		).toEqual(writes);
		expect(page()).toEqual(previous);
		expect(baseline()?.sourceVersion).toBe(history.sourceVersion);
	});
});

it("keeps the original cursor after changing model and receiving another reply", async () => {
	await withHistory(async ({ backend, provider, file, sessionId, page }) => {
		const previous = page();
		await backend.setModel(sessionId, provider, "also-reasoning");
		const settled = latch();
		const off = backend.onEvent((id, event) => {
			if (id === sessionId && event.type === "agent_settled") settled.resolve();
		});
		const transport = vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation((model) => {
			const stream = createAssistantMessageEventStream();
			stream.push({
				type: "done",
				reason: "stop",
				message: { ...textReply("Offline follow-up"), provider: model.provider, model: model.id },
			});
			return stream;
		});
		try {
			await backend.prompt(sessionId, "One more turn");
			await settled.promise;
			expect(await readFile(file, "utf8")).toContain("Offline follow-up");
			expect(page()).toEqual(previous);
		} finally {
			off();
			transport.mockRestore();
		}
	});
});

it("keeps the cached source version when settings change after reopen and before the first read", async () => {
	await withHistory(async ({ backend, file, provider, sessionId, history, baseline }) => {
		await backend.closeSession(sessionId);
		await backend.openSession(file);
		await backend.setModel(sessionId, provider, "plain");
		const reopened = baseline();
		expect(reopened?.sourceVersion).toBe(history.sourceVersion);
		expect(reopened?.hydrationToken).not.toBe(history.hydrationToken);
	});
});

it.each(["rewrite", "replace", "reopen", "branch"])(
	"rejects an old cursor after %s followed by a real settings append",
	async (change) => {
		await withHistory(async ({ backend, file, provider, sessionId, page, firstReply, baseline }) => {
			if (change === "rewrite") {
				const before = await readFile(file, "utf8");
				const updated = before.replace("Question 0", "Modified 0");
				expect(updated).not.toBe(before);
				expect(updated).toHaveLength(before.length);
				await writeFile(file, updated);
			} else if (change === "replace") {
				await writeFile(`${file}.replacement`, await readFile(file));
				await rename(`${file}.replacement`, file);
			} else if (change === "reopen") {
				await backend.closeSession(sessionId);
				await backend.openSession(file);
			} else {
				const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(sessionId);
				if (!entry || entry.readOnly) throw new Error("Missing fixture session");
				entry.session.sessionManager.branch(firstReply);
			}
			await backend.setModel(sessionId, provider, "also-reasoning");
			const reason =
				change === "branch" ? "branch or page boundary changed" : "source or open instance changed";
			expect(page).toThrow(`HISTORY_CURSOR_INVALID: ${reason}`);
			if (change === "rewrite") {
				const fresh = baseline()?.cursor;
				if (!fresh) throw new Error("Reloaded history has no cursor");
				const readFresh = () => backend.getSessionHistoryPage(sessionId, fresh);
				const previous = readFresh();
				await backend.setThinkingLevel(sessionId, "medium");
				expect(readFresh()).toEqual(previous);
			}
		});
	},
);
