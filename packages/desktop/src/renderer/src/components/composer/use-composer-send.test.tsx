import type { PendingMessage } from "@percho/shared";
import {
	composerDocumentFromText,
	emptyTranscript,
	environmentEntityKey,
	SKILL_UNAVAILABLE,
} from "@percho/shared";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { rememberDailyDirectory } from "../../lib/daily";
import { withdrawPendingMessage } from "../../lib/pending-queue";
import { EMPTY_DRAFT, useDraftStore } from "../../stores/drafts";
import { useTranscriptStore } from "../../stores/transcript";
import { useComposerSend } from "./use-composer-send";

/** 测试夹具：造一条待发送项（身份只要求在本用例内可区分）。 */
const pending = (text: string): PendingMessage => ({ id: text, kind: "queue", text, images: [] });

const { prompt, clearQueue, queueAction, compact, setSessionName, sessions } = vi.hoisted(() => ({
	prompt: vi.fn(),
	clearQueue: vi.fn(),
	queueAction: vi.fn(),
	compact: vi.fn(),
	setSessionName: vi.fn(),
	sessions: [] as Array<{ sessionId: string; cwd: string }>,
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: () => ({ prompt, clearQueue, queueAction, compact, setSessionName }),
}));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../stores/session-event-boundary", () => ({ isSessionSynchronizing: () => false }));
vi.mock("../../stores/sessions", () => ({
	selectTargetModel: () => undefined,
	useSessionsStore: { getState: () => ({ activeSessionId: "fixture", sessions }) },
}));
vi.mock("../../stores/settings", () => ({ useSettingsStore: { getState: () => ({}) } }));
const { pushToast } = vi.hoisted(() => ({ pushToast: vi.fn() }));
vi.mock("../../stores/toasts", () => ({ pushToast }));

beforeEach(() => {
	prompt.mockReset().mockResolvedValue(undefined);
	clearQueue.mockReset();
	queueAction.mockReset();
	pushToast.mockReset();
	compact.mockReset();
	setSessionName.mockReset();
	sessions.length = 0;
	vi.stubGlobal("requestAnimationFrame", (callback: () => void) => {
		callback();
		return 0;
	});
	useDraftStore.setState({ bySession: {}, pendingBySession: {}, errorsBySession: {} });
	useTranscriptStore.setState({ bySession: {} });
});

afterEach(() => vi.unstubAllGlobals());

function composer() {
	let actions!: ReturnType<typeof useComposerSend>;
	function Probe() {
		actions = useComposerSend({ draftKey: "fixture", activeSessionId: "fixture" });
		return null;
	}
	renderToStaticMarkup(createElement(Probe));
	return actions;
}

describe("退役远端日常会话", () => {
	const remote = { kind: "ssh", connectionId: "send-guard", environmentId: "runtime" } as const;
	const root = environmentEntityKey(remote, "/agent/daily");
	it.each([false, true])("发送或排队（活跃=%s）保留草稿", async (active) => {
		rememberDailyDirectory(root);
		sessions.push({ sessionId: "fixture", cwd: environmentEntityKey(remote, "/agent/daily/sub") });
		useTranscriptStore.getState().loadHistory("fixture", []);
		if (active) useTranscriptStore.getState().applyEvent("fixture", { type: "agent_start" });
		const draft = {
			...EMPTY_DRAFT,
			document: composerDocumentFromText("keep"),
			images: [{ data: "AQID", mimeType: "image/png" }],
		};
		useDraftStore.getState().updateDraft("fixture", () => draft);
		await composer().handleSend();
		expect(prompt).not.toHaveBeenCalled();
		expect(useDraftStore.getState().bySession.fixture).toBe(draft);
		expect(useTranscriptStore.getState().bySession.fixture?.messages).toEqual([]);
		expect(useDraftStore.getState().errorsBySession.fixture?.detail).toBe("toast.remoteDailyUnavailable");
	});
	it.each(["/agent/daily", "/work/project", environmentEntityKey(remote, "/work/project")])(
		"普通或本机目录 %s 仍可发送",
		async (cwd) => {
			rememberDailyDirectory(root);
			sessions.push({ sessionId: "fixture", cwd });
			useDraftStore
				.getState()
				.updateDraft("fixture", () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("hello") }));
			await composer().handleSend();
			expect(prompt).toHaveBeenCalledOnce();
		},
	);
	it("斜杠命令发送和直接执行都不调用 compact", async () => {
		rememberDailyDirectory(root);
		sessions.push({ sessionId: "fixture", cwd: root });
		const draft = { ...EMPTY_DRAFT, document: composerDocumentFromText("/compact") };
		useDraftStore.getState().updateDraft("fixture", () => draft);
		const actions = composer();
		await actions.handleSend();
		await expect(actions.runSlashCommand("/compact", "fixture")).rejects.toThrow(
			"toast.remoteDailyUnavailable",
		);
		expect(compact).not.toHaveBeenCalled();
		expect(prompt).not.toHaveBeenCalled();
		expect(useDraftStore.getState().bySession.fixture).toBe(draft);
	});
});

