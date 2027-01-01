import type { AgentSessionEvent, ExtensionDialogRequest, SessionEvent, SessionGoal } from "@percho/shared";
import {
	appendOptimisticUserMessage,
	emptyTranscript,
	messagesToUIMessages,
	REDUCED_EVENT_TYPES,
	type ReducedEventTypeName,
	reduceEvent,
	removeOptimisticUserMessage,
	syncSteeringUserMessages,
} from "@percho/shared";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useTranscriptStore } from "./transcript";

function ev(type: string, extra: Record<string, unknown> = {}): AgentSessionEvent {
	return { type, ...extra } as AgentSessionEvent;
}

const canonicalSkill = (args?: string) =>
	`<skill name="mindmap" location="/tmp/skills/mindmap/SKILL.md">\nReferences are relative to /tmp/skills/mindmap.\n\n# Mind map\n\nBody\n</skill>${args ? `\n\n${args}` : ""}`;

describe("transcript reducer", () => {
	it("records a channel wake as a system note, not a user turn or compaction", () => {
		const state = reduceEvent(
			emptyTranscript(),
			ev("message_start", {
				message: {
					role: "custom",
					customType: "channel-wakeup",
					content: "中文后台内容",
					details: { topics: ["work", "team"] },
					timestamp: 42,
				},
			}),
		);
		expect(state.messages).toEqual([
			expect.objectContaining({ kind: "system", channelWake: { topics: ["work", "team"] }, timestamp: 42 }),
		]);
		expect(state.compacting).toBe(false);
		expect(state.messages[0]).not.toHaveProperty("compact");
	});
	it("records the first live execution receipt, not parameter generation or later updates", () => {
		const clock = vi.spyOn(Date, "now").mockReturnValue(100);
		try {
			let state = reduceEvent(emptyTranscript(), ev("agent_start"));
			state = reduceEvent(
				state,
				ev("message_update", {
					assistantMessageEvent: {
						type: "toolcall_start",
						contentIndex: 0,
						partial: { content: [{ type: "toolCall", name: "bash" }] },
					},
				}),
			);
			expect(state.streaming?.tools[0]?.startedAt).toBeUndefined();
			state = reduceEvent(
				state,
				ev("message_update", {
					assistantMessageEvent: {
						type: "toolcall_end",
						contentIndex: 0,
						toolCall: { id: "call", name: "bash", arguments: {} },
					},
				}),
			);
			clock.mockReturnValue(200);
			state = reduceEvent(
				state,
				ev("tool_execution_start", { toolCallId: "call", toolName: "bash", args: {} }),
			);
			clock.mockReturnValue(300);
			state = reduceEvent(
				state,
				ev("tool_execution_start", { toolCallId: "call", toolName: "bash", args: {} }),
			);
			state = reduceEvent(
				state,
				ev("tool_execution_update", {
					toolCallId: "call",
					partialResult: { content: [{ type: "text", text: "output" }] },
				}),
			);
			state = reduceEvent(
				state,
				ev("tool_execution_end", { toolCallId: "call", toolName: "bash", isError: false, result: {} }),
			);
			expect(state.streaming?.tools[0]).toMatchObject({ startedAt: 200, endedAt: 300, state: "done" });
		} finally {
			clock.mockRestore();
		}
	});
	it("六任务逐行排队、运行、完成和中止；最终结果覆盖部分结果", () => {
		let state = reduceEvent(emptyTranscript(), ev("agent_start"));
		state = reduceEvent(
			state,
			ev("tool_execution_start", {
				toolCallId: "six",
				toolName: "subagent",
				args: { tasks: Array.from({ length: 6 }, (_, i) => ({ task: `task ${i}` })) },
			}),
		);
		const results = ["running", "running", "running", "running", "queued", "queued"].map((status, i) => ({
			agent: "worker",
			task: `task ${i}`,
			status,
			exitCode: -1,
		}));
		const update = () => {
			state = reduceEvent(
				state,
				ev("tool_execution_update", {
					toolCallId: "six",
					toolName: "subagent",
					partialResult: { details: { results } },
				}),
			);
		};
		update();
		expect(state.streaming?.subagentRuns.map((r) => r.status)).toEqual([
			"running",
			"running",
			"running",
			"running",
			"queued",
			"queued",
		]);
		if (!results[0] || !results[4]) throw new Error("Missing subagent fixtures");
		results[0] = { ...results[0], status: "done", exitCode: 0 };
		results[4] = { ...results[4], status: "running" };
		update();
		expect(state.streaming?.subagentRuns.map((r) => r.status)).toEqual([
			"done",
			"running",
			"running",
			"running",
			"running",
			"queued",
		]);
		const summary = {
			changedFiles: [{ path: "file", added: 1, removed: 0 }],
			commands: [],
			failedCommands: 0,
			durationMs: 10,
		};
		state = reduceEvent(
			state,
			ev("tool_execution_end", {
				toolCallId: "six",
				toolName: "subagent",
				isError: false,
				result: {
					details: {
						results: results.map((r, i) => ({
							...r,
							status: i === 0 ? "aborted" : i === 1 ? "failed" : "done",
							summary,
						})),
					},
				},
			}),
		);
		expect(state.streaming?.subagentRuns.map((r) => r.status)).toEqual([
			"aborted",
			"error",
			"done",
			"done",
			"done",
			"done",
		]);
		expect(state.streaming?.subagentRuns.map((r) => r.key)).toEqual(
			Array.from({ length: 6 }, (_, i) => `six:${i}`),
		);
		expect(state.streaming?.subagentRuns[0]?.summary).toEqual(summary);
	});
	it("subagent 互斥事件生成系统消息（结构化 + 同扩展去重）", () => {
		let state = reduceEvent(emptyTranscript(), {
			type: "subagent_mutex",
			extensionPath: "/tmp/pi-subagents.ts",
			tools: ["subagent", "subagent_wait"],
		});
		expect(state.messages[0]).toMatchObject({ kind: "system" });
		expect((state.messages[0] as { mutex?: { extensionPath: string; tools: string[] } }).mutex).toEqual({
			extensionPath: "/tmp/pi-subagents.ts",
			tools: ["subagent", "subagent_wait"],
		});
		// 同一扩展再次打开会话重发事件时不累积重复通知
		state = reduceEvent(state, {
			type: "subagent_mutex",
			extensionPath: "/tmp/pi-subagents.ts",
			tools: ["subagent", "subagent_wait"],
		});
		expect(state.messages).toHaveLength(1);
		// 不同扩展各自一条
		state = reduceEvent(state, {
			type: "subagent_mutex",
			extensionPath: "/tmp/other-subagents.ts",
			tools: ["subagent"],
		});
		expect(state.messages).toHaveLength(2);
	});

	it("用户消息经 message_start 进入消息流", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "你好" }] },
		} as unknown as AgentSessionEvent);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({ kind: "user", text: "你好" });
	});

	describe("乐观用户气泡（发送瞬间回显，权威消息原位认领）", () => {
		const userStart = (text: string, images = 0) =>
			({
				type: "message_start",
				message: {
					role: "user",
					content: [
						{ type: "text", text },
						...Array.from({ length: images }, () => ({ type: "image", data: "AAAA", mimeType: "image/png" })),
					],
					timestamp: 1720000000000,
				},
			}) as unknown as AgentSessionEvent;

		it("权威消息到达时原位替换，不重复、不改变顺序", () => {
			let state = appendOptimisticUserMessage(emptyTranscript(), {
				text: "看下图",
				images: [{ data: "AAAA", mimeType: "image/png" }],
			}).state;
			expect(state.messages).toHaveLength(1);
			expect(state.messages[0]).toMatchObject({ kind: "user", text: "看下图", pending: true });

			state = reduceEvent(state, userStart("看下图", 1));
			expect(state.messages).toHaveLength(1);
			// 认领后 pending 清掉（找回按钮重新可用），其余字段以权威为准
			expect(state.messages[0]).toMatchObject({ kind: "user", text: "看下图", timestamp: 1720000000000 });
			expect((state.messages[0] as { pending?: boolean }).pending).toBeUndefined();
			expect((state.messages[0] as { images: unknown[] }).images).toHaveLength(1);
		});

		it("认领保留位置：乐观气泡前面已有消息时仍原位替换", () => {
			let state = reduceEvent(emptyTranscript(), userStart("上一条"));
			state = appendOptimisticUserMessage(state, { text: "这一条", images: [] }).state;
			state = reduceEvent(state, userStart("这一条"));
			expect(state.messages.map((m) => (m.kind === "user" ? m.text : m.kind))).toEqual(["上一条", "这一条"]);
		});

		it("中间夹了 system 通知行照样认领（只遮掉夹上来的其他用户消息）", () => {
			let state = appendOptimisticUserMessage(emptyTranscript(), { text: "看下图", images: [] }).state;
			state = reduceEvent(state, { type: "subagent_mutex", extensionPath: "/tmp/x.ts", tools: ["subagent"] });
			state = reduceEvent(state, userStart("看下图"));
			expect(state.messages.map((m) => (m.kind === "user" ? m.text : m.kind))).toEqual(["看下图", "system"]);
		});

		it("外来用户消息先到 → 它会占用 pending 槽位（位置判据的已知取舍），本次消息随后正常追加", () => {
			// 位置判据不比对文本（skill/模板展开后文本会变，比不了）——代价就是这条尾巴上的极端情形：
			// 扩展注入的 user 消息若恰好在图片缩放那几百 ms 里抢到前面，会占据乐观气泡的位置。
			// 选择接受：两条都在、随后 loadHistory 会按服务端顺序重建，而比对文本会把 skill 展开误判成不匹配。
			let state = appendOptimisticUserMessage(emptyTranscript(), { text: "我的", images: [] }).state;
			state = reduceEvent(state, userStart("别人的"));
			state = reduceEvent(state, userStart("我的"));
			expect(state.messages.map((m) => (m.kind === "user" ? m.text : m.kind))).toEqual(["别人的", "我的"]);
		});

		it("没有 pending 时照常追加（历史回放/多端同步不受影响）", () => {
			const state = reduceEvent(emptyTranscript(), userStart("普通发送"));
			expect(state.messages).toHaveLength(1);
			expect((state.messages[0] as { pending?: boolean }).pending).toBeUndefined();
		});

		it.each(["恢复时的新消息", "暂停前的消息"])(
			"暂停恢复按受理顺序认领多个气泡，恢复正文为 %s",
			(resumeText) => {
				let state = appendOptimisticUserMessage(emptyTranscript(), {
					text: "暂停前的消息",
					images: [],
				}).state;
				state = reduceEvent(state, ev("agent_start"));
				state = reduceEvent(state, {
					type: "compaction_pause",
					pause: { reason: "nothing-to-compact" },
				});
				state = reduceEvent(state, { type: "queue_update", steering: [], followUp: ["暂停前的消息"] });
				state = reduceEvent(state, { type: "agent_settled", aborted: false });
				state = appendOptimisticUserMessage(state, { text: resumeText, images: [] }).state;
				state = reduceEvent(state, ev("agent_start"));
				state = reduceEvent(state, { type: "compaction_pause", pause: null });

				state = reduceEvent(state, userStart("暂停前的消息"));
				expect(state.messages).toHaveLength(2);
				expect(state.messages[0]).toMatchObject({ kind: "user", text: "暂停前的消息" });
				expect(state.messages[0]).not.toHaveProperty("pending");
				expect(state.messages[1]).toMatchObject({ kind: "user", text: resumeText, pending: true });

				state = reduceEvent(state, userStart(resumeText));
				state = reduceEvent(state, { type: "queue_update", steering: [], followUp: [] });
				expect(
					state.messages.map((message) => (message.kind === "user" ? message.text : message.kind)),
				).toEqual(["暂停前的消息", resumeText]);
				expect(state.messages.every((message) => message.kind !== "user" || !message.pending)).toBe(true);
			},
		);

		it("多个待认领气泡之间夹系统通知时仍按顺序认领", () => {
			let state = appendOptimisticUserMessage(emptyTranscript(), { text: "旧消息", images: [] }).state;
			state = reduceEvent(state, { type: "subagent_mutex", extensionPath: "/tmp/x.ts", tools: ["subagent"] });
			state = appendOptimisticUserMessage(state, { text: "新消息", images: [] }).state;
			state = reduceEvent(state, userStart("旧消息", 1));
			state = reduceEvent(state, userStart("新消息"));
			expect(
				state.messages.map((message) => (message.kind === "user" ? message.text : message.kind)),
			).toEqual(["旧消息", "system", "新消息"]);
			expect(state.messages[0]).toMatchObject({
				kind: "user",
				images: [{ data: "AAAA", mimeType: "image/png" }],
			});
			expect(state.messages.every((message) => message.kind !== "user" || !message.pending)).toBe(true);
		});

		it("撤回只删未认领的那条", () => {
			const first = appendOptimisticUserMessage(emptyTranscript(), { text: "发失败的", images: [] });
			expect(removeOptimisticUserMessage(first.state, first.id).messages).toHaveLength(0);

			const claimed = reduceEvent(first.state, userStart("发失败的"));
			expect(removeOptimisticUserMessage(claimed, first.id).messages).toHaveLength(1);
		});
	});

	it("canonical skill 用户消息紧凑投影，并保留 sourceText 供撤回定位", () => {
		let state = reduceEvent(emptyTranscript(), {
			type: "message_start",
			message: { role: "user", content: canonicalSkill("topic\nmore"), timestamp: 1720000000000 },
		} as unknown as AgentSessionEvent);
		expect(state.messages[0]).toMatchObject({
			kind: "user",
			text: "topic\nmore",
			skill: { name: "mindmap", args: "topic\nmore" },
			sourceText: canonicalSkill("topic\nmore"),
			timestamp: 1720000000000,
		});

		state = reduceEvent(emptyTranscript(), {
			type: "message_start",
			message: { role: "user", content: canonicalSkill() },
		} as unknown as AgentSessionEvent);
		expect(state.messages[0]).toMatchObject({
			kind: "user",
			text: "",
			skill: { name: "mindmap", args: undefined },
			sourceText: canonicalSkill(),
		});
	});

	it("用户消息透传 SDK timestamp（撤回兑底定位用），缺省回退本地时间", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "message_start",
			message: { role: "user", content: "带时间戳", timestamp: 1720000000000 },
		} as unknown as AgentSessionEvent);
		expect(state.messages[0]).toMatchObject({ kind: "user", timestamp: 1720000000000 });

		state = emptyTranscript();
		const before = Date.now();
		state = reduceEvent(state, {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "无时间戳" }] },
		} as unknown as AgentSessionEvent);
		const ts = (state.messages[0] as { timestamp: number }).timestamp;
		expect(ts).toBeGreaterThanOrEqual(before);
	});

	it("message_start 提取图片块为 images", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "message_start",
			message: {
				role: "user",
				content: [
					{ type: "image", data: "AAAA", mimeType: "image/png" },
					{ type: "text", text: "看图" },
				],
			},
		} as unknown as AgentSessionEvent);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "user",
			text: "看图",
			images: [{ data: "AAAA", mimeType: "image/png" }],
		});
	});

	it("agent_start 进入流式，text_delta 累积", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		expect(state.phase).toBe("streaming");
		expect(state.agentActive).toBe(true);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hello" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: " world" },
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.text).toBe("Hello world");
	});

	it("thinking 活动按 contentIndex 累积并保持首次到达位置", () => {
		let state = reduceEvent(emptyTranscript(), ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "先" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "想" },
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.activity).toEqual([{ id: "h0", kind: "thinking", text: "先想" }]);
	});

	it("交错 thinking 与 tool 活动各自保留内容和到达顺序", () => {
		let state = reduceEvent(emptyTranscript(), ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "第一段" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: { content: [{}, { type: "toolCall", name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 1, delta: '{"command":"ls"}' },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 2, delta: "第二段" },
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.activity).toEqual([
			{ id: "h0", kind: "thinking", text: "第一段" },
			{ id: "c1", kind: "tool", name: "bash", args: '{"command":"ls"}' },
			{ id: "h2", kind: "thinking", text: "第二段" },
		]);
	});

	it("turn_end 固化为 assistant 消息并回到 idle", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "Hi" },
		} as unknown as AgentSessionEvent);
		// 固化消息复用流式容器预生成的 id（流式 → 固化不 remount，Markdown 平滑输出续播）
		const streamingId = state.streaming?.id;
		expect(streamingId).toBeTruthy();
		state = reduceEvent(state, ev("turn_end"));
		expect(state.phase).toBe("idle");
		expect(state.streaming).toBeNull();
		// turn_end 不结束 run：agentActive 保持（后续可能还有 turn）
		expect(state.agentActive).toBe(true);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({ kind: "assistant", text: "Hi", id: streamingId });

		// run 结束（agent_end 无 willRetry）→ agentActive false
		state = reduceEvent(state, ev("agent_end", { willRetry: false, messages: [] }));
		expect(state.agentActive).toBe(false);
		// agent_settled 也置 false
		state = reduceEvent(state, ev("agent_start"));
		expect(state.agentActive).toBe(true);
		state = reduceEvent(state, ev("agent_settled"));
		expect(state.agentActive).toBe(false);
	});

	it("多轮工具循环：turn_start 重置容器，各轮内容分别固化为消息", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));

		// 第一轮：思考 + 2 个 bash
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "看一下" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: { toolCalls: [{ name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: { id: "tc1", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "bash",
			result: { output: "src" },
			isError: false,
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, ev("turn_end"));
		expect(state.streaming).toBeNull();
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "assistant",
			thinking: "看一下",
		});

		// 第二轮：新 turn_start 后继续累积，不得丢弃
		state = reduceEvent(state, ev("turn_start"));
		expect(state.phase).toBe("streaming");
		expect(state.streaming?.text).toBe("");
		expect(state.streaming?.tools).toHaveLength(0);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "再看" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 0, delta: "答案是 src" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, ev("turn_end"));
		state = reduceEvent(state, ev("agent_end", { willRetry: false, messages: [] }));

		expect(state.messages).toHaveLength(2);
		expect(state.messages[1]).toMatchObject({
			kind: "assistant",
			thinking: "再看",
			text: "答案是 src",
		});
	});

	it("toolcall 事件累积为工具卡片，tool_execution_* 流式输出", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "toolcall_delta", contentIndex: 0, delta: '{"command":"ls"}' },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools).toHaveLength(1);
		expect(state.streaming?.tools[0]).toMatchObject({ id: "tc1", name: "bash" });

		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "bash",
			args: { command: "ls" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_update",
			toolCallId: "tc1",
			toolName: "bash",
			args: {},
			partialResult: { output: "a.txt\nb.txt" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "bash",
			result: {},
			isError: false,
		} as unknown as AgentSessionEvent);
		const tool = state.streaming?.tools[0];
		expect(tool?.state).toBe("done");
		expect(tool?.output).toContain("a.txt");

		state = reduceEvent(state, ev("turn_end"));
		expect(state.messages[0]).toMatchObject({ kind: "assistant" });
	});

	it("并行两个 toolcall：contentIndex 交错时按块匹配，两个都能 done", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		// ci=0 与 ci=1 各自 start
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { content: [{ type: "toolCall", name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: {
					content: [
						{ type: "toolCall", name: "bash" },
						{ type: "toolCall", name: "grep" },
					],
				},
			},
		} as unknown as AgentSessionEvent);
		// delta 交错到来（SDK 保证事件可按任意块交错）
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 1,
				delta: '{"pattern":"ui"',
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_delta",
				contentIndex: 0,
				delta: '{"command":"ls"',
			},
		} as unknown as AgentSessionEvent);
		// end 交错：先 ci=1 再 ci=0
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: { id: "call_b", name: "grep", arguments: { pattern: "ui" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "call_a", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools).toHaveLength(2);
		expect(state.streaming?.tools[0]).toMatchObject({ id: "call_a", name: "bash" });
		expect(state.streaming?.tools[1]).toMatchObject({ id: "call_b", name: "grep" });
		// 执行事件各自匹配
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "call_b",
			toolName: "grep",
			result: {},
			isError: false,
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "call_a",
			toolName: "bash",
			result: {},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools.every((t) => t.state === "done")).toBe(true);
	});

	it("同 turn 正文后的工具拆分为独立 meta 消息（保住 text→toolCall 交错时序）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		// turn 块序：[thinking, tool(pre), text, tool(post)] —— 模型“任务完成，清空列表”+todo clear 的典型交错
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "thinking_delta", contentIndex: 0, delta: "想一下" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 1,
				partial: { content: [{}, { type: "toolCall", name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 1,
				toolCall: { id: "tc1", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 2, delta: "任务完成，清空列表" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 3,
				partial: { content: [{}, {}, {}, { type: "toolCall", name: "todo" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 3,
				toolCall: { id: "tc2", name: "todo", arguments: { todos: [] } },
			},
		} as unknown as AgentSessionEvent);
		// 流式期就记录正文起点锚：后续工具按 blockIndex 判定在正文之后
		expect(state.streaming?.textBlockIndex).toBe(2);
		const streamingId = state.streaming?.id;
		state = reduceEvent(state, ev("turn_end"));
		// 固化拆两条：msg1 = thinking + 正文前工具 + 正文（保留流式 id）；msg2 = 正文后工具（无正文）
		expect(state.messages).toHaveLength(2);
		expect(state.messages[0]).toMatchObject({
			kind: "assistant",
			text: "任务完成，清空列表",
			thinking: "想一下",
			tools: [{ id: "tc1" }],
			id: streamingId,
		});
		expect(state.messages[1]).toMatchObject({
			kind: "assistant",
			text: "",
			thinking: "",
			tools: [{ id: "tc2" }],
		});
	});

	it("正文在工具前的 turn 不拆分（现状路径不变）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { content: [{ type: "toolCall", name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "结果如下" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, ev("turn_end"));
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "assistant",
			text: "结果如下",
			tools: [{ id: "tc1" }],
		});
	});

	it("agent_end willRetry 保持流式，无重试回到 idle", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "agent_end",
			messages: [],
			willRetry: true,
		} as unknown as AgentSessionEvent);
		expect(state.phase).toBe("streaming");
		state = reduceEvent(state, {
			type: "agent_end",
			messages: [],
			willRetry: false,
		} as unknown as AgentSessionEvent);
		expect(state.phase).toBe("idle");
	});

	it("compaction_start 追加进行中系统消息，compaction_end 更新为摘要", () => {
		let state = emptyTranscript();
		expect(state.compacting).toBe(false);
		state = reduceEvent(state, {
			type: "compaction_start",
			reason: "manual",
		} as unknown as AgentSessionEvent);
		expect(state.compacting).toBe(true);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "system",
			compact: { status: "running", reason: "manual" },
		});
		const pendingId = state.messages[0]?.id;

		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "manual",
			aborted: false,
			willRetry: false,
			result: {
				summary: "讨论了图片上传实现",
				firstKeptEntryId: "x",
				tokensBefore: 12000,
				estimatedTokensAfter: 6000,
			},
		} as unknown as AgentSessionEvent);
		expect(state.compacting).toBe(false);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "system",
			id: pendingId,
			compact: {
				status: "done",
				summary: "讨论了图片上传实现",
				tokensBefore: 12000,
				tokensAfter: 6000,
			},
		});
	});

	it("compaction_end 后历史消息完整保留（问题一搭车修复：不再整体重置）", () => {
		// 预置：一轮完整对话（user + assistant 正文）已固化在消息流里
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "message_start",
			message: { role: "user", content: "早前的用户消息", timestamp: 1 },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, { type: "agent_start" } as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", delta: "早前的助手回复" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, { type: "turn_end" } as unknown as AgentSessionEvent);
		const before = state.messages.filter((m) => m.kind !== "system");
		expect(before.length).toBeGreaterThanOrEqual(2);

		// 压缩分界线到达：只追加 system 消息，历史消息原样保留（不再 loadHistory 重建）
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "threshold",
			aborted: false,
			willRetry: false,
			result: { summary: "压缩摘要", firstKeptEntryId: "x", tokensBefore: 9000, estimatedTokensAfter: 3000 },
		} as unknown as AgentSessionEvent);
		const after = state.messages.filter((m) => m.kind !== "system");
		expect(after).toHaveLength(before.length);
		expect(after[0]).toBe(before[0]);
		expect(state.messages.some((m) => m.kind === "system")).toBe(true);
	});

	it("compaction_end 无进行中消息时追加；aborted 显示取消状态", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "threshold",
			aborted: true,
			willRetry: false,
		} as unknown as AgentSessionEvent);
		expect(state.compacting).toBe(false);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({
			kind: "system",
			compact: { status: "cancelled", reason: "threshold" },
		});
	});

	it("compaction_end 失败：剥掉 SDK errorMessage 自带的 Compaction failed 前缀", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "compaction_end",
			reason: "manual",
			aborted: false,
			willRetry: false,
			errorMessage: "Compaction failed: Nothing to compact (session too small)",
		} as unknown as AgentSessionEvent);
		expect(state.compacting).toBe(false);
		expect(state.messages[0]).toMatchObject({
			kind: "system",
			compact: {
				status: "error",
				reason: "manual",
				errorMessage: "Nothing to compact (session too small)",
			},
		});
	});

	it("pending_messages 整组替换待发送列表（排队/投递/清空同一通道）", () => {
		const item = (text: string) => ({ id: text, kind: "queue" as const, text, images: [] });
		let state = emptyTranscript();
		expect(state.pendingMessages).toEqual([]);
		state = reduceEvent(state, ev("pending_messages", { pendingMessages: [item("第一条")] }));
		expect(state.pendingMessages).toEqual([item("第一条")]);
		state = reduceEvent(state, ev("pending_messages", { pendingMessages: [item("第二条"), item("第三条")] }));
		expect(state.pendingMessages).toEqual([item("第二条"), item("第三条")]);
		// 投递完成推空数组
		state = reduceEvent(state, ev("pending_messages", { pendingMessages: [] }));
		expect(state.pendingMessages).toEqual([]);
		// SDK 自己的 queue_update 不再驱动 UI 状态
		state = reduceEvent(state, ev("queue_update", { steering: [], followUp: ["旧通道"] }));
		expect(state.pendingMessages).toEqual([]);
	});

	it("引导气泡跟着列表走：有这条就补气泡，投递后收掉，message_start 原位转正", () => {
		const steer = (id: string) => ({ id, kind: "steer" as const, text: id, images: [] });
		let state = reduceEvent(emptyTranscript(), ev("pending_messages", { pendingMessages: [steer("s1")] }));
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({ pending: true, steering: { itemId: "s1" } });
		// 重复事件不重复插气泡
		state = syncSteeringUserMessages(state);
		expect(state.messages).toHaveLength(1);
		// 列表里没有这条了 = 已投递或被清空
		state = reduceEvent(state, ev("pending_messages", { pendingMessages: [] }));
		expect(state.messages).toHaveLength(0);

		// 投递：message_start 认领位置，气泡转成真实用户消息
		state = reduceEvent(emptyTranscript(), ev("pending_messages", { pendingMessages: [steer("s2")] }));
		state = reduceEvent(state, {
			type: "message_start",
			message: {
				role: "user",
				content: [{ type: "text", text: "s2" }],
				timestamp: 10,
			},
		} as never);
		expect(state.messages).toHaveLength(1);
		expect(state.messages[0]).toMatchObject({ kind: "user", text: "s2" });
		expect((state.messages[0] as { pending?: boolean }).pending).toBeUndefined();
	});

	it("show_image：结束时按原工具位置把图片放在后续正文之前", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "show_image" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "show_image", arguments: { paths: ["a.png", "b.png"] } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "show_image",
			result: {
				content: [{ type: "text", text: "2 images displayed to the user in the chat: a.png, b.png" }],
				details: {
					paths: ["a.png", "b.png"],
					images: [
						{ data: "AAAA", mimeType: "image/png" },
						{ data: "BBBB", mimeType: "image/png" },
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		// 图片先进缓冲（不落 messages），工具卡仍 done
		expect(state.messages).toHaveLength(0);
		expect(state.streaming?.pendingImages).toHaveLength(1);
		expect(state.streaming?.tools[0]?.state).toBe("done");

		// 工具在正文前：结束后保留元数据 → 图片 → 正文，与历史回放一致。
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: { type: "text_delta", contentIndex: 1, delta: "这是两张图" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, ev("turn_end"));
		expect(state.messages.map((m) => m.kind)).toEqual(["assistant", "image", "assistant"]);
		expect(state.messages[2]).toMatchObject({ text: "这是两张图", tools: [], generation: null });
		expect(state.messages[1]).toMatchObject({
			kind: "image",
			images: [
				{ data: "AAAA", mimeType: "image/png" },
				{ data: "BBBB", mimeType: "image/png" },
			],
			paths: ["a.png", "b.png"],
		});
	});

	it("show_image 无正文内容时 turn_end 仍落缓冲图片（防御分支）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		// 直接构造：streaming 无任何 text/thinking/tools 但带缓冲图片
		state = {
			...state,
			streaming: state.streaming && {
				...state.streaming,
				pendingImages: [{ images: [{ data: "AAAA", mimeType: "image/png" }], paths: ["a.png"] }],
			},
		};
		state = reduceEvent(state, ev("turn_end"));
		expect(state.messages.map((m) => m.kind)).toEqual(["image"]);
	});

	it("show_image 出错或其他工具带 details：不产出图片消息", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "show_image", arguments: { path: "missing.png" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "show_image",
			result: { content: [{ type: "text", text: "file not found" }] },
			isError: true,
		} as unknown as AgentSessionEvent);
		expect(state.messages).toHaveLength(0);

		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc2",
			toolName: "webfetch",
			result: {
				content: [{ type: "text", text: "page" }],
				details: { url: "https://x", image: { data: "AAAA", mimeType: "image/png" } },
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.messages).toHaveLength(0);
	});

	it("subagent：tool_execution_start 建独立工作中行并从工具区移出", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "subagent" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "subagent", arguments: { agent: "reviewer", task: "review diff" } },
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools).toHaveLength(1);
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "subagent",
			args: { agent: "reviewer", task: "review diff" },
		} as unknown as AgentSessionEvent);
		// 从折叠工具区移出，进入独立 running 行
		expect(state.streaming?.tools).toHaveLength(0);
		expect(state.streaming?.subagentRuns).toHaveLength(1);
		expect(state.streaming?.subagentRuns[0]).toMatchObject({
			agent: "reviewer",
			task: "review diff",
			status: "queued",
		});
	});

	it("subagent：progress 在运行中回填 sessionFile，保住 running 状态", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-progress",
			toolName: "subagent",
			args: { agent: "reviewer", task: "review diff" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_update",
			toolCallId: "tc-progress",
			toolName: "subagent",
			partialResult: {
				details: {
					mode: "single",
					results: [
						{
							agent: "reviewer",
							task: "review diff",
							exitCode: -1,
							artifactPaths: { jsonlPath: "/tmp/subagent-running.jsonl" },
						},
					],
				},
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns[0]).toMatchObject({
			status: "running",
			sessionFile: "/tmp/subagent-running.jsonl",
		});
	});

	it("subagent：tool_execution_start 移出折叠区时同步摘除 ticker 活动条目（不进 Working 预览行）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		// toolcall_start 建立 tools 条目 + activity 预览条目（id = c${contentIndex}）
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 2,
				partial: { toolCalls: [{ name: "subagent" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 2,
				toolCall: { id: "tc-sub", name: "subagent", arguments: { agent: "scout", task: "侦察" } },
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.activity.some((a) => a.id === "c2")).toBe(true);
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc-sub",
			toolName: "subagent",
			args: { agent: "scout", task: "侦察" },
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools).toHaveLength(0);
		expect(state.streaming?.activity.some((a) => a.id === "c2")).toBe(false);
		expect(state.streaming?.subagentRuns).toHaveLength(1);
		// end 兑底分支（无 start 占位但 details 命中）：同样摘除
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 3,
				partial: { toolCalls: [{ name: "subagent" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 3,
				toolCall: { id: "tc-sub2", name: "subagent", arguments: { action: "list" } },
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.activity.some((a) => a.id === "c3")).toBe(true);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc-sub2",
			toolName: "subagent",
			result: {
				content: [{ type: "text", text: "done" }],
				details: { mode: "single", results: [{ agent: "scout", exitCode: 0 }] },
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.activity.some((a) => a.id === "c3")).toBe(false);
	});

	it("subagent：parallel tasks 建多个占位并整体替换，不残留占位", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "parallel-1",
			toolName: "subagent",
			args: {
				tasks: [
					{ agent: "scout", task: "read one" },
					{ agent: "scout", task: "read two" },
				],
			},
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(2);
		expect(state.streaming?.subagentRuns.map((run) => run.status)).toEqual(["queued", "queued"]);
		expect(state.streaming?.subagentRuns.map((run) => run.key)).toEqual(["parallel-1:0", "parallel-1:1"]);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "parallel-1",
			toolName: "subagent",
			result: {
				content: [{ type: "text", text: "done" }],
				details: {
					mode: "parallel",
					results: [
						{ agent: "scout", task: "read one", exitCode: 0, sessionFile: "/one.jsonl" },
						{ agent: "scout", task: "read two", exitCode: 0, sessionFile: "/two.jsonl" },
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(2);
		expect(state.streaming?.subagentRuns.every((run) => run.status === "done")).toBe(true);
		expect(state.streaming?.subagentRuns.map((run) => run.sessionFile)).toEqual(["/one.jsonl", "/two.jsonl"]);
	});

	it("subagent：tool_execution_end 用 details 完善运行组，turn_end 固化为独立消息", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "subagent",
			args: { agent: "reviewer" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "subagent",
			result: {
				content: [{ type: "text", text: "reviewed" }],
				details: {
					artifacts: { dir: "/tmp/runs/abc" },
					results: [
						{
							index: 0,
							agent: "reviewer",
							task: "review diff",
							exitCode: 0,
							model: "anthropic/claude",
							usage: { totalTokens: { tokens: 12345 } },
							sessionFile: "/Users/x/.pi/agent/sessions/x/sub-agent-1.jsonl",
						},
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(1);
		expect(state.streaming?.subagentRuns[0]).toMatchObject({
			agent: "reviewer",
			task: "review diff",
			status: "done",
			model: "anthropic/claude",
			tokens: 12345,
			exitCode: 0,
			artifactsDir: "/tmp/runs/abc",
			sessionFile: "/Users/x/.pi/agent/sessions/x/sub-agent-1.jsonl",
		});
		// 无正文也固化（subagent 独立消息在 assistant 前补位）
		state = reduceEvent(state, ev("turn_end"));
		expect(state.messages.map((m) => m.kind)).toEqual(["subagent"]);
		expect(state.messages[0]).toMatchObject({
			kind: "subagent",
			runs: [{ agent: "reviewer", status: "done" }],
		});
	});

	it("subagent：一次调用多个子代理（fanout）替换占位组；错误标记", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "subagent",
			args: { agent: "reviewer" },
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "subagent",
			result: {
				content: [{ type: "text", text: "done" }],
				details: {
					results: [
						{ agent: "r1", exitCode: 0, sessionFile: "/s1.jsonl" },
						{ agent: "r2", exitCode: 1, error: "boom", sessionFile: "/s2.jsonl" },
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(2);
		expect(state.streaming?.subagentRuns[1]).toMatchObject({ agent: "r2", status: "error" });
	});

	it("subagent：非 subagent 工具但 details 带 results/sessionFile（结构检测兜底）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc9",
			toolName: "custom_delegate",
			result: {
				content: [{ type: "text", text: "done" }],
				details: {
					results: [{ agent: "scout", sessionFile: "/s.jsonl" }],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(1);
		expect(state.streaming?.subagentRuns[0]).toMatchObject({ agent: "scout", status: "done" });
	});

	it("subagent：management（action）调用不建独立行，留在工具折叠区", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "subagent" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "subagent", arguments: { action: "list" } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_start",
			toolCallId: "tc1",
			toolName: "subagent",
			args: { action: "list" },
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(0);
		expect(state.streaming?.tools).toHaveLength(1);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "subagent",
			result: { content: [{ type: "text", text: "6 agents" }], details: { mode: "management", results: [] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(0);
		expect(state.streaming?.tools[0]?.state).toBe("done");
	});

	it("subagent：wait 工具 details.completions 提取子代理行（后台并行）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc4",
			toolName: "subagent_wait",
			result: {
				content: [{ type: "text", text: "all done" }],
				details: {
					mode: "management",
					results: [],
					completions: [
						{
							runId: "r1",
							agent: "workflow",
							success: true,
							results: [
								{ agent: "scout", success: true },
								{
									agent: "worker",
									success: true,
									artifactPaths: { outputPath: "/Users/x/.pi/agent/sessions/x/sub.jsonl" },
								},
								{
									agent: "worker",
									success: false,
									artifactPaths: { outputPath: "/Users/x/.pi/agent/sessions/x/sub2.jsonl" },
								},
							],
						},
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(3);
		expect(state.streaming?.subagentRuns[1]).toMatchObject({
			agent: "worker",
			status: "done",
			sessionFile: "/Users/x/.pi/agent/sessions/x/sub.jsonl",
		});
		expect(state.streaming?.subagentRuns[2]).toMatchObject({ agent: "worker", status: "error" });
	});

	it("subagent：普通工具带无关 details 不进子代理行", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc3",
			toolName: "bash",
			result: { content: [{ type: "text", text: "ok" }], details: { url: "https://x" } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.subagentRuns).toHaveLength(0);
	});

	it("todo：tool_execution_end 设置/替换/清空列表，turn_end 后保留", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "todo",
			result: {
				content: [{ type: "text", text: "Current task list:\n1. [in_progress] a" }],
				details: {
					todos: [
						{ content: "a", status: "in_progress" },
						{ content: "b", status: "pending" },
					],
				},
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([
			{ content: "a", status: "in_progress" },
			{ content: "b", status: "pending" },
		]);
		// turn_end 固化消息不清理 todos（跨 turn 存活）
		state = reduceEvent(state, ev("turn_end"));
		expect(state.todos).toHaveLength(2);

		// 再次调用整体替换
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc2",
			toolName: "todo",
			result: { details: { todos: [{ content: "c", status: "completed" }] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([{ content: "c", status: "completed" }]);

		// 空数组 = 清空
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc3",
			toolName: "todo",
			result: { details: { todos: [] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([]);
	});

	it("todo：error 结果忽略；非 todo 工具带 todos details 不误触发", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "todo",
			result: { details: { todos: [{ content: "a", status: "pending" }] } },
			isError: true,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([]);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc2",
			toolName: "webfetch",
			result: { details: { todos: [{ content: "a", status: "pending" }] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([]);
	});

	it("todo：无流式容器时也能提取（容错分支）", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "todo",
			result: { details: { todos: [{ content: "a", status: "in_progress" }] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.todos).toEqual([{ content: "a", status: "in_progress" }]);
	});

	it("edit：tool_execution_end 把 details.patch 存进 UIToolCall.diff（turn-diff 数据源）", () => {
		const PATCH = `--- src/a.ts\n+++ src/a.ts\n@@ -1 +1 @@\n-old\n+new\n`;
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "edit" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "edit", arguments: { path: "src/a.ts", edits: [] } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "edit",
			result: {
				content: [{ type: "text", text: "ok" }],
				details: { diff: "...", patch: PATCH, firstChangedLine: 1 },
			},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools[0]?.diff).toBe(PATCH);

		// turn_end 固化后 diff 随消息存活
		state = reduceEvent(state, ev("turn_end"));
		const assistant = state.messages[0];
		if (assistant?.kind !== "assistant") throw new Error("expected assistant");
		expect(assistant.tools[0]?.diff).toBe(PATCH);
	});

	it("edit：error / details 缺 patch 时不写 diff 字段", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "edit" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "edit", arguments: { path: "a", edits: [] } },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "edit",
			result: { content: [{ type: "text", text: "no match" }], details: { patch: "--- a\n+++ b\n" } },
			isError: true,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools[0]?.diff).toBeUndefined();
	});

	it("轮次计时：tool_execution_end 盖 endedAt，agent_end/settled 盖 runEndedAt，agent_start 清", () => {
		let state = emptyTranscript();
		state = reduceEvent(state, ev("agent_start"));
		expect(state.runEndedAt).toBeUndefined();
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_start",
				contentIndex: 0,
				partial: { toolCalls: [{ name: "bash" }] },
			},
		} as unknown as AgentSessionEvent);
		state = reduceEvent(state, {
			type: "message_update",
			assistantMessageEvent: {
				type: "toolcall_end",
				contentIndex: 0,
				toolCall: { id: "tc1", name: "bash", arguments: { command: "ls" } },
			},
		} as unknown as AgentSessionEvent);
		const before = Date.now();
		state = reduceEvent(state, {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "bash",
			result: {},
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(state.streaming?.tools[0]?.endedAt).toBeGreaterThanOrEqual(before);
		state = reduceEvent(state, ev("turn_end"));
		// 固化后 endedAt 随消息存活（计时派生数据源）
		const assistant = state.messages[0];
		if (assistant?.kind !== "assistant") throw new Error("expected assistant");
		expect(assistant.tools[0]?.endedAt).toBeGreaterThanOrEqual(before);
		// willRetry=true 是重试中，run 未终结不盖戳
		state = reduceEvent(state, ev("agent_end", { willRetry: true, messages: [] }));
		expect(state.runEndedAt).toBeUndefined();
		const endBefore = Date.now();
		state = reduceEvent(state, ev("agent_end", { willRetry: false, messages: [] }));
		expect(state.runEndedAt).toBeGreaterThanOrEqual(endBefore);
		// 新 run 开工清旧戳
		state = reduceEvent(state, ev("agent_start"));
		expect(state.runEndedAt).toBeUndefined();
		// agent_settled 竞底路径也盖戳
		state = reduceEvent(state, ev("agent_settled"));
		expect(state.runEndedAt).toBeGreaterThanOrEqual(endBefore);
	});
});

describe("messagesToUIMessages 历史回放", () => {
	it("replays channel sources as a system note without retaining the live copy", () => {
		const messages = messagesToUIMessages([
			{ role: "channel-wakeup", text: "", topics: ["work"], timestamp: 2 },
		]);
		expect(messages).toEqual([
			expect.objectContaining({ kind: "system", channelWake: { topics: ["work"] }, timestamp: 2 }),
		]);
		useTranscriptStore.getState().applyEvent(
			"channel-history",
			ev("message_start", {
				message: {
					role: "custom",
					customType: "channel-wakeup",
					details: { topics: ["work"] },
					timestamp: 2,
				},
			}),
		);
		useTranscriptStore.getState().loadHistory("channel-history", messages);
		expect(useTranscriptStore.getState().bySession["channel-history"]?.messages).toEqual(messages);
	});
	it("user 消息透传 entryId（撤回精确定位用）", () => {
		const ui = messagesToUIMessages([
			{ role: "user", text: "撤我", thinking: "", tools: [], images: [], timestamp: 1, entryId: "e1" },
			{ role: "assistant", text: "好", thinking: "", tools: [], images: [], timestamp: 2 },
		]);
		expect(ui[0]).toMatchObject({ kind: "user", entryId: "e1" });
		expect(ui[1]).not.toHaveProperty("entryId", "e1");
	});

	it("skill 历史消息保留紧凑元数据与 sourceText", () => {
		const sourceText = canonicalSkill("layout");
		const ui = messagesToUIMessages([
			{
				role: "user",
				text: "layout",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 1,
				skill: { name: "mindmap", args: "layout" },
				sourceText,
			},
			{
				role: "user",
				text: "",
				thinking: "",
				tools: [],
				images: [],
				timestamp: 2,
				skill: { name: "mindmap", args: undefined },
				sourceText: canonicalSkill(),
			},
		]);
		expect(ui[0]).toMatchObject({
			kind: "user",
			text: "layout",
			skill: { name: "mindmap", args: "layout" },
			sourceText,
		});
		expect(ui[1]).toMatchObject({ kind: "user", text: "", skill: { name: "mindmap", args: undefined } });
	});

	it("历史 mapper 原样展示 user、assistant 与工具输出（不剥任何 tag）", () => {
		const raw = '<acp tokens="55" type="bash">m00058</acp>';
		const ui = messagesToUIMessages([
			{
				role: "user",
				text: `问题\n${raw}`,
				thinking: "",
				tools: [],
				images: [],
				timestamp: 1,
			},
			{
				role: "assistant",
				text: raw,
				thinking: "",
				tools: [{ id: "tool", name: "bash", args: "{}", output: `结果\n${raw}`, isError: false }],
				images: [],
				timestamp: 2,
			},
		]);
		expect(ui[0]).toMatchObject({ kind: "user", text: `问题\n${raw}` });
		expect((ui[0] as { sourceText?: string }).sourceText).toBeUndefined();
		expect(ui[1]).toMatchObject({
			kind: "assistant",
			text: raw,
			tools: [{ output: `结果\n${raw}` }],
		});
	});

	it("image 角色消息还原为图片消息，位置保持", () => {
		const ui = messagesToUIMessages([
			{ role: "user", text: "看图", thinking: "", tools: [], images: [], timestamp: 1 },
			{
				role: "assistant",
				text: "这是 logo",
				thinking: "",
				tools: [{ id: "tc1", name: "show_image", args: '{"path":"logo.png"}', output: "", isError: false }],
				images: [],
				timestamp: 2,
			},
			{ role: "image", images: [{ data: "AAAA", mimeType: "image/png" }], paths: ["logo.png"], timestamp: 3 },
		]);
		expect(ui.map((m) => m.kind)).toEqual(["user", "assistant", "image"]);
		expect(ui[2]).toMatchObject({
			kind: "image",
			images: [{ data: "AAAA", mimeType: "image/png" }],
			paths: ["logo.png"],
		});
	});

	it("subagent 角色消息还原为子代理消息", () => {
		const ui = messagesToUIMessages([
			{
				role: "subagent",
				runs: [{ agent: "reviewer", status: "done", sessionFile: "/s.jsonl" }],
				timestamp: 1,
			},
		]);
		expect(ui.map((m) => m.kind)).toEqual(["subagent"]);
		expect(ui[0]).toMatchObject({
			kind: "subagent",
			runs: [{ agent: "reviewer", status: "done", sessionFile: "/s.jsonl" }],
		});
	});

	it("SessionToolCall.diff 透传到 UIToolCall（历史 diff 侧栏）", () => {
		const ui = messagesToUIMessages([
			{ role: "user", text: "u", thinking: "", tools: [], images: [], timestamp: 1 },
			{
				role: "assistant",
				text: "",
				thinking: "",
				tools: [
					{
						id: "tc1",
						name: "edit",
						args: '{"path":"a.ts"}',
						output: "",
						isError: false,
						diff: "--- a\n+++ b\n",
					},
					{ id: "tc2", name: "read", args: "{}", output: "", isError: false },
				],
				images: [],
				timestamp: 2,
			},
		]);
		const assistant = ui[1];
		if (assistant?.kind !== "assistant") throw new Error("expected assistant");
		expect(assistant.tools[0]?.diff).toBe("--- a\n+++ b\n");
		expect(assistant.tools[1]?.diff).toBeUndefined();
	});

	it("压缩标记回放为分割线（摘要 + 压缩前 token，无 reason → 不显原因）", () => {
		const ui = messagesToUIMessages([
			{ role: "user", text: "压缩前", thinking: "", tools: [], images: [], timestamp: 1 },
			{ role: "compaction", timestamp: 2, summary: "被压掉的上下文", tokensBefore: 330_930 },
			{ role: "user", text: "压缩后", thinking: "", tools: [], images: [], timestamp: 3 },
		]);
		expect(ui.map((m) => m.kind)).toEqual(["user", "system", "user"]);
		expect(ui[1]).toEqual({
			kind: "system",
			id: "h1",
			text: "",
			timestamp: 2,
			compact: { status: "done", summary: "被压掉的上下文", tokensBefore: 330_930 },
		});
	});

	it("压缩标记字段缺省时仍产分割线（无摘要、无 token 也不崩）", () => {
		const ui = messagesToUIMessages([{ role: "compaction", timestamp: 7 }]);
		expect(ui).toEqual([{ kind: "system", id: "h0", text: "", timestamp: 7, compact: { status: "done" } }]);
	});
});

describe("transcript store unseenCompletion", () => {
	beforeEach(() => {
		useTranscriptStore.setState({ bySession: {} });
	});

	function entry(sessionId: string) {
		return useTranscriptStore.getState().bySession[sessionId];
	}

	it("后台会话 agent 结束 → 置完成未读；查看后清除", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", ev("agent_start"), { isActiveViewing: false });
		expect(entry("s1")?.unseenCompletion).toBe(false);
		store.applyEvent("s1", ev("agent_end"), { isActiveViewing: false });
		expect(entry("s1")?.agentActive).toBe(false);
		expect(entry("s1")?.unseenCompletion).toBe(true);
		useTranscriptStore.getState().markCompletionSeen("s1");
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	it("正被查看的会话结束 → 不置未读", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", ev("agent_start"), { isActiveViewing: true });
		store.applyEvent("s1", ev("agent_end"), { isActiveViewing: true });
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	it("重新开工清除未读；willRetry 不算完成", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", ev("agent_start"), { isActiveViewing: false });
		store.applyEvent("s1", ev("agent_end", { willRetry: true }), { isActiveViewing: false });
		expect(entry("s1")?.agentActive).toBe(true);
		expect(entry("s1")?.unseenCompletion).toBe(false);
		store.applyEvent("s1", ev("agent_end"), { isActiveViewing: false });
		expect(entry("s1")?.unseenCompletion).toBe(true);
		// 新一轮开工清除
		store.applyEvent("s1", ev("agent_start"), { isActiveViewing: false });
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	const goal: SessionGoal = { id: "g1", status: "active", text: "Finish CI", elapsedMs: 0 };

	it("目标中间轮次不置未读，后台目标达成只置一次", () => {
		const store = useTranscriptStore.getState();
		const completed = { ...goal, status: "completed" } as const;
		store.applyEvent("s1", { type: "goal_update", goal });
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent("s1", ev("agent_end"));
		expect(entry("s1")?.unseenCompletion).toBe(false);
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent("s1", { type: "goal_update", goal: completed });
		expect(entry("s1")?.unseenCompletion).toBe(true);
		// 目标可在 agent_end 之前达成；其后的事件不应清除未读。
		store.applyEvent("s1", { type: "pending_messages", pendingMessages: [] });
		expect(entry("s1")?.unseenCompletion).toBe(true);
		store.markCompletionSeen("s1");
		store.applyEvent("s1", ev("agent_end"));
		store.applyEvent("s1", { type: "goal_update", goal: completed });
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	it("最后一轮先结束时，目标达成仍会置未读", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", { type: "goal_update", goal });
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent("s1", ev("agent_end"));
		expect(entry("s1")?.unseenCompletion).toBe(false);
		store.applyEvent("s1", { type: "goal_update", goal: { ...goal, status: "completed" } });
		expect(entry("s1")?.unseenCompletion).toBe(true);
	});

	it("查看中的目标达成不置未读", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", { type: "goal_update", goal });
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent(
			"s1",
			{ type: "goal_update", goal: { ...goal, status: "completed" } },
			{ isActiveViewing: true },
		);
		store.applyEvent("s1", ev("agent_end"), { isActiveViewing: false });
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	it("目标暂停后原轮次不置未读，之后的普通聊天照常置未读", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", { type: "goal_update", goal });
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent("s1", { type: "goal_update", goal: { ...goal, status: "paused" } });
		store.applyEvent("s1", ev("agent_end"));
		expect(entry("s1")?.unseenCompletion).toBe(false);
		store.applyEvent("s1", ev("agent_start"));
		store.applyEvent("s1", ev("agent_end"));
		expect(entry("s1")?.unseenCompletion).toBe(true);
	});

	it("reserveSend 乐观开工清未读；失败回滚不误置", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", ev("agent_start"), { isActiveViewing: false });
		store.applyEvent("s1", ev("agent_end"), { isActiveViewing: false });
		expect(entry("s1")?.unseenCompletion).toBe(true);
		const rollback = store.reserveSend("s1");
		expect(rollback).toBeDefined();
		expect(entry("s1")?.unseenCompletion).toBe(false);
		// 发送失败回滚 false：不算完成，未读保持 false
		rollback?.();
		expect(entry("s1")?.agentActive).toBe(false);
		expect(entry("s1")?.unseenCompletion).toBe(false);
	});

	it("todo：loadHistory 不清列表（compaction 后消息重建不丢面板数据），loadTodos 覆盖", () => {
		const store = useTranscriptStore.getState();
		store.applyEvent("s1", {
			type: "tool_execution_end",
			toolCallId: "tc1",
			toolName: "todo",
			result: { details: { todos: [{ content: "a", status: "in_progress" }] } },
			isError: false,
		} as unknown as AgentSessionEvent);
		expect(entry("s1")?.todos).toEqual([{ content: "a", status: "in_progress" }]);
		store.loadHistory("s1", []);
		expect(entry("s1")?.todos).toEqual([{ content: "a", status: "in_progress" }]);
		store.loadTodos("s1", []);
		expect(entry("s1")?.todos).toEqual([]);
	});
});

describe("transcript store 乐观用户气泡", () => {
	beforeEach(() => {
		useTranscriptStore.setState({ bySession: {} });
	});

	function entry(sessionId: string) {
		return useTranscriptStore.getState().bySession[sessionId];
	}

	it("新会话（entry 尚未建）也能插入；返回的 id 可用于删除", () => {
		const id = useTranscriptStore.getState().appendOptimisticUser("s1", { text: "看下图", images: [] });
		expect(entry("s1")?.messages).toHaveLength(1);
		expect(entry("s1")?.messages[0]).toMatchObject({ kind: "user", text: "看下图", pending: true });
		useTranscriptStore.getState().removeOptimisticUser("s1", id);
		expect(entry("s1")?.messages).toHaveLength(0);
	});

	it("权威 message_start 到达后原位认领（不重复、pending 清除）", () => {
		const store = useTranscriptStore.getState();
		store.appendOptimisticUser("s1", { text: "看下图", images: [] });
		store.applyEvent("s1", {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "看下图" }], timestamp: 42 },
		} as unknown as AgentSessionEvent);
		expect(entry("s1")?.messages).toHaveLength(1);
		expect(entry("s1")?.messages[0]).toMatchObject({ kind: "user", text: "看下图", timestamp: 42 });
		const claimed = entry("s1")?.messages[0] as { pending?: boolean } | undefined;
		expect(claimed?.pending).toBeUndefined();
	});

	it("删除已认领的 id 是 no-op（失败回滚跑到认领之后也不误删）", () => {
		const store = useTranscriptStore.getState();
		const id = store.appendOptimisticUser("s1", { text: "你好", images: [] });
		store.applyEvent("s1", {
			type: "message_start",
			message: { role: "user", content: [{ type: "text", text: "你好" }] },
		} as unknown as AgentSessionEvent);
		useTranscriptStore.getState().removeOptimisticUser("s1", id);
		expect(entry("s1")?.messages).toHaveLength(1);
	});

	it("loadHistory 整体替换 → 未认领的乐观气泡自然消失", () => {
		const store = useTranscriptStore.getState();
		store.appendOptimisticUser("s1", { text: "没发出去", images: [] });
		store.loadHistory("s1", []);
		expect(entry("s1")?.messages).toHaveLength(0);
	});
});

describe("transcript store 扩展对话框/预填（issue #45）", () => {
	beforeEach(() => {
		useTranscriptStore.setState({ bySession: {} });
	});

	function entry(sessionId: string) {
		return useTranscriptStore.getState().bySession[sessionId];
	}

	const dialogReq = (id: string): ExtensionDialogRequest => ({
		id,
		sessionId: "s1",
		kind: "select",
		title: "t",
		options: ["a", "b"],
		requestedAt: Date.now(),
	});

	it("对话框入队/结算；applyEvent 与 loadHistory 不丢队列", () => {
		const store = useTranscriptStore.getState();
		store.addExtensionDialog("s1", dialogReq("dlg-s1-0"));
		store.addExtensionDialog("s1", dialogReq("dlg-s1-1"));
		expect(entry("s1")?.pendingDialogs).toHaveLength(2);
		// 事件流应用（任何事件）不丢待应答队列
		store.applyEvent("s1", ev("agent_start"));
		expect(entry("s1")?.pendingDialogs).toHaveLength(2);
		// 结算幂等：同 requestId 两次 resolve 只撤一张
		store.resolveExtensionDialog("s1", "dlg-s1-0");
		store.resolveExtensionDialog("s1", "dlg-s1-0");
		expect(entry("s1")?.pendingDialogs.map((d) => d.id)).toEqual(["dlg-s1-1"]);
		store.loadHistory("s1", []);
		expect(entry("s1")?.pendingDialogs.map((d) => d.id)).toEqual(["dlg-s1-1"]);
	});
});

describe("SDK event classification", () => {
	it("requires every non-transcript SDK event to replay without changing a live turn", () => {
		// New SDK event kinds must opt into the shared reducer or supply an explicit non-chat replay.
		const outsideTranscript = {
			entry_appended: {
				type: "entry_appended",
				entry: {
					type: "session_info",
					id: "info",
					parentId: null,
					timestamp: "2026-01-01T00:00:00Z",
					name: "renamed",
				},
			},
			session_info_changed: { type: "session_info_changed", name: "renamed" },
			thinking_level_changed: { type: "thinking_level_changed", level: "low" },
			bash_execution_update: { type: "bash_execution_update", delta: "line" },
		} satisfies {
			[K in Exclude<SessionEvent["type"], ReducedEventTypeName>]: Extract<AgentSessionEvent, { type: K }>;
		};
		const live = reduceEvent(emptyTranscript(), { type: "agent_start" });
		for (const event of Object.values(outsideTranscript))
			expect(reduceEvent(live, event), event.type).toBe(live);
		expect(new Set(REDUCED_EVENT_TYPES).size).toBe(REDUCED_EVENT_TYPES.length);
		expect(reduceEvent(live, { type: "agent_settled", aborted: false }).agentActive).toBe(false);
	});
});
