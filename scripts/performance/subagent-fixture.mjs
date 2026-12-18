/** Synthetic authoritative history; no user data, external paths or model calls. */
export const SUBAGENT_PROVIDER = "subagent-perf-fixture";
export function subagentHistory(cwd, snapshots, owner = `subagent-performance-${snapshots}`) {
	const timestamp = "2026-01-01T00:00:00.000Z";
	const entries = [{ type: "session", version: 3, id: owner, cwd, timestamp }];
	let parentId = null;
	const append = (entry) => {
		const value = { id: `e${entries.length}`, parentId, timestamp, ...entry };
		entries.push(value);
		parentId = value.id;
		return value.id;
	};
	append({ type: "model_change", provider: SUBAGENT_PROVIDER, modelId: "fixture" });
	append({ type: "thinking_level_change", thinkingLevel: "off" });
	const sources = [];
	for (let i = 0; i < 225; i++) {
		append({
			type: "message",
			message: { role: "user", content: [{ type: "text", text: `Synthetic task ${i}` }], timestamp: i * 2 },
		});
		const id = append({
			type: "message",
			message: {
				role: "assistant",
				api: "openai-completions",
				provider: SUBAGENT_PROVIDER,
				model: "fixture",
				content: [
					{ type: "text", text: `Synthetic progress ${i}.\n\n${"Historical result. ".repeat(15)}` },
					...(i < 30 ? [{ type: "toolCall", id: `root-${i}`, name: "codemode", arguments: {} }] : []),
				],
				stopReason: "stop",
				timestamp: i * 2 + 1,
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
		if (i < 30) sources.push(id);
	}
	for (let i = 0; i < snapshots; i++) {
		const task = i % 30;
		append({
			type: "custom",
			customType: "percho-ui-result",
			data: {
				version: 1,
				sourceEntryId: sources[task],
				rootToolCallId: `root-${task}`,
				toolCallId: `root-${task}/0`,
				order: 0,
				timestamp: 1000 + i,
				payload: {
					kind: "subagent",
					runs: [
						{
							agent: "worker",
							title: `Historical delegate ${task + 1}`,
							task: "Synthetic historical task",
							shortId: `A${task + 1}`,
							parentSessionId: owner,
							childSessionId: `historical-child-${task}`,
							round: 1,
							status: i + 30 >= snapshots ? "done" : "running",
							activity: {
								scope: "current-round",
								lastActivityAt: 1000 + i,
								truncated: true,
								events: Array.from({ length: 20 }, (_, n) => ({
									at: 1000 + n,
									event: "tool_execution_end",
									tool: "read",
									text: "Synthetic activity. ".repeat(8),
								})),
							},
						},
					],
				},
			},
		});
	}
	return `${entries.map((entry) => JSON.stringify(entry)).join("\n")}\n`;
}