it.each([false, true])("Skill 不可用时保留手输命令或多个引用和图片（引用=%s）", async (references) => {
	useTranscriptStore.getState().loadHistory("fixture", []);
	useTranscriptStore.getState().applyEvent("fixture", { type: "agent_start" });
	const draft = {
		...EMPTY_DRAFT,
		document: references
			? {
					version: 1 as const,
					parts: [
						{ type: "text" as const, text: "Use " },
						{ type: "skill" as const, id: "s1", label: "review" },
						{ type: "text" as const, text: " and " },
						{ type: "skill" as const, id: "s2", label: "test" },
					],
				}
			: composerDocumentFromText("/skill:review my changes"),
		images: [{ data: "AQID", mimeType: "image/png" }],
	};
	useDraftStore.getState().updateDraft("fixture", () => draft);
	prompt.mockRejectedValueOnce(
		new Error(`Error invoking remote method 'session:prompt': Error: ${SKILL_UNAVAILABLE}review`),
	);
	await composer().handleSend();
	expect(prompt).toHaveBeenCalledOnce();
	expect(useDraftStore.getState().bySession.fixture).toEqual(draft);
	expect(useTranscriptStore.getState().bySession.fixture?.messages).toEqual([]);
	expect(useTranscriptStore.getState().bySession.fixture?.agentActive).toBe(true);
	expect(useDraftStore.getState().errorsBySession.fixture).toMatchObject({
		titleKey: "settings.skills.invocationUnavailable",
		titleParams: { name: "review" },
	});
});

it.each([true, false])("迟到的发送拒绝不回滚后续运行事件（原先活跃=%s）", async (active) => {
	const store = useTranscriptStore.getState();
	store.loadHistory("fixture", []);
	if (active) store.applyEvent("fixture", { type: "agent_start" });
	const draft = { ...EMPTY_DRAFT, document: composerDocumentFromText("pending") };
	useDraftStore.getState().updateDraft("fixture", () => draft);
	let reject!: (error: Error) => void;
	prompt.mockReturnValueOnce(
		new Promise((_, fail) => {
			reject = fail;
		}),
	);
	const sending = composer().handleSend();
	expect(prompt).toHaveBeenCalledOnce();
	expect(useTranscriptStore.getState().bySession.fixture?.agentActive).toBe(true);
	if (active) {
		store.applyEvent("fixture", { type: "agent_end", willRetry: false, messages: [] });
		store.applyEvent("fixture", { type: "agent_settled", aborted: false });
	} else store.applyEvent("fixture", { type: "agent_start" });
	reject(new Error("rejected"));
	await sending;
	expect(useTranscriptStore.getState().bySession.fixture).toMatchObject({
		agentActive: !active,
		unseenCompletion: active,
	});
	expect(useDraftStore.getState().bySession.fixture).toEqual(draft);
});

