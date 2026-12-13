import { mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createAssistantMessageEventStream, type Model } from "@earendil-works/pi-ai";
import {
	createAgentSession,
	DefaultResourceLoader,
	type ModelRuntime,
	SessionManager,
	SettingsManager,
} from "@earendil-works/pi-coding-agent";
import { validateChartRequest } from "@percho/shared";
import { assert, expect, it } from "vitest";
import { makeShowChartTool } from "../src/tools/show-chart";

it("the compact chart guide keeps working examples for all four types and points advanced options to the reference", () => {
	const tool = makeShowChartTool();
	const guide = tool.parameters.properties.option.description;
	for (const type of ["line", "bar", "scatter", "pie"]) expect(guide).toContain(type);
	expect(guide).not.toContain("symbolSize");
	expect(tool.description).toContain("tools/show-chart.md");
	const examples = [...tool.description.matchAll(/(line|bar|pie|scatter) (\{"option":.+?\})(?=;|\.)/g)];
	expect(examples.map(([, type]) => type)).toEqual(["line", "bar", "pie", "scatter"]);
	for (const [, type, json] of examples) {
		assert(json);
		expect(validateChartRequest(JSON.parse(json)).option.series[0].type).toBe(type);
	}
});

it.each(["valid", "numeric-strings", "serialized-option"])(
	"真实 SDK 执行图表工具并保留原始输入类型：%s",
	async (variant) => {
		const base = resolve(
			dirname(fileURLToPath(import.meta.url)),
			"../../../.local/tmp/echarts-implementation/backend-01",
		);
		mkdirSync(base, { recursive: true });
		const cwd = mkdtempSync(join(base, "session-"));
		const model: Model<"anthropic-messages"> = {
			id: "test",
			name: "test",
			provider: "anthropic",
			api: "anthropic-messages",
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 10000,
			maxTokens: 100,
		};
		const settingsManager = SettingsManager.inMemory({
			cacheWarming: "off",
			retry: { enabled: false },
			compaction: { enabled: false },
		});
		const resourceLoader = new DefaultResourceLoader({
			cwd,
			agentDir: cwd,
			settingsManager,
			noExtensions: true,
			noSkills: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await resourceLoader.reload();
		const manager = SessionManager.create(cwd, cwd);
		const { session } = await createAgentSession({
			cwd,
			agentDir: cwd,
			model,
			settingsManager,
			resourceLoader,
			tools: ["show_chart"],
			customTools: [makeShowChartTool()],
			sessionManager: manager,
			modelRuntime: {
				getModel: () => model,
				hasConfiguredAuth: () => true,
				checkAuth: async () => ({ type: "api_key", key: "test" }),
			} as unknown as ModelRuntime,
		});
		let calls = 0;
		session.agent.streamFunction = async () => {
			const stream = createAssistantMessageEventStream();
			const toolUse = calls++ === 0;
			const message = {
				role: "assistant" as const,
				api: model.api,
				provider: model.provider,
				model: model.id,
				timestamp: Date.now(),
				stopReason: toolUse ? ("toolUse" as const) : ("stop" as const),
				content: toolUse
					? [
							{
								type: "toolCall" as const,
								id: "chart-1",
								name: "show_chart",
								arguments: {
									option:
										variant === "serialized-option"
											? JSON.stringify({
													xAxis: { type: "category", data: ["a", "b"] },
													yAxis: { type: "value" },
													series: [{ type: "line", name: "sales", data: [0, -2] }],
												})
											: {
													xAxis: { type: "category", data: ["a", "b"] },
													yAxis: { type: "value" },
													series: [
														{
															type: "line",
															name: "sales",
															data: variant === "numeric-strings" ? ["0", "-2"] : [0, -2],
														},
													],
												},
								},
							},
						]
					: [{ type: "text" as const, text: "done" }],
				usage: {
					input: 1,
					output: 1,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 2,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			};
			stream.push({ type: "done", reason: message.stopReason, message });
			return stream;
		};
		try {
			await session.prompt("show a chart");
			const content = readFileSync(manager.getSessionFile() as string, "utf8");
			const result = session.messages.find((message) => message.role === "toolResult");
			if (variant === "valid") {
				expect(result).toMatchObject({ isError: false, details: { chart: { version: 1, palette: "sky" } } });
				expect(content).toContain('"palette":"sky"');
			} else {
				expect(result).toMatchObject({ isError: true });
				expect(content).not.toContain('"palette":"sky"');
			}
		} finally {
			session.dispose();
			rmSync(cwd, { recursive: true, force: true });
		}
	},
);
