import {
	LAN_IMAGE_PLACEHOLDER,
	REDUCED_EVENT_TYPES,
	type SessionEvent,
	type SessionMessage,
} from "@percho/shared";
import { describe, expect, it } from "vitest";
import { sanitizeSessionEvent, sanitizeSessionMessage } from "../src/lan/sanitize";

describe("sanitizeSessionMessage", () => {
	it("音频读取的会话资源引用不进入局域网历史、工具事件或整轮结果", () => {
		const readAudio = { name: "test.mp3", duration: 3, mimeType: "audio/mpeg", digest: "a".repeat(64) };
		const ref = { ...readAudio, provider: "private-provider", batch: "private-batch", decodedBytes: 100 };
		const history = sanitizeSessionMessage({
			role: "assistant",
			text: "",
			thinking: "",
			images: [],
			timestamp: 1,
			tools: [{ id: "t", name: "read", args: "{}", output: "Full audio file", isError: false, readAudio }],
		});
		expect(JSON.stringify(history)).not.toContain(readAudio.digest);
		for (const toolName of ["read", "codemode"]) {
			const details = toolName === "read" ? { perchoReadAudio: ref } : { perchoReadAudios: [ref] };
			const result = { content: [{ type: "text" as const, text: "Full audio file" }], details };
			const message = {
				...result,
				role: "toolResult" as const,
				toolName,
				toolCallId: "t",
				isError: false,
				timestamp: 1,
			};
			for (const event of [
				sanitizeSessionEvent({
					type: "tool_execution_end",
					toolName,
					toolCallId: "t",
					result,
					isError: false,
				}),
				sanitizeSessionEvent({ type: "agent_end", messages: [message] }),
				sanitizeSessionEvent({
					type: "turn_end",
					message: { role: "assistant", content: [], timestamp: 1 } as never,
					toolResults: [message],
				}),
			]) {
				expect(JSON.stringify(event)).toContain("Full audio file");
				expect(JSON.stringify(event)).not.toMatch(
					/private-batch|private-provider|perchoReadAudio|decodedBytes|digest/,
				);
			}
		}
	});
	it("keeps snapshot paths and asset revisions out of live LAN events", () => {
		const result = sanitizeSessionEvent({
			type: "turn_end",
			message: { role: "assistant", content: [], timestamp: 1 } as never,
			toolResults: [],
			markdownImages: [{ path: "/private/cover.png", asset: "a".repeat(64) }],
		});
		expect(result?.type).toBe("turn_end");
		expect(result).not.toHaveProperty("markdownImages");
	});
	it.each(["subagent_status", "subagent_cancel", "subagent_wait"])(
		"%s的真实控制结果不旁带内部归属、路径与报告",
		(toolName) => {
			const runs = [
				{
					agent: "worker",
					shortId: "A1",
					title: "Visible title",
					status: "done" as const,
					parentSessionId: "private-parent",
					sessionFile: "/private/child.jsonl",
					report: "private-report",
					error: "private-error",
					toolRestrictions: ["Agent deny: bash: /private/policy-scope"],
					reportSource: { sessionFile: "/private/report-source" },
					activity: {
						scope: "current-round",
						lastActivityAt: 1,
						truncated: false,
						events: [{ at: 1, event: "visible_reply", text: "private-activity" }],
					},
					summary: {
						commands: [{ command: "read /private/command-path", isError: false }],
						changedFiles: [],
						failedCommands: 0,
						durationMs: 1,
					},
				},
			];
			const body = toolName === "subagent_wait" ? { completed: runs, pending: [], timedOut: false } : runs;
			const result = {
				content: [{ type: "text" as const, text: JSON.stringify(body) }],
				details: toolName === "subagent_wait" ? body : { runs },
			};
			const message = {
				role: "toolResult",
				toolName,
				toolCallId: "control",
				...result,
				isError: false,
				timestamp: 1,
			};
			const end = sanitizeSessionEvent({
				type: "tool_execution_end",
				toolName,
				toolCallId: "control",
				result,
				isError: false,
			});
			const turn = sanitizeSessionEvent({
				type: "turn_end",
				message: { role: "assistant", content: [], timestamp: 1 } as never,
				toolResults: [message] as never,
			});
			const settled = sanitizeSessionEvent({ type: "agent_end", messages: [message] as never });
			const history = sanitizeSessionMessage({
				role: "assistant",
				text: "",
				thinking: "",
				images: [],
				timestamp: 1,
				tools: [{ id: "control", name: toolName, args: "{}", output: JSON.stringify(body), isError: false }],
			});
			for (const event of [end, turn, settled, history]) {
				const encoded = JSON.stringify(event);
				expect(encoded).toContain("Visible title");
				expect(encoded).toContain("A1");
				for (const value of [
					"private-parent",
					"/private/child",
					"private-report",
					"private-error",
					"/private/policy-scope",
					"/private/report-source",
					"private-activity",
					"/private/command-path",
				])
					expect(encoded).not.toContain(value);
			}
		},
	);
	it("不透传内部模型报告消息及回执身份", () => {
		const message = {
			role: "custom",
			customType: "percho-subagent-report",
			content: [{ type: "text", text: "private-report /private/source" }],
			display: false,
			details: { receiptId: "private-receipt", refs: [{ shortId: "A1", childSessionId: "private-child" }] },
			timestamp: 1,
		};
		for (const event of [
			{ type: "message_start", message },
			{ type: "agent_end", messages: [message] },
		]) {
			const out = JSON.stringify(sanitizeSessionEvent(event as SessionEvent));
			for (const value of ["private-report", "/private/source", "private-receipt", "private-child"])
				expect(out).not.toContain(value);
		}
	});
	it.each(["user", "image"] as const)("%s中的内联/引用混合只保留占位，不泄露来源、entry或摘要", (role) => {
		const reference = {
			kind: "reference" as const,
			ownerSessionId: "private-owner",
			id: "asset:private-digest",
			revision: "private-version",
			mimeType: "image/png",
		};
		const images = [reference, { data: "private-base64", mimeType: "image/png" }];
		const message: SessionMessage =
			role === "user"
				? { role, text: "visible", thinking: "", tools: [], entryId: "private-entry", images, timestamp: 1 }
				: {
						role,
						entryId: "private-entry",
						ownerSessionId: "private-owner",
						images,
						paths: ["/private/source.png"],
						timestamp: 1,
					};
		const out = sanitizeSessionMessage(message),
			encoded = JSON.stringify(out);
		expect(out.images).toHaveLength(2);
		for (const secret of [
			"private-owner",
			"private-entry",
			"private-digest",
			"private-version",
			"private-base64",
			"/private/source",
			"reference",
		])
			expect(encoded).not.toContain(secret);
		expect(out.images.every((image) => image.data === LAN_IMAGE_PLACEHOLDER)).toBe(true);
	});
	it("实时show_image引用与旧图片块也不能旁带来源字段", () => {
		const reference = {
			kind: "reference",
			ownerSessionId: "private-owner",
			id: "asset:private-digest",
			revision: "private-version",
			mimeType: "image/png",
		};
		const event = {
			type: "tool_execution_end",
			toolName: "show_image",
			toolCallId: "call",
			isError: false,
			result: {
				content: [{ type: "image", ...reference, data: "private-base64" }],
				details: { images: [reference], paths: ["/private/source.png"] },
			},
		} as SessionEvent;
		const encoded = JSON.stringify(sanitizeSessionEvent(event));
		for (const secret of [
			"private-owner",
			"private-digest",
			"private-version",
			"private-base64",
			"/private/source",
			"reference",
		])
			expect(encoded).not.toContain(secret);
		expect(encoded).toContain(LAN_IMAGE_PLACEHOLDER);
	});
	it("forwards the bounded pause/retry contract through the existing event whitelist", () => {
		const event = {
			type: "compaction_pause",
			pause: {
				reason: "still-over-threshold",
				tokens: 170000,
				contextWindow: 200000,
				thresholdTokens: 160000,
			},
		} satisfies SessionEvent;
		expect(sanitizeSessionEvent(event)).toEqual(event);
		expect(
			sanitizeSessionEvent({
				type: "summarization_retry_scheduled",
				attempt: 1,
				maxAttempts: 3,
				delayMs: 2000,
				errorMessage: "fetch failed",
			}),
		).not.toBeNull();
	});
	it("strips sourceText and replaces user images with placeholders (count preserved)", () => {
		const message = {
			role: "user",
			text: "hello",
			thinking: "",
			tools: [],
			images: [
				{ data: "aGVsbG8=", mimeType: "image/png" },
				{ data: "d29ybGQ=", mimeType: "image/jpeg" },
			],
			timestamp: 1,
			sourceText: "/skill:secret 全文",
			skill: { name: "mindmap", args: "x" },
		} satisfies SessionMessage;
		const out = sanitizeSessionMessage(message);
		expect(out.role).toBe("user");
		expect("sourceText" in out).toBe(false);
		expect(out.role === "user" && out.skill).toEqual({ name: "mindmap", args: "x" });
		expect(out.images).toHaveLength(2);
		expect(out.images.every((img) => img.data === LAN_IMAGE_PLACEHOLDER)).toBe(true);
	});

	it("strips assistant sourceText and images", () => {
		const message = {
			role: "assistant",
			text: "ok",
			sourceText: "raw secret source",
			thinking: "",
			tools: [],
			images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
			timestamp: 1,
		} satisfies SessionMessage;
		const out = sanitizeSessionMessage(message);
		expect("sourceText" in out).toBe(false);
		expect(out.images[0]?.data).toBe(LAN_IMAGE_PLACEHOLDER);
	});

	it("keeps image message as placeholder with paths stripped", () => {
		const message = {
			role: "image",
			images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
			paths: ["/Users/secret/shot.png"],
			timestamp: 1,
		} satisfies SessionMessage;
		const out = sanitizeSessionMessage(message);
		expect(out.role).toBe("image");
		expect(out.role === "image" && out.paths).toEqual([]);
		expect(out.images[0]?.mimeType).toBe("image/x-lan-stripped");
	});

	it("strips subagent sessionFile/artifactsDir but keeps result fields", () => {
		const message = {
			role: "subagent",
			runs: [
				{
					agent: "scout",
					parentSessionId: "private-parent",
					report: "private-full-report",
					error: "private-diagnostic",
					task: "调研",
					status: "done",
					model: "deepseek",
					tokens: 123,
					exitCode: 0,
					sessionFile: "/Users/secret/.pi/agent/sessions-subagents/x.jsonl",
					artifactsDir: "/Users/secret/.pi/agent/sessions-subagents/x",
				},
			],
			timestamp: 1,
		} satisfies SessionMessage;
		const out = sanitizeSessionMessage(message);
		expect(out.role).toBe("subagent");
		const run = out.role === "subagent" ? out.runs[0] : undefined;
		expect(run).toMatchObject({ agent: "scout", task: "调研", tokens: 123 });
		expect(run && "sessionFile" in run).toBe(false);
		expect(run && "artifactsDir" in run).toBe(false);
		for (const field of ["parentSessionId", "report", "error"]) expect(run && field in run).toBe(false);
	});

	it("keeps compaction divider as-is (no local paths to strip)", () => {
		const message = {
			role: "compaction",
			timestamp: 1,
			summary: "被压掉的上下文",
			tokensBefore: 330_930,
		} satisfies SessionMessage;
		expect(sanitizeSessionMessage(message)).toEqual(message);
	});
});