describe("多附件输入不能被历史展示引用替换", () => {
	const images = [
		{ data: "AQID", mimeType: "image/png" },
		{ data: "BAUG", mimeType: "image/png" },
	];
	it.each([false, true])(
		"agentActive=%s的发送/排队保留两张原图，只有空闲发送做乐观回显",
		async (agentActive) => {
			useTranscriptStore.getState().loadHistory("fixture", []);
			if (agentActive) useTranscriptStore.getState().applyEvent("fixture", { type: "agent_start" });
			useDraftStore.getState().updateDraft("fixture", () => ({
				...EMPTY_DRAFT,
				document: composerDocumentFromText("two images"),
				images,
			}));
			await composer().handleSend();
			expect(prompt).toHaveBeenCalledExactlyOnceWith({
				sessionId: "fixture",
				text: "two images",
				document: undefined,
				images,
			});
			const user = useTranscriptStore
				.getState()
				.bySession.fixture?.messages.find((message) => message.kind === "user");
			if (agentActive) expect(user).toBeUndefined();
			else expect(user).toMatchObject({ images });
			expect(useDraftStore.getState().bySession.fixture).toBeUndefined();
		},
	);
	it("发送失败恢复两张原图且移除乐观消息，不生成引用或丢附件", async () => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("failed"),
			images,
		}));
		prompt.mockRejectedValueOnce(new Error("synthetic failure"));
		await composer().handleSend();
		expect(useDraftStore.getState().bySession.fixture?.images).toEqual(images);
		expect(useTranscriptStore.getState().bySession.fixture?.messages).toEqual([]);
	});
	it("取回单条把附件追加到已有草稿，仍可按原图再次发送", async () => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("already editing"),
		}));
		queueAction.mockResolvedValueOnce({
			pendingMessages: [],
			restored: { document: composerDocumentFromText("queued"), images },
		});
		const actions = composer();
		await actions.handleRestoreItem(pending("queued one"), () => {});
		expect(queueAction).toHaveBeenCalledWith({
			sessionId: "fixture",
			itemId: "queued one",
			action: "restore",
		});
		expect(useDraftStore.getState().bySession.fixture?.images).toEqual(images);
		await actions.handleSend();
		expect(prompt.mock.calls[0]?.[0]?.images).toEqual(images);
	});

	it("删除单条只动这一条，不碰草稿", async () => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		const draft = { ...EMPTY_DRAFT, document: composerDocumentFromText("keep this") };
		useDraftStore.getState().updateDraft("fixture", () => draft);
		queueAction.mockResolvedValueOnce({ pendingMessages: [] });
		await composer().handleDeleteItem(pending("throw me away"));
		expect(queueAction).toHaveBeenCalledWith({
			sessionId: "fixture",
			itemId: "throw me away",
			action: "delete",
		});
		expect(useDraftStore.getState().bySession.fixture).toBe(draft);
	});
});

describe("三条待发送名额", () => {
	const seed = (pendingMessages: PendingMessage[], running = true, paused = false) => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		useTranscriptStore.setState((state) => ({
			bySession: {
				...state.bySession,
				fixture: {
					...emptyTranscript(),
					pendingPermissions: [],
					pendingDialogs: [],
					agentActive: running,
					phase: "idle",
					compactionPause: paused ? { reason: "failed" } : null,
					pendingMessages,
				},
			},
		}));
	};

	it("排到三条后拦下第四条，草稿保留并用 toast 说明原因", async () => {
		seed([pending("one"), pending("two"), pending("three")]);
		const draft = { ...EMPTY_DRAFT, document: composerDocumentFromText("fourth") };
		useDraftStore.getState().updateDraft("fixture", () => draft);
		await composer().handleSend();
		expect(prompt).not.toHaveBeenCalled();
		expect(useDraftStore.getState().bySession.fixture).toBe(draft);
		expect(pushToast).toHaveBeenCalledWith("warning", "composer.queueFullTitle", "composer.queueFullDetail");
	});

	it("两条时仍能继续排队", async () => {
		seed([pending("one"), pending("two")]);
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("third"),
		}));
		await composer().handleSend();
		expect(prompt).toHaveBeenCalledOnce();
	});

	it("满额时本地立即执行的命令不占名额也不被拦", async () => {
		seed([pending("one"), pending("two"), pending("three")]);
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("/name 新标题"),
		}));
		await composer().handleSend();
		expect(setSessionName).toHaveBeenCalledOnce();
		expect(prompt).not.toHaveBeenCalled();
		expect(pushToast).not.toHaveBeenCalled();
		expect(useDraftStore.getState().bySession.fixture).toBeUndefined();
	});

	it("本机排队任务已经开始时使用本地化提示，不暴露 IPC 错误", async () => {
		queueAction.mockRejectedValueOnce(
			new Error("Error invoking remote method 'session:queueAction': Error: SCHEDULE:alreadyStarted"),
		);
		await composer().handleDeleteItem({ ...pending("alarm"), source: "scheduled" });
		expect(useDraftStore.getState().errorsBySession.fixture?.detail).toBe("scheduledTasks.alreadyStarted");
	});

	it("引导只发动作，列表与气泡由后端广播对齐；撤回同理", async () => {
		seed([pending("one"), pending("two")]);
		queueAction.mockResolvedValueOnce({ pendingMessages: [] });
		await composer().handleSteerItem(pending("two"));
		expect(queueAction).toHaveBeenCalledWith({ sessionId: "fixture", itemId: "two", action: "steer" });
		// 结果不在这里写回：后端广播的列表才是唯一来源
		expect(useTranscriptStore.getState().bySession.fixture?.pendingMessages).toEqual([
			pending("one"),
			pending("two"),
		]);

		// 广播到达后：这条离开排队区、对话区出现“引导中”气泡
		useTranscriptStore.getState().applyEvent("fixture", {
			type: "pending_messages",
			pendingMessages: [{ ...pending("two"), kind: "steer" }, pending("one")],
		});
		expect(useTranscriptStore.getState().bySession.fixture?.pendingMessages.map((item) => item.kind)).toEqual(
			["steer", "queue"],
		);
		const bubble = useTranscriptStore
			.getState()
			.bySession.fixture?.messages.find((item) => item.kind === "user");
		expect(bubble).toMatchObject({ pending: true, steering: { itemId: "two" }, text: "two" });

		queueAction.mockResolvedValueOnce({ pendingMessages: [] });
		await withdrawPendingMessage("fixture", "two");
		expect(queueAction).toHaveBeenLastCalledWith({ sessionId: "fixture", itemId: "two", action: "unsteer" });
		useTranscriptStore.getState().applyEvent("fixture", {
			type: "pending_messages",
			pendingMessages: [pending("one"), pending("two")],
		});
		expect(useTranscriptStore.getState().bySession.fixture?.pendingMessages).toEqual([
			pending("one"),
			pending("two"),
		]);
		expect(
			useTranscriptStore.getState().bySession.fixture?.messages.some((item) => item.kind === "user"),
		).toBe(false);
	});

	it("暂停时不设名额上限，恢复路径不被队列堵死", async () => {
		seed([pending("one"), pending("two"), pending("three")], false, true);
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("continue"),
		}));
		await composer().handleSend();
		expect(prompt).toHaveBeenCalledOnce();
	});
});

