import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { SessionEvent } from "@percho/shared";
import { Type } from "typebox";
import { expect, vi } from "vitest";
import type { PiBackend as Backend } from "../src/pi-backend";
import type { SessionRegistry } from "../src/session/registry";

const model: Model<"openai-completions"> = {
	id: "offline-activity",
	name: "Offline activity",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};

export async function runActivityFixture(observe: (event: SessionEvent) => void, pause: () => Promise<void>) {
	const base = resolve(import.meta.dirname, "../../../.local/tmp/command-activity");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(realpathSync(base), "sdk-"));
	const agentDir = join(root, "agent"),
		cwd = join(root, "project"),
		sessionDir = join(agentDir, "sessions");
	mkdirSync(sessionDir, { recursive: true });
	mkdirSync(cwd);
	vi.stubEnv("PI_CODING_AGENT_DIR", agentDir);
	vi.stubEnv("PI_CODING_AGENT_SESSION_DIR", undefined);
	let backend: Backend | undefined;
	try {
		const { getAgentDir, SessionManager, ProjectTrustStore } = await import(
			"@earendil-works/pi-coding-agent"
		);
		expect(getAgentDir()).toBe(agentDir);
		expect(
			SessionManager.create(cwd)
				.getSessionDir()
				.startsWith(sessionDir + sep),
		).toBe(true);
		const { createAssistantMessageEventStream } = await import("@earendil-works/pi-ai");
		const { PiBackend } = await import("../src/pi-backend");
		new ProjectTrustStore(agentDir).set(cwd, true);
		writeFileSync(
			join(agentDir, "settings.json"),
			JSON.stringify({ cacheWarming: "off", compaction: { enabled: false }, retry: { enabled: false } }),
		);
		// Only the model and leaf tools are offline. Code Mode and backend event forwarding run normally.
		backend = new PiBackend({
			projectTrust: false,
			permissionGates: false,
			webFetch: false,
			customTools: ["read", "bash"].map((name) => ({
				name,
				label: name,
				description: `Offline ${name}`,
				parameters: Type.Object({ [name === "read" ? "path" : "command"]: Type.String() }),
				async execute() {
					await pause();
					return { content: [{ type: "text" as const, text: "ok" }], details: {} };
				},
			})),
		});
		const { sessionId } = await backend.createSession({ cwd });
		const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(sessionId);
		if (!entry || entry.readOnly) throw Error("Missing writable fixture session");
		const { session } = entry;
		expect(session.sessionManager.getSessionDir().startsWith(sessionDir + sep)).toBe(true);
		session.agent.state.model = model;
		const runtime = (session as unknown as { _modelRuntime: { checkAuth: () => Promise<unknown> } })
			._modelRuntime;
		vi.spyOn(runtime, "checkAuth").mockResolvedValue({ type: "api_key", key: "fixture" });
		backend.onEvent((id, event) => {
			if (id === sessionId) observe(event);
		});
		let code: string | undefined = `
   if (false) await tools.bash({command:"ls"});
   await tools.read({path:"example.txt"});
   await tools.bash({command:"rg example"});
   await tools.bash({command:"npm test"});
 `;
		session.agent.streamFunction = async () => {
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: code ? "toolUse" : "stop",
				content: code
					? [{ type: "toolCall", id: "activity-root", name: "codemode", arguments: { code } }]
					: [{ type: "text", text: "done" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			code = undefined;
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: message.stopReason as "stop" | "toolUse", message });
			return stream;
		};

		await session.prompt("Run the offline activity fixture");
		expect(session.messages.findLast((m) => m.role === "toolResult")).toMatchObject({
			toolName: "codemode",
			isError: false,
		});
	} finally {
		// Windows keeps channels.sqlite locked until the backend workers exit.
		try {
			await backend?.shutdown();
		} finally {
			vi.unstubAllEnvs();
		}
		rmSync(root, { recursive: true, force: true });
	}
}