describe("sanitizeSessionEvent", () => {
	it("drops Goal control messages even inside an otherwise allowed SDK event", () => {
		const messages = ["percho.goal", "percho.goal.continue"].map((customType) => ({
			role: "custom",
			customType,
			content: "Private Goal summary",
			details: { reason: "/private/path" },
		}));
		for (const message of messages)
			expect(sanitizeSessionEvent({ type: "message_start", message } as unknown as SessionEvent)).toBeNull();
		const agentEnd = sanitizeSessionEvent({ type: "agent_end", messages } as unknown as SessionEvent);
		expect(agentEnd).toMatchObject({ type: "agent_end", messages: [] });
	});
	it("replaces image content blocks in message_start with placeholders", () => {
		const event = {
			type: "message_start",
			message: {
				role: "user",
				content: [
					{ type: "text", text: "看图" },
					{ type: "image", data: "aGVsbG8=", mimeType: "image/png" },
				],
				timestamp: 1,
			},
		} as unknown as SessionEvent;
		const out = sanitizeSessionEvent(event);
		expect(out?.type).toBe("message_start");
		const content = (out as { message: { content: Array<{ type: string; data?: string }> } }).message.content;
		expect(content[0]).toEqual({ type: "text", text: "看图" });
		expect(content[1]?.data).toBe(LAN_IMAGE_PLACEHOLDER);
	});

	it("sanitizes show_image tool results (details images/paths)", () => {
		const event = {
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "show_image",
			result: {
				content: [{ type: "text", text: "已显示" }],
				details: {
					paths: ["/Users/secret/a.png"],
					images: [{ data: "aGVsbG8=", mimeType: "image/png" }],
				},
			},
			isError: false,
		} as unknown as SessionEvent;
		const out = sanitizeSessionEvent(event) as {
			result: { details: { paths: string[]; images: Array<{ data: string }> } };
		};
		expect(out.result.details.paths).toEqual([]);
		expect(out.result.details.images[0]?.data).toBe(LAN_IMAGE_PLACEHOLDER);
	});

	it("strips sessionFile/artifactsDir from subagent tool result details", () => {
		const event = {
			type: "tool_execution_end",
			toolCallId: "t1",
			toolName: "subagent",
			result: {
				details: {
					results: [
						{ agent: "scout", status: "done", sessionFile: "/secret/x.jsonl", artifactsDir: "/secret/x" },
					],
				},
			},
			isError: false,
		} as unknown as SessionEvent;
		const out = sanitizeSessionEvent(event) as {
			result: { details: { results: Array<Record<string, unknown>> } };
		};
		const run = out.result.details.results[0];
		expect(run).toMatchObject({ agent: "scout", status: "done" });
		expect(run && "sessionFile" in run).toBe(false);
		expect(run && "artifactsDir" in run).toBe(false);
	});

	it("strips subagent_mutex extensionPath", () => {
		const event: SessionEvent = {
			type: "subagent_mutex",
			extensionPath: "/Users/secret/.pi/agent/npm/node_modules/pi-subagents",
			tools: ["subagent_task"],
		};
		const out = sanitizeSessionEvent(event);
		expect(out).toEqual({ type: "subagent_mutex", extensionPath: "", tools: ["subagent_task"] });
	});

	it("drops non-whitelist events and unsupported terminal messages", () => {
		expect(sanitizeSessionEvent({ type: "entry_appended", entry: {} } as unknown as SessionEvent)).toBeNull();
		expect(sanitizeSessionEvent({ type: "message_end", message: {} } as unknown as SessionEvent)).toBeNull();
		expect(
			sanitizeSessionEvent({ type: "bash_execution_update", delta: "x" } as unknown as SessionEvent),
		).toBeNull();
	});

	it("sanitizes assistant terminal snapshots and excludes duplicate tool-result terminals", () => {
		const event = {
			type: "message_end",
			message: {
				role: "assistant",
				content: [
					{ type: "text", text: "answer" },
					{ type: "toolCall", id: "root", name: "codemode", arguments: {} },
					{ type: "image", data: "secret-bytes", mimeType: "image/png" },
				],
				details: {
					chart: { option: { secret: true } },
					images: [{ assetId: "secret-ref", mimeType: "image/png" }],
					paths: ["/secret/image.png"],
				},
			},
		} as unknown as SessionEvent;
		const out = sanitizeSessionEvent(event);
		expect(out).toMatchObject({
			message: {
				role: "assistant",
				content: [{ type: "text", text: "answer" }, { type: "toolCall", id: "root" }, { type: "image" }],
			},
		});
		const json = JSON.stringify(out);
		for (const secret of ["secret-bytes", "secret-ref", "/secret/image.png", "option"])
			expect(json).not.toContain(secret);
		expect(
			sanitizeSessionEvent({
				type: "message_end",
				message: { role: "toolResult", content: [] },
			} as unknown as SessionEvent),
		).toBeNull();
	});

	it("待发送列表转发时把附件换成占位、不带宽高与文档", () => {
		const image = { data: "AQID", mimeType: "image/png" };
		const sanitized = sanitizeSessionEvent({
			type: "pending_messages",
			pendingMessages: [
				{ id: "p1", kind: "queue", text: "带图", images: [image] },
				{ id: "p2", kind: "steer", text: "引导", images: [] },
			],
		} as SessionEvent);
		expect(sanitized).toMatchObject({
			type: "pending_messages",
			pendingMessages: [
				{ id: "p1", kind: "queue", text: "带图", images: [{ mimeType: "image/x-lan-stripped" }] },
				{ id: "p2", kind: "steer", text: "引导", images: [] },
			],
		});
	});

	it("passes through simple lifecycle events unchanged", () => {
		const event = { type: "agent_start" } as SessionEvent;
		expect(sanitizeSessionEvent(event)).toBe(event);
	});
});

describe("FORWARDABLE 派生自 REDUCED_EVENT_TYPES（单一事实源）", () => {
	it("白名单 = reducer 处理集 - LAN 排除项，增减事件时同步脱敏", () => {
		// 经 sanitizeSessionEvent 行为探测（白名单不导出，行为即契约）：
		// reducer 处理且未被排除的类型必须通过；被排除与非 reducer 类型必须被丢弃
		const reduced = [...REDUCED_EVENT_TYPES];
		const excluded = new Set([
			"auto_retry_start",
			"auto_retry_end",
			"stream_guard_tripped",
			"channel_wake_pause",
			"goal_update",
			"subagent_report_pending",
		]);
		for (const type of reduced) {
			// 最小合成事件：载荷字段可能缺失（sanitize 内部访问会抛 TypeError）——
			// 抛错 = 白名单放行后进入转换逻辑 = 分支存在，与「被丢弃返回 null」区分
			let pass = false;
			try {
				pass = sanitizeSessionEvent({ type } as SessionEvent) != null;
			} catch {
				pass = true;
			}
			expect(pass, type).toBe(!excluded.has(type));
		}
		expect(sanitizeSessionEvent({ type: "session_info" } as SessionEvent)).toBeNull();
	});
});