describe("运行展示不放宽原发送资格", () => {
	it.each(["compacting", "full-queue"])("%s 拒绝普通草稿且保留正文和附件", async (reason) => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		useTranscriptStore.setState((state) => ({
			bySession: {
				...state.bySession,
				fixture: {
					...emptyTranscript(),
					pendingPermissions: [],
					pendingDialogs: [],
					agentActive: true,
					phase: "idle",
					compacting: reason === "compacting",
					pendingMessages: reason === "full-queue" ? [pending("one"), pending("two"), pending("three")] : [],
				},
			},
		}));
		const draft = {
			...EMPTY_DRAFT,
			document: composerDocumentFromText("keep this"),
			images: [{ data: "AQID", mimeType: "image/png" }],
		};
		useDraftStore.getState().updateDraft("fixture", () => draft);
		await composer().handleSend();
		expect(prompt).not.toHaveBeenCalled();
		expect(useDraftStore.getState().bySession.fixture).toBe(draft);
	});
	it("工具轮结束的 idle 间隔仍按活跃任务排队，不插入空闲发送的乐观气泡", async () => {
		useTranscriptStore.getState().loadHistory("fixture", []);
		useTranscriptStore.getState().applyEvent("fixture", { type: "agent_start" });
		useTranscriptStore.getState().applyEvent("fixture", {
			type: "turn_end",
			toolResults: [],
			message: {
				role: "assistant",
				stopReason: "toolUse",
				content: [],
				api: "openai-completions",
				provider: "fixture",
				model: "fixture",
				timestamp: 0,
				usage: {
					input: 0,
					output: 0,
					cacheRead: 0,
					cacheWrite: 0,
					totalTokens: 0,
					cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
				},
			},
		});
		expect(useTranscriptStore.getState().bySession.fixture).toMatchObject({
			agentActive: true,
			phase: "idle",
		});
		useDraftStore
			.getState()
			.updateDraft("fixture", () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("follow up") }));
		await composer().handleSend();
		expect(prompt).toHaveBeenCalledOnce();
		expect(useTranscriptStore.getState().bySession.fixture?.messages.some((m) => m.kind === "user")).toBe(
			false,
		);
	});
});

describe("compaction recovery send", () => {
	it.each(["paused", "stopped"])(
		"accepts a human correction with a retained queue after %s",
		async (state) => {
			useTranscriptStore.getState().loadHistory("fixture", []);
			useTranscriptStore.setState({
				bySession: {
					fixture: {
						...emptyTranscript(),
						pendingPermissions: [],
						pendingDialogs: [],
						pendingMessages: [pending("modify config")],
						compactionPause: state === "paused" ? { reason: "failed" } : null,
					},
				},
			});
			useDraftStore.getState().updateDraft("fixture", () => ({
				...EMPTY_DRAFT,
				document: composerDocumentFromText("inspect only"),
			}));
			await composer().handleSend();
			expect(prompt).toHaveBeenCalledExactlyOnceWith({
				sessionId: "fixture",
				text: "inspect only",
				document: undefined,
				images: undefined,
			});
			expect(useTranscriptStore.getState().bySession.fixture?.pendingMessages).toEqual([
				pending("modify config"),
			]);
			expect(useDraftStore.getState().bySession.fixture).toBeUndefined();
		},
	);
});
