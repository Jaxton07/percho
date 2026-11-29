import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { type AssistantMessage, createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import { ModelRuntime, ProjectTrustStore, SessionManager } from "@earendil-works/pi-coding-agent";
import { emptyTranscript, reduceEvent, uiResultEntries } from "@percho/shared";
import { expect, it, vi } from "vitest";
import { sanitizeSessionEvent } from "../src/lan/sanitize";
import type { SessionRegistry } from "../src/session/registry";
import { runtimeLoopback } from "./helpers/runtime-loopback";

const paths = vi.hoisted(() => ({ agent: "" }));
vi.mock("@earendil-works/pi-coding-agent", async (original) => {
	const actual = await original<typeof import("@earendil-works/pi-coding-agent")>();
	return {
		...actual,
		getAgentDir: () => paths.agent,
		createAgentSession: async (...args: Parameters<typeof actual.createAgentSession>) => {
			const created = await actual.createAgentSession(...args);
			if (created.session.sessionFile?.includes("sessions-subagents")) {
				created.session.agent.streamFunction = async () => {
					const stream = createAssistantMessageEventStream();
					stream.push({
						type: "done",
						reason: "stop",
						message: response([{ type: "text", text: "child complete" }]),
					});
					return stream;
				};
			}
			return created;
		},
	};
});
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
function appendCompaction(manager: SessionManager, summary: string) {
	const leaf = manager.getLeafId();
	if (!leaf) throw new Error("Missing persisted turn");
	manager.appendCompaction(summary, leaf, 100);
}
function response(content: AssistantMessage["content"]): AssistantMessage {
	return {
		role: "assistant",
		api: model.api,
		provider: model.provider,
		model: model.id,
		timestamp: Date.now(),
		stopReason: content.some((b) => b.type === "toolCall") ? "toolUse" : "stop",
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

it.each([
	{ only: false, streaming: true },
	{ only: true, streaming: true },
	{ only: true, streaming: false },
])(
	"真实 codemode 混用结果与频道（only=$only, streaming=$streaming）",
	async ({ only, streaming }) => {
		const base = resolve("../../.local/tmp/ui-results-sdk");
		mkdirSync(base, { recursive: true });
		const root = mkdtempSync(join(base, "run-"));
		const cwd = join(root, "project");
		paths.agent = join(root, "agent");
		mkdirSync(cwd);
		mkdirSync(paths.agent, { mode: 0o700 });
		vi.stubEnv("HOME", root);
		vi.stubEnv("PI_CODING_AGENT_DIR", paths.agent);
		writeFileSync(
			join(paths.agent, "settings.json"),
			JSON.stringify({ cacheWarming: "off", retry: { enabled: false }, compaction: { enabled: false } }),
		);
		writeFileSync(join(paths.agent, "codemode.json"), JSON.stringify({ enabled: true, only }));
		new ProjectTrustStore(paths.agent).set(resolve("../.."), true);
		const png = Buffer.from(
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4AWP4z8DwHwAFAAH/e+m+7wAAAABJRU5ErkJggg==",
			"base64",
		);
		writeFileSync(join(cwd, "fixture.png"), png);
		let backend: InstanceType<typeof PiBackend> | undefined;
		let connection: ReturnType<typeof runtimeLoopback> | undefined;
		let offLive = () => {};
		let offChannels = () => {};
		let preserveFixture = false;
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
				permissionGates: false,
				webFetch: false,
				subagentPreferBuiltin: true,
			});
			connection = runtimeLoopback(backend, paths.agent);
			await connection.client.attach("ui-results");
			const meta = await connection.client.invoke("createSession", {
				options: { cwd, provider: model.provider, modelId: model.id },
			});
			const registry = (backend as unknown as { registry: SessionRegistry }).registry;
			const currentSession = () => {
				const entry = registry.get(meta.sessionId);
				if (!entry) throw new Error("Missing session");
				return entry.session;
			};
			const session = currentSession();
			session.setActiveToolsByName([...session.getActiveToolNames(), "codemode", "todo"]);
			let live = emptyTranscript();
			let lan = emptyTranscript();
			const topics: string[][] = [];
			offLive = backend.onEvent((id, event) => {
				if (id !== meta.sessionId) return;
				live = reduceEvent(live, event);
				const safe = sanitizeSessionEvent(event);
				if (safe) lan = reduceEvent(lan, safe);
			});
			offChannels = backend.onChannelSubscriptionsChanged((snapshot) => topics.push(snapshot.topics));
			let calls = 0;
			const reminders: unknown[][] = [];
			vi.spyOn(ModelRuntime.prototype, "streamSimple").mockImplementation((_model, context) => {
				expect(context.messages.some((m) => m.role === "custom" && m.customType === "percho-ui-result")).toBe(
					false,
				);
				const latestUser = context.messages.findLast((message) => message.role === "user");
				const automatic =
					calls !== 2 &&
					latestUser &&
					JSON.stringify(latestUser.content).includes("Delegated round reports (");
				if (!automatic)
					reminders.push(
						context.messages.filter((m) =>
							JSON.stringify(m).includes(
								"The conversation history was compacted. Continue working on this task list:",
							),
						),
					);
				const n = automatic ? -1 : calls++;
				const content: AssistantMessage["content"] =
					n === 0
						? [
								{
									type: "toolCall",
									id: "direct",
									name: only ? "codemode" : "todo",
									arguments: only
										? { code: 'await tools.todo({todos:[{content:"old",status:"pending"}]})' }
										: { todos: [{ content: "old", status: "pending" }] },
								},
							]
						: n === 1
							? [
									{
										type: "toolCall",
										id: "root",
										name: "codemode",
										arguments: {
											code: `
await tools.todo({todos:[{content:"one",status:"pending"}]});
await tools.todo({todos:[]});
await tools.subagent({title:"Report findings",task:"report"});
await tools.show_chart({option:{series:[{type:"pie",name:"s",data:[{name:"a",value:1}]}]}});
await tools.show_image({paths:[${JSON.stringify(join(cwd, "fixture.png"))}]});
await tools.channel_manage({action:"create",topic:"ui-results"});
await tools.channel_post({topic:"ui-results",message:"own post"});
await tools.channel_read({topic:"ui-results"});
await tools.channel_manage({action:"unsubscribe",topic:"ui-results"});
throw new Error("after");`,
										},
									},
									{ type: "text", text: "same-round body" },
								]
							: n === 3
								? [
										{
											type: "toolCall",
											id: "new-direct",
											name: only ? "codemode" : "todo",
											arguments: only
												? { code: 'await tools.todo({todos:[{content:"after reopen",status:"pending"}]})' }
												: { todos: [{ content: "after reopen", status: "pending" }] },
										},
									]
								: n === 6
									? [
											{
												type: "toolCall",
												id: "capsule",
												name: "codemode",
												arguments: {
													code: 'await tools.channel_manage({action:"subscribe",topic:"ui-results"})',
												},
											},
										]
									: [{ type: "text", text: automatic ? "owned report received" : "done" }];
				const message = response(content);
				const stream = createAssistantMessageEventStream();
				if (streaming) stream.push({ type: "start", partial: { ...message, content: [] } });
				if (streaming)
					message.content.forEach((block, contentIndex) => {
						if (block.type === "text")
							stream.push({ type: "text_delta", contentIndex, delta: block.text, partial: message });
						if (block.type !== "toolCall") return;
						stream.push({ type: "toolcall_start", contentIndex, partial: message });
						stream.push({ type: "toolcall_end", contentIndex, toolCall: block, partial: message });
					});
				stream.push({ type: "done", reason: message.stopReason, message });
				return stream;
			});
			await session.prompt("do tasks");
			expect(calls).toBe(3);
			expect(session.messages).toEqual(
				expect.arrayContaining([
					expect.objectContaining({ role: "toolResult", toolCallId: "root", isError: true }),
				]),
			);
			const file = session.sessionFile;
			if (!file) throw new Error("Missing session file");
			const records = uiResultEntries(SessionManager.open(file).getBranch()).map((r) => r.data);
			expect(records.map((r) => r.payload.kind)).toEqual([
				"todo",
				"todo",
				"todo",
				"subagent",
				"chart",
				"image",
			]);
			expect(records[2].payload).toEqual({ kind: "todo", todos: [] });
			expect(records[3].payload).toMatchObject({
				kind: "subagent",
				runs: [{ agent: "worker", title: "Report findings", status: "done" }],
			});
			expect(await backend.getTodos(meta.sessionId)).toEqual([]);
			expect(live.messages.filter((m) => m.kind === "subagent")).toHaveLength(1);
			expect(live.messages.filter((m) => m.kind === "image")).toHaveLength(1);
			for (const transcript of [live, lan]) {
				expect(transcript.messages.filter((m) => m.kind === "subagent")).toMatchObject([
					{ runs: [{ title: "Report findings" }] },
				]);
				const order = transcript.messages.map((m) => (m.kind === "assistant" ? m.text : m.kind));
				expect(order.indexOf("image")).toBeLessThan(order.indexOf("same-round body"));
				expect(order.indexOf("subagent")).toBeLessThan(order.indexOf("same-round body"));
			}
			expect(
				live.messages.flatMap((m) => (m.kind === "assistant" ? m.tools : [])).filter((t) => t.chart),
			).toHaveLength(1);
			expect(lan.messages.filter((m) => m.kind === "assistant" && m.text === "done")).toHaveLength(1);
			expect(lan.messages.filter((m) => m.kind === "subagent")).toHaveLength(1);
			expect(lan.messages.filter((m) => m.kind === "image")).toHaveLength(1);
			expect(
				lan.messages.flatMap((m) => (m.kind === "assistant" ? m.tools.filter((t) => t.chart) : [])),
			).toEqual([]);
			expect(topics.some((t) => t.includes("ui-results"))).toBe(true);
			expect((await backend.getChannelSubscriptions(meta.sessionId)).topics).toEqual([]);
			expect(readFileSync(file, "utf8")).not.toContain(png.toString("base64"));
			offLive();
			appendCompaction(session.sessionManager, "compacted after clear");
			expect(await connection.client.invoke("closeSession", { sessionId: meta.sessionId })).toEqual({
				closed: true,
			});
			await connection.client.invoke("openSession", { filePath: file });
			const baseline = await connection.client.invoke("getSessionBaseline", {
				sessionId: meta.sessionId,
				imageMode: "references",
				historyTurns: 4,
			});
			expect(baseline.transcript.todos).toEqual([]);
			expect(baseline.transcript.messages.filter((m) => m.kind === "subagent")).toHaveLength(1);
			expect(baseline.transcript.messages.filter((m) => m.kind === "subagent")).toMatchObject([
				{ runs: [{ title: "Report findings" }] },
			]);
			const images = baseline.transcript.messages.filter((m) => m.kind === "image");
			expect(images).toHaveLength(1);
			const image = images[0].images[0];
			if (!("kind" in image) || image.kind !== "reference") throw new Error("Missing persistent reference");
			expect(
				(
					await connection.client.invoke("getSessionImage", {
						sessionId: meta.sessionId,
						imageId: image.id,
						revision: image.revision,
					})
				).data,
			).toBe(png.toString("base64"));
			expect(
				baseline.transcript.messages
					.flatMap((m) => (m.kind === "assistant" ? m.tools : []))
					.filter((t) => t.chart),
			).toHaveLength(1);
			expect((await backend.getChannelSubscriptions(meta.sessionId)).topics).toEqual([]);
			expect(calls).toBe(3);
			const reopened = currentSession();
			await reopened.prompt("new tasks after compacted clear");
			expect(reminders[3]).toEqual([]);
			expect(await backend.getTodos(meta.sessionId)).toEqual([
				{ content: "after reopen", status: "pending" },
			]);
			appendCompaction(reopened.sessionManager, "compacted with tasks");
			await connection.client.invoke("closeSession", { sessionId: meta.sessionId });
			await connection.client.invoke("openSession", { filePath: file });
			const restored = currentSession();
			await restored.prompt("continue after compaction");
			expect(reminders[5]).toHaveLength(1);
			expect(JSON.stringify(reminders[5])).toContain("after reopen");
			if (process.env.PERCHO_KEEP_UI_RESULT_FIXTURE === "1") {
				await restored.prompt("restore capsule fixture");
				writeFileSync(
					join(base, "fixture.json"),
					JSON.stringify({ root, agent: paths.agent, cwd, sessionFile: file, sessionId: meta.sessionId }),
				);
				preserveFixture = true;
			}
		} finally {
			offLive();
			offChannels();
			connection?.close();
			await backend?.shutdown();
			vi.restoreAllMocks();
			vi.unstubAllEnvs();
			if (!preserveFixture) rmSync(root, { recursive: true, force: true });
		}
	},
	30000,
);
