import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import type { SessionMessage, SessionMeta } from "@percho/shared";
import { expect, it, vi } from "vitest";
import type { SessionRegistry } from "../src/session/registry";
import { runtimeLoopback } from "./helpers/runtime-loopback";

const paths = vi.hoisted(() => ({ agent: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (original) => ({
	...(await original<typeof import("@earendil-works/pi-coding-agent")>()),
	getAgentDir: () => paths.agent,
}));
const { PiBackend } = await import("../src/pi-backend");

const model: Model<"openai-completions"> = {
	id: "offline",
	name: "offline",
	provider: "fixture",
	api: "openai-completions",
	baseUrl: "https://example.invalid",
	input: ["text"],
	reasoning: false,
	contextWindow: 128000,
	maxTokens: 1024,
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
};
const option = {
	xAxis: { type: "category", data: ["a", "b"] },
	yAxis: { type: "value" },
	series: [{ type: "line", name: "sales", data: [0, -2] }],
};

it("受控 RuntimeClient 连接通过生产执行链执行图表并读取真实历史", async () => {
	const base = resolve("../../.local/tmp/runtime-chart-integration");
	mkdirSync(base, { recursive: true });
	const root = mkdtempSync(join(base, "run-"));
	const cwd = join(root, "project");
	paths.agent = join(root, "agent");
	mkdirSync(cwd);
	mkdirSync(paths.agent);
	vi.stubEnv("HOME", root);
	vi.stubEnv("PI_CODING_AGENT_DIR", paths.agent);
	writeFileSync(
		join(paths.agent, "settings.json"),
		JSON.stringify({
			cacheWarming: "off",
			retry: { enabled: false },
			compaction: { enabled: false },
		}),
	);
	let backend: InstanceType<typeof PiBackend> | undefined;
	let connection: ReturnType<typeof runtimeLoopback> | undefined;
	try {
		const runtime = await ModelRuntime.create({
			authPath: join(root, "auth-fixture"),
			modelsPath: null,
			modelsStorePath: join(root, "models-fixture"),
			refreshOnCreate: false,
			allowModelNetwork: false,
		});
		runtime.registerProvider(model.provider, {
			api: model.api,
			baseUrl: model.baseUrl,
			apiKey: "fixture",
			models: [model],
		});
		vi.spyOn(ModelRuntime, "create").mockResolvedValue(runtime);
		backend = new PiBackend({
			projectTrust: false,
			permissionGates: true,
			webFetch: false,
			subagentPreferBuiltin: false,
		});
		connection = runtimeLoopback(backend, paths.agent);
		const { client, events } = connection;
		await client.attach("chart-test");
		const meta = (await client.invoke("createSession", {
			options: { cwd, provider: model.provider, modelId: model.id },
		})) as SessionMeta;
		const entry = (backend as unknown as { registry: SessionRegistry }).registry.get(meta.sessionId);
		if (!entry) throw new Error("Missing production SDK session");
		const session = entry.session;
		let calls = 0;
		session.agent.streamFunction = async (_model, context) => {
			if (calls === 0) {
				expect(
					context.messages.some(
						(m) => m.role === "system" && m.toolsAdded?.some((t) => t.name === "show_chart"),
					),
				).toBe(true);
			}
			const tool = calls++ === 0;
			const message: AssistantMessage = {
				role: "assistant",
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: tool ? "toolUse" : "stop",
				content: tool
					? [{ type: "toolCall", id: "chart-1", name: "show_chart", arguments: { option } }]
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
			const stream = createAssistantMessageEventStream();
			stream.push({ type: "done", reason: tool ? "toolUse" : "stop", message });
			return stream;
		};
		await client.invoke("prompt", { sessionId: meta.sessionId, text: "show chart" });
		await vi.waitFor(
			() =>
				expect(events).toEqual(
					expect.arrayContaining([
						expect.objectContaining({
							method: "onEvent",
							payload: expect.objectContaining({
								sessionId: meta.sessionId,
								event: expect.objectContaining({
									type: "tool_execution_end",
									toolCallId: "chart-1",
									isError: false,
									result: expect.objectContaining({
										details: { chart: { version: 1, palette: "sky", option } },
									}),
								}),
							}),
						}),
					]),
				),
			{ timeout: 10000 },
		);
		await vi.waitFor(() =>
			expect(events).toEqual(
				expect.arrayContaining([
					expect.objectContaining({
						method: "onEvent",
						payload: expect.objectContaining({
							sessionId: meta.sessionId,
							event: expect.objectContaining({ type: "agent_end" }),
						}),
					}),
				]),
			),
		);
		expect(calls).toBe(2);
		const file = session.sessionFile;
		if (!file) throw new Error("Missing real session file");
		expect(readFileSync(file, "utf8")).toContain('"palette":"sky"');
		await client.invoke("closeSession", { sessionId: meta.sessionId });
		await client.invoke("openSession", { filePath: file });
		const history = (await client.invoke("getSessionMessages", {
			sessionId: meta.sessionId,
		})) as SessionMessage[];
		expect(history.flatMap((m) => (m.role === "assistant" ? m.tools : []))).toEqual(
			expect.arrayContaining([
				expect.objectContaining({ id: "chart-1", chart: { version: 1, palette: "sky", option } }),
			]),
		);
	} finally {
		connection?.close();
		await backend?.shutdown();
		vi.restoreAllMocks();
		vi.unstubAllEnvs();
		rmSync(root, { recursive: true, force: true });
	}
}, 30000);
