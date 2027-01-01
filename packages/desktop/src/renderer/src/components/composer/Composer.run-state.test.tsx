// @vitest-environment happy-dom

import type { SessionEvent } from "@percho/shared";
import {
	composerDocumentFromText,
	composerDocumentText,
	emptyTranscript,
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
	REMOTE_METHOD_UNSUPPORTED,
	type SessionBaseline,
} from "@percho/shared";
import type { Window as HappyWindow } from "happy-dom";
import { $getRoot } from "lexical";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteOperationBlocked } from "../../lib/remote-operation-feedback";
import { useAudioPacks } from "../../stores/audio-packs";
import { EMPTY_DRAFT, NEW_SESSION_DRAFT_KEY, newSessionDraftKey, useDraftStore } from "../../stores/drafts";
import { useGoalDraftStore } from "../../stores/goal";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionsStore } from "../../stores/sessions";
import { useLocalSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { GoalPanel } from "../chat/GoalPanel";
import { DockSlot } from "../session/DockSlot";
import { Composer } from "./Composer";
import { $readComposerRange, $replaceComposerDocument, $selectComposerRange } from "./editor-document";
import { getComposerEditor, releaseComposerEditor } from "./editor-host";

const fixture = vi.hoisted(() => ({
	model: undefined as { audioInput: boolean } | undefined,
	dictate: vi.fn(),
	openMicrophone: vi.fn(),
	prompt: vi.fn(),
	createSession: vi.fn(),
	getSessionBaseline: vi.fn(),
	setPermissionMode: vi.fn(),
	setSessionName: vi.fn(),
	setSessionGoal: vi.fn(),
	listSlashCommands: vi.fn(),
	abort: vi.fn(),
	clearQueue: vi.fn(),
	respondPermission: vi.fn(),
	render: vi.fn(),
}));
vi.mock("../../i18n", async (original) => ({
	...(await original<typeof import("../../i18n")>()),
	useT: () => {
		fixture.render();
		return (key: string) => key;
	},
}));
vi.mock("./dictation/microphone", () => ({ openMicrophone: fixture.openMicrophone }));
vi.mock("../../api", () => ({
	getPi: () => ({
		dictate: fixture.dictate,
		getPathForFile: (file: File) => `/project/${file.name}`,
		showComposerEditMenu: async () => {},
		cancelComposerEditMenu: async () => {},
		saveUiState: async () => {},
	}),
}));
vi.mock("../../environment-api", () => ({
	environmentSupports: () => true,
	getExecutionApi: () => ({
		prompt: fixture.prompt,
		createSession: fixture.createSession,
		getSessionBaseline: fixture.getSessionBaseline,
		markSessionHistoryReady: async () => {},
		setPermissionMode: fixture.setPermissionMode,
		setSessionName: fixture.setSessionName,
		setSessionGoal: fixture.setSessionGoal,
		listSlashCommands: fixture.listSlashCommands,
		listSlashCommandsForCwd: fixture.listSlashCommands,
		abort: fixture.abort,
		clearQueue: fixture.clearQueue,
		respondPermission: fixture.respondPermission,
		ensureProjectTrust: async () => {},
		getPermissionConfig: async () => ({ enabled: true }),
	}),
}));
vi.mock("../../hooks/use-session-state", () => ({
	useActiveModelInfo: () => fixture.model,
	useSessionReadOnly: () => false,
}));
vi.mock("../../plugins/RegionHost", () => ({ RegionHost: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./PermissionPicker", () => ({ PermissionPicker: () => null }));
vi.mock("./ContextRing", () => ({ ContextRing: () => null }));
vi.mock("./use-at-completion", () => ({
	useAtCompletion: () => ({
		atOpen: false,
		atFiltered: [],
		setAtDismissed: () => {},
		updateToken: () => {},
		handleKeyDown: () => false,
	}),
}));

let root: ReturnType<typeof createRoot>, container: HTMLDivElement;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.model = undefined;
	fixture.listSlashCommands.mockReset().mockResolvedValue([]);
	vi.spyOn(useSessionsStore.getState(), "loadModels").mockResolvedValue(undefined);
	useSessionsStore.setState({ activeSessionId: "fixture", sessions: [], newSessionDraft: null });
	useTranscriptStore.setState({
		bySession: { fixture: { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] } },
	});
	useDraftStore.setState({ bySession: {}, pendingBySession: {}, errorsBySession: {}, failedBySession: {} });
	useGoalDraftStore.setState({ panels: {} });
	container = document.createElement("div");
	document.body.append(container);
	root = createRoot(container);
});
afterEach(async () => {
	await act(() => root.unmount());
	container.remove();
	releaseComposerEditor("fixture");
	releaseComposerEditor("fixture-b");
	releaseComposerEditor(NEW_SESSION_DRAFT_KEY);
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});
async function status(patch: Partial<ReturnType<typeof useTranscriptStore.getState>["bySession"][string]>) {
	await act(() =>
		useTranscriptStore.setState((state) => ({
			bySession: {
				fixture: { ...state.bySession.fixture, ...patch } as ReturnType<
					typeof useTranscriptStore.getState
				>["bySession"][string],
			},
		})),
	);
}
const stop = () => container.querySelector('[aria-label="composer.stop"]');
const editor = () => container.querySelector<HTMLElement>('[contenteditable="true"]');
const sendButton = () => container.querySelector<HTMLButtonElement>('[aria-label="composer.send"]');
const imagePayload = { data: "AQID", mimeType: "image/png" };

function deferred<T>() {
	let resolve!: (value: T) => void;
	let reject!: (error: Error) => void;
	const promise = new Promise<T>((done, fail) => {
		resolve = done;
		reject = fail;
	});
	return { promise, resolve, reject };
}

async function pastePendingImage() {
	const bitmap = deferred<{ width: number; height: number }>();
	vi.stubGlobal("createImageBitmap", () => bitmap.promise);
	const clipboard = new DataTransfer();
	clipboard.items.add(new File([new Uint8Array([1, 2, 3])], "synthetic.png", { type: "image/png" }));
	const paste = new ClipboardEvent("paste", { clipboardData: clipboard, bubbles: true, cancelable: true });
	await act(() => editor()?.dispatchEvent(paste));
	expect(paste.defaultPrevented).toBe(true);
	return async () => {
		await act(async () => {
			bitmap.resolve({ width: 1, height: 1 });
			await (window as unknown as HappyWindow).happyDOM.whenAsyncComplete();
		});
	};
}

async function editText(key: string, text: string) {
	await act(() =>
		useDraftStore
			.getState()
			.updateDraft(key, (draft) => ({ ...draft, document: composerDocumentFromText(text) })),
	);
	expect(editor()?.textContent).toBe(text);
}

it.each(["Enter", "send"])("Tab 补全 /goal 留在输入框，输入正文后用 %s 启动", async (method) => {
	fixture.prompt.mockReset();
	fixture.setSessionGoal.mockReset().mockResolvedValue(undefined);
	fixture.listSlashCommands.mockResolvedValue([
		{ name: "goal", description: "Goal", source: "builtin", supported: true },
	]);
	const key = (name: string) => new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
	await act(async () => root.render(<Composer aboveInput={<GoalPanel sessionId="fixture" />} />));
	await act(() => {
		getComposerEditor("fixture", EMPTY_DRAFT.document).editor.update(
			() => {
				$replaceComposerDocument(composerDocumentFromText("/goal"));
				$getRoot().selectEnd();
			},
			{ discrete: true },
		);
	});
	expect(container.querySelector("button[data-index]")?.textContent).toContain("/goal");
	await act(async () => editor()?.dispatchEvent(key("Tab")));

	expect(useDraftStore.getState().bySession.fixture?.slashCommand).toBe("goal");
	expect(editor()?.getAttribute("aria-placeholder")).toBe("goal.placeholder");
	expect(container.textContent).toContain("/goal");
	expect(container.querySelector("button[data-index]")).toBeNull();
	expect(container.querySelector('[aria-label="goal.content"]')).toBeNull();
	expect(sendButton()?.disabled).toBe(true);
	await act(async () => editor()?.dispatchEvent(key("Enter")));
	expect(fixture.setSessionGoal).not.toHaveBeenCalled();
	expect(useDraftStore.getState().bySession.fixture?.slashCommand).toBe("goal");

	const text = "Check CI then report";
	await editText("fixture", text);
	await act(async () => {
		if (method === "Enter") editor()?.dispatchEvent(key("Enter"));
		else sendButton()?.click();
	});
	expect(fixture.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		action: "start",
		text,
		source: "composer",
	});
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(useDraftStore.getState().bySession.fixture?.slashCommand ?? null).toBeNull();
});

it("新会话发送裸 /goal 只打开编辑器，不创建会话或启动工作", async () => {
	fixture.prompt.mockReset();
	fixture.setSessionGoal.mockReset();
	fixture.createSession.mockReset();
	await act(() => useSessionsStore.getState().activateNewSessionDraftForCwd("/synthetic/project"));
	await act(() => root.render(<Composer aboveInput={<GoalPanel />} />));
	await editText(NEW_SESSION_DRAFT_KEY, "/goal");
	await act(async () => sendButton()?.click());

	expect(container.querySelector('[aria-label="goal.content"]')).not.toBeNull();
	expect(editor()?.textContent).toBe("");
	expect(fixture.createSession).not.toHaveBeenCalled();
	expect(fixture.setSessionGoal).not.toHaveBeenCalled();
	expect(fixture.prompt).not.toHaveBeenCalled();
});

it.each(["reviewing", "waiting"] as const)(
	"目标处于 %s 时没有 Agent 工作轮也能从输入框停止",
	async (phase) => {
		fixture.abort.mockReset();
		const stopped = deferred<void>();
		fixture.abort.mockReturnValue(stopped.promise);
		fixture.clearQueue.mockReset().mockResolvedValue({ steering: [], followUp: [] });
		fixture.prompt.mockReset().mockResolvedValue(undefined);
		await act(() => root.render(<Composer />));
		await status({
			agentActive: false,
			goal: { id: "goal", text: "Verify CI", status: "active", phase, elapsedMs: 0 },
		});
		expect(stop()).not.toBeNull();
		await editText("fixture", "a correction");
		await act(async () => sendButton()?.click());
		expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
			sessionId: "fixture",
			text: "a correction",
			document: undefined,
			images: undefined,
		});
		await status({ agentActive: false });
		await act(async () => (stop() as HTMLButtonElement)?.click());
		expect(fixture.abort).toHaveBeenCalledExactlyOnceWith({ sessionId: "fixture" });
		expect(fixture.clearQueue).not.toHaveBeenCalled();
		await act(async () => stopped.resolve(undefined));
		expect(fixture.clearQueue).toHaveBeenCalledExactlyOnceWith({ sessionId: "fixture" });
	},
);

it("忙碌时发送 /goal 原样提交多行目标，不占用普通排队名额", async () => {
	fixture.prompt.mockReset();
	fixture.setSessionGoal.mockReset().mockResolvedValue(undefined);
	await act(() => root.render(<Composer />));
	await status({
		agentActive: true,
		pendingMessages: ["one", "two", "three"].map((text) => ({ id: text, kind: "queue", text, images: [] })),
	});
	const goal = "检查最新 CI\n  不要合并，最多用 10 小时";
	await act(() =>
		useDraftStore.getState().updateDraft("fixture", (draft) => ({
			...draft,
			document: composerDocumentFromText(`/goal ${goal}`),
		})),
	);
	await act(async () => sendButton()?.click());

	expect(fixture.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		action: "start",
		text: goal,
		source: "composer",
	});
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(editor()?.textContent).toBe("");
	const stopButton = stop();
	expect(stopButton).not.toBeNull();
});

it.each(["command", "capsule", "chat"])("%s 新会话转正后保留未提交的目标", async (entry) => {
	const environment = { kind: "ssh", connectionId: "goal-draft", environmentId: "runtime" } as const;
	const sessionId = environmentEntityKey(environment, "goal-created");
	const cwd = environmentEntityKey(environment, "/synthetic/project");
	const model = { provider: "fixture-provider", modelId: "fixture-model" };
	const baseline: SessionBaseline = {
		meta: { sessionId, cwd, active: true, messageCount: 0, createdAt: 0 },
		sequence: 0,
		hydrationToken: "fixture",
		permissionMode: "default",
		transcript: emptyTranscript(),
	};
	fixture.createSession.mockReset().mockResolvedValue(baseline.meta);
	fixture.getSessionBaseline.mockReset().mockResolvedValue(baseline);
	fixture.setPermissionMode.mockReset().mockResolvedValue(undefined);
	fixture.setSessionGoal.mockReset().mockRejectedValueOnce(new Error("synthetic goal failure"));
	fixture.prompt.mockReset();
	useSessionsStore.setState({
		activeSessionId: null,
		newSessionDraft: {
			cwd,
			environment,
			model,
			thinkingLevel: "high",
			permissionMode: "fullAccess",
			modelResolved: true,
			thinkingResolved: true,
			generation: 42,
		},
	});
	const draftKey = newSessionDraftKey(environment, cwd);
	const text = "Check the original CI";
	function ScopedGoalPanel() {
		const active = useSessionsStore((state) => state.activeSessionId);
		return <GoalPanel sessionId={active ?? undefined} />;
	}
	try {
		await act(() => root.render(<Composer aboveInput={<ScopedGoalPanel />} />));
		await editText(draftKey, entry === "command" ? `/goal ${text}` : "/goal");
		await act(async () => sendButton()?.click());
		if (entry !== "command") {
			expect(fixture.createSession).not.toHaveBeenCalled();
			const textarea = container.querySelector("textarea");
			if (!textarea) throw new Error("Goal editor did not open");
			await act(() => {
				Object.getOwnPropertyDescriptor(window.HTMLTextAreaElement.prototype, "value")?.set?.call(
					textarea,
					text,
				);
				textarea.dispatchEvent(new Event("input", { bubbles: true }));
			});
			if (entry === "chat") {
				await editText(draftKey, "Discuss first");
				await act(async () => sendButton()?.click());
				expect(fixture.prompt).toHaveBeenCalledTimes(1);
				expect(fixture.setSessionGoal).not.toHaveBeenCalled();
				expect(container.querySelector("textarea")?.value).toBe(text);
				return;
			}
			const submit = [...container.querySelectorAll("button")].find(
				(button) => button.textContent === "goal.start",
			);
			await act(async () => submit?.click());
		}
		expect(fixture.createSession).toHaveBeenCalledExactlyOnceWith({
			options: { cwd, ...model, thinkingLevel: "high" },
		});
		expect(fixture.setPermissionMode).toHaveBeenCalledExactlyOnceWith({ sessionId, mode: "fullAccess" });
		expect(fixture.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
			sessionId,
			action: "start",
			text,
			...(entry === "command" && { source: "composer" }),
		});
		expect(fixture.prompt).not.toHaveBeenCalled();
		if (entry === "capsule") {
			expect(container.querySelector("textarea")?.value).toBe(text);
			expect(container.querySelector('[role="status"]')?.textContent).toContain("goal.failed");
		} else {
			expect(editor()?.textContent).toBe(`/goal ${text}`);
			expect(container.querySelector('[role="alert"] pre')?.textContent).toContain("synthetic goal failure");
		}
	} finally {
		await act(() => root.render(null));
		releaseComposerEditor(draftKey);
		releaseComposerEditor(sessionId);
	}
});

it("SSH 指令启动目标丢失回执时，在权威快照前不会重复发送", async () => {
	const id = environmentEntityKey(
		{ kind: "ssh", connectionId: "goal-lost", environmentId: "runtime" },
		"fixture",
	);
	fixture.setSessionGoal.mockReset().mockRejectedValueOnce(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] lost"));
	useSessionsStore.setState({ activeSessionId: id });
	try {
		await act(() => root.render(<Composer />));
		await editText(id, "/goal Check CI");
		await act(async () => sendButton()?.click());
		expect(editor()?.textContent).toBe("/goal Check CI");
		await act(async () => sendButton()?.click());
		expect(fixture.setSessionGoal).toHaveBeenCalledTimes(1);
		expect(container.querySelector('[role="alert"]')?.textContent).toContain("goal.unknown");
		await act(() =>
			useTranscriptStore.setState({
				bySession: {
					[id]: {
						...emptyTranscript(),
						pendingPermissions: [],
						pendingDialogs: [],
						baselineToken: 1,
						goal: null,
					},
				},
			}),
		);
		await act(async () => sendButton()?.click());
		expect(fixture.setSessionGoal).toHaveBeenCalledTimes(2);
	} finally {
		await act(() => root.render(null));
		releaseComposerEditor(id);
	}
});
it.each([`${REMOTE_METHOD_UNSUPPORTED} setSessionGoal`, "Invalid execution request arguments"])(
	"旧 SSH 端拒绝 /goal（%s）时提示升级、不发普通消息且保留输入",
	async (message) => {
		const id = environmentEntityKey(
			{ kind: "ssh", connectionId: "goal-old", environmentId: "runtime" },
			"fixture",
		);
		fixture.prompt.mockReset();
		fixture.setSessionGoal.mockReset().mockRejectedValueOnce(new Error(message));
		useSessionsStore.setState({ activeSessionId: id });
		try {
			await act(() => root.render(<Composer />));
			await editText(id, "/goal Check CI");
			await act(async () => sendButton()?.click());
			expect(fixture.setSessionGoal).toHaveBeenCalledExactlyOnceWith({
				sessionId: id,
				action: "start",
				text: "Check CI",
				source: "composer",
			});
			expect(fixture.prompt).not.toHaveBeenCalled();
			expect(editor()?.textContent).toBe("/goal Check CI");
			expect(container.querySelector('[role="alert"]')?.textContent).toContain("goal.unsupported");
		} finally {
			await act(() => root.render(null));
			releaseComposerEditor(id);
		}
	},
);

it("含图片的 /goal 不提交、不降级普通消息，也不丢图", async () => {
	fixture.prompt.mockReset();
	fixture.setSessionGoal.mockReset();
	await act(() => root.render(<Composer />));
	await act(() =>
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("/goal Check CI"),
			images: [imagePayload],
		})),
	);
	await act(async () => sendButton()?.click());
	expect(fixture.setSessionGoal).not.toHaveBeenCalled();
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(editor()?.textContent).toBe("/goal Check CI");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).not.toBeNull();
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("goal.attachments");
});

it("已有暂停目标时 /goal 文本不能覆盖，裸 /goal 只查看原文", async () => {
	fixture.prompt.mockReset();
	fixture.setSessionGoal.mockReset();
	await act(() => root.render(<Composer aboveInput={<GoalPanel sessionId="fixture" />} />));
	await status({ goal: { id: "goal", text: "Original goal", status: "paused", elapsedMs: 0 } });
	await editText("fixture", "/goal Replacement");
	await act(async () => sendButton()?.click());
	expect(editor()?.textContent).toBe("/goal Replacement");
	expect(container.querySelector('[role="alert"]')?.textContent).toContain("goal.exists");

	await editText("fixture", "/goal");
	await act(async () => sendButton()?.click());
	expect(container.querySelector<HTMLTextAreaElement>('[aria-label="goal.content"]')?.value).toBe(
		"Original goal",
	);
	expect(fixture.setSessionGoal).not.toHaveBeenCalled();
	expect(fixture.prompt).not.toHaveBeenCalled();
});

it("普通对话中的 /goal 引用不会启动目标", async () => {
	fixture.prompt.mockReset().mockResolvedValue(undefined);
	fixture.setSessionGoal.mockReset();
	await act(() => root.render(<Composer />));
	const text = "例如 `/goal 跟踪 CI` 是一条命令。";
	await editText("fixture", text);
	await act(async () => sendButton()?.click());
	expect(fixture.setSessionGoal).not.toHaveBeenCalled();
	expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		text,
		document: undefined,
		images: undefined,
	});
});

it("审批卡换下输入框后，发送仍等待原草稿的图且只提交一次", async () => {
	fixture.prompt.mockReset().mockResolvedValue(undefined);
	fixture.respondPermission.mockReset().mockResolvedValue(undefined);
	await act(() => root.render(<DockSlot sessionId="fixture" hideComposer={false} />));
	const finishImage = await pastePendingImage();
	await status({
		pendingPermissions: [
			{
				id: "approval",
				sessionId: "fixture",
				title: "synthetic approval",
				message: "fixture",
				kind: "other",
			},
		],
	});
	expect(editor()).toBeNull();
	const allow = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "permission.allowOnce",
	);
	expect(allow).toBeDefined();
	await act(async () => allow?.click());
	expect(container.querySelector('[role="dialog"]')).toBeNull();
	await editText("fixture", "include the image");
	await act(async () => {
		sendButton()?.click();
		sendButton()?.click();
	});
	const callsBeforeImage = fixture.prompt.mock.calls.length;
	await finishImage();

	expect(callsBeforeImage).toBe(0);
	expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		text: "include the image",
		document: undefined,
		images: [imagePayload],
	});
});
it("另一会话可直接发送，不等原草稿的图片也不会收到它", async () => {
	fixture.prompt.mockReset().mockResolvedValue(undefined);
	useTranscriptStore.getState().loadHistory("fixture", []);
	useTranscriptStore.getState().loadHistory("fixture-b", []);
	await act(() => root.render(<Composer />));
	const finishImage = await pastePendingImage();
	await act(() => useSessionsStore.getState().switchSession("fixture-b"));
	await editText("fixture-b", "only this text");
	await act(async () => sendButton()?.click());
	const firstSubmission = fixture.prompt.mock.calls[0]?.[0];
	await finishImage();

	expect(firstSubmission).toEqual({
		sessionId: "fixture-b",
		text: "only this text",
		document: undefined,
		images: undefined,
	});
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).toBeNull();
	await act(() => useSessionsStore.getState().switchSession("fixture"));
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).not.toBeNull();
	await act(async () => sendButton()?.click());
	expect(fixture.prompt).toHaveBeenCalledTimes(2);
	expect(fixture.prompt).toHaveBeenLastCalledWith({
		sessionId: "fixture",
		text: "",
		document: undefined,
		images: [imagePayload],
	});
});

it("新会话页换代后，旧图片不会混入新草稿或触发发送，只能显式取回", async () => {
	fixture.prompt.mockReset();
	fixture.createSession.mockReset().mockRejectedValue(new Error("unexpected creation"));
	await act(async () => useSessionsStore.getState().activateNewSessionDraftForCwd("/synthetic/original"));
	await act(() => root.render(<Composer />));
	await editText(NEW_SESSION_DRAFT_KEY, "original text");
	const finishImage = await pastePendingImage();
	await act(async () => sendButton()?.click());
	await act(async () => useSessionsStore.getState().activateNewSessionDraftForCwd("/synthetic/replacement"));
	await editText(NEW_SESSION_DRAFT_KEY, "replacement text");
	await finishImage();

	expect(fixture.createSession).not.toHaveBeenCalled();
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(editor()?.textContent).toBe("replacement text");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).toBeNull();
	await restoreAttachmentDraft();
	expect(editor()?.textContent).toBe("original text");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).not.toBeNull();
});

async function restoreAttachmentDraft() {
	const restore = [...container.querySelectorAll("button")].find(
		(button) => button.textContent === "composer.restoreFailedDraft",
	);
	expect(restore).toBeDefined();
	await act(() => restore?.click());
}

it("带图发送被拒后可显式恢复附件，继续编辑的文字也仍可找回", async () => {
	const reply = deferred<void>();
	fixture.prompt.mockReset().mockReturnValueOnce(reply.promise);
	await act(() => root.render(<Composer />));
	const finishImage = await pastePendingImage();
	await editText("fixture", "original message");
	await act(async () => sendButton()?.click());
	await finishImage();
	expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		text: "original message",
		document: undefined,
		images: [imagePayload],
	});
	await editText("fixture", "written while sending");
	await act(async () => reply.reject(new Error("synthetic rejection")));
	expect(editor()?.textContent).toBe("written while sending");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).toBeNull();
	await restoreAttachmentDraft();
	expect(editor()?.textContent).toBe("original message");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).not.toBeNull();
	await restoreAttachmentDraft();
	expect(editor()?.textContent).toBe("written while sending");
	expect(container.querySelector('img[alt="composer.previewImage 1"]')).toBeNull();
});

it("实际输入框跨工具轮、压缩和重试保持运行按钮，最终结束才恢复；正文编辑宿主不重建", async () => {
	await act(() => root.render(<Composer />));
	const editor = getComposerEditor("fixture", EMPTY_DRAFT.document).editor;
	await status({ agentActive: true, phase: "streaming" });
	expect(stop()).not.toBeNull();
	await status({ phase: "idle" });
	expect(stop()).not.toBeNull();
	await status({ compacting: true });
	expect(stop()).not.toBeNull();
	expect(container.textContent).toContain("composer.placeholderCompacting");
	await status({ compacting: false, retrying: { attempt: 1, maxAttempts: 3, delayMs: 100 } });
	expect(stop()).not.toBeNull();
	await act(() =>
		useDraftStore
			.getState()
			.updateDraft("fixture", () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("queue me") })),
	);
	expect(stop()).toBeNull();
	expect(container.querySelector('[aria-label="composer.send"]')).not.toBeNull();
	await act(() =>
		useDraftStore
			.getState()
			.updateDraft("fixture", () => ({ ...EMPTY_DRAFT, images: [{ data: "AQID", mimeType: "image/png" }] })),
	);
	expect(stop()).toBeNull();
	await act(() => useDraftStore.getState().updateDraft("fixture", () => EMPTY_DRAFT));
	expect(stop()).not.toBeNull();
	expect(getComposerEditor("fixture", EMPTY_DRAFT.document).editor).toBe(editor);
	await status({ agentActive: false, retrying: null, phase: "idle" });
	expect(stop()).toBeNull();
});
it("发送失败保留草稿并将详情折叠，用户可再次发送", async () => {
	fixture.prompt
		.mockReset()
		.mockRejectedValueOnce(new Error("synthetic send failure"))
		.mockResolvedValueOnce(undefined);
	await act(() => root.render(<Composer />));
	await act(() =>
		useDraftStore
			.getState()
			.updateDraft("fixture", () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("keep draft") })),
	);
	await act(async () => {
		(container.querySelector('[aria-label="composer.send"]') as HTMLButtonElement).click();
	});
	expect(fixture.prompt).toHaveBeenCalledTimes(1);
	expect(useDraftStore.getState().bySession.fixture).toBeDefined();
	const details = container.querySelector("details.error-note");
	expect(details).not.toBeNull();
	expect(details?.querySelector("pre")?.textContent).toContain("synthetic send failure");
	await act(async () => {
		(container.querySelector('[aria-label="composer.send"]') as HTMLButtonElement).click();
	});
	expect(fixture.prompt).toHaveBeenCalledTimes(2);
});
it.each([
	["offline", "remote.availability.operationOffline"],
	["syncing", "remote.availability.syncingHint"],
] as const)(
	"explains a blocked %s send without hiding the reason in technical details",
	async (reason, label) => {
		const id = environmentEntityKey(
			{ kind: "ssh", connectionId: "sample", environmentId: "runtime" },
			"session",
		);
		fixture.prompt.mockReset().mockRejectedValueOnce(new RemoteOperationBlocked(reason));
		useSessionsStore.setState({ activeSessionId: id });
		try {
			await act(() => root.render(<Composer />));
			await act(() =>
				useDraftStore
					.getState()
					.updateDraft(id, () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("keep draft") })),
			);
			await act(() => sendButton()?.click());
			const alert = container.querySelector('[role="alert"]');
			expect(alert?.querySelector("summary")?.textContent).toContain(label);
			expect(alert?.querySelector("pre")).toBeNull();
			const draft = useDraftStore.getState().bySession[id];
			expect(draft && composerDocumentText(draft.document)).toBe("keep draft");
		} finally {
			await act(() => root.render(null));
			releaseComposerEditor(id);
		}
	},
);

it("远端结果未知时检查原连接，不重复发送", async () => {
	const environment = { kind: "ssh", connectionId: "fixture-remote", environmentId: "runtime" } as const;
	const id = environmentEntityKey(environment, "fixture");
	const { status } = useRemoteConnectionStore.getState();
	const settings = useLocalSettingsStore.getState();
	fixture.prompt.mockReset().mockRejectedValueOnce(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] uncertain"));
	useRemoteConnectionStore.setState({ status: { state: "connected", revision: 1, environment } });
	useLocalSettingsStore.setState({ open: false, remoteManagement: null });
	useSessionsStore.setState({ activeSessionId: id });
	useTranscriptStore.setState({
		bySession: { [id]: { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] } },
	});
	try {
		await act(() => root.render(<Composer />));
		await act(() =>
			useDraftStore
				.getState()
				.updateDraft(id, () => ({ ...EMPTY_DRAFT, document: composerDocumentFromText("remote draft") })),
		);
		await act(async () => {
			(container.querySelector('[aria-label="composer.send"]') as HTMLButtonElement).click();
		});
		const alert = container.querySelector('[role="alert"]') as HTMLElement;
		expect(alert.textContent).toContain("remote.unknownTitle");
		const details = alert.querySelector<HTMLDetailsElement>("details.error-note");
		expect(details?.open).toBe(false);
		const hint = [...alert.querySelectorAll("p")].find(
			(element) => element.textContent === "remote.unknownHint",
		);
		expect(hint).toBeDefined();
		expect(hint?.closest("details")).toBeNull();
		expect(alert.textContent).not.toContain("error.action.retry");
		const check = [...alert.querySelectorAll("button")].find(
			(button) => button.textContent === "remote.check",
		) as HTMLButtonElement;
		await act(() => check.click());
		expect(useLocalSettingsStore.getState()).toMatchObject({
			open: true,
			category: "remote",
			remoteManagement: { target: environment },
		});
		expect(fixture.prompt).toHaveBeenCalledTimes(1);
	} finally {
		await act(() => {
			useRemoteConnectionStore.setState({ status });
			useLocalSettingsStore.setState(settings);
		});
		await act(() => releaseComposerEditor(id));
	}
});
it("创建会话接口失败后保留新会话草稿并在输入区显示错误", async () => {
	fixture.prompt.mockReset();
	fixture.createSession.mockReset().mockRejectedValueOnce(new Error("create failed"));
	vi.spyOn(console, "error").mockImplementation(() => {});
	useSessionsStore.setState({
		activeSessionId: null,
		newSessionDraft: {
			cwd: "/fixture",
			model: null,
			thinkingLevel: "off",
			permissionMode: "default",
			modelResolved: false,
			thinkingResolved: false,
			generation: 42,
		},
	});
	await act(() => root.render(<Composer />));
	await act(() =>
		useDraftStore.getState().updateDraft(NEW_SESSION_DRAFT_KEY, () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("new session draft"),
		})),
	);
	await act(async () => {
		(container.querySelector('[aria-label="composer.send"]') as HTMLButtonElement).click();
	});
	expect(fixture.createSession).toHaveBeenCalledTimes(1);
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(
		composerDocumentText(
			useDraftStore.getState().bySession[NEW_SESSION_DRAFT_KEY]?.document ?? EMPTY_DRAFT.document,
		),
	).toBe("new session draft");
	expect(container.querySelector('[role="alert"] details.error-note')).not.toBeNull();
});
it("命令接口失败后保留原命令草稿并在输入区显示详情", async () => {
	fixture.prompt.mockReset();
	fixture.setSessionName.mockReset().mockRejectedValueOnce(new Error("rename failed"));
	await act(() => root.render(<Composer />));
	await act(() =>
		useDraftStore.getState().updateDraft("fixture", () => ({
			...EMPTY_DRAFT,
			document: composerDocumentFromText("/name example"),
		})),
	);
	await act(async () => {
		(container.querySelector('[aria-label="composer.send"]') as HTMLButtonElement).click();
	});
	expect(fixture.setSessionName).toHaveBeenCalledTimes(1);
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(
		composerDocumentText(useDraftStore.getState().bySession.fixture?.document ?? EMPTY_DRAFT.document),
	).toBe("/name example");
	expect(container.querySelector('[role="alert"] details.error-note pre')?.textContent).toBe("rename failed");
});
it("无关工具更新不重新渲染输入框", async () => {
	await act(() => root.render(<Composer />));
	fixture.render.mockClear();
	await status({ messages: [{ kind: "system", id: "update", text: "synthetic background", timestamp: 0 }] });
	expect(fixture.render).not.toHaveBeenCalled();
});

it.each<[string, SessionEvent]>([
	["正常完成", { type: "agent_end", messages: [], willRetry: false }],
	["最终失败收尾", { type: "agent_settled", aborted: false }],
	["中止", { type: "agent_settled", aborted: true }],
	["压缩暂停", { type: "compaction_pause", pause: { reason: "failed" } }],
])("%s 通过权威事件恢复发送态", async (_label, event) => {
	await act(() => root.render(<Composer />));
	await act(() => useTranscriptStore.getState().applyEvent("fixture", { type: "agent_start" }));
	expect(stop()).not.toBeNull();
	await act(() =>
		useTranscriptStore.getState().applyEvent("fixture", { type: "agent_end", messages: [], willRetry: true }),
	);
	expect(stop()).not.toBeNull();
	await act(() => useTranscriptStore.getState().applyEvent("fixture", event));
	expect(stop()).toBeNull();
});

it("扩展预填草稿同步到已挂载编辑器时保留来源提示，直到用户实际编辑才清除", async () => {
	await act(() => root.render(<Composer />));
	await act(() => useDraftStore.getState().prefillFromExtension("fixture", "prefilled draft", "sample-ext"));
	expect(editor()?.textContent).toBe("prefilled draft");
	expect(container.textContent).toContain("interaction.prefillNote");

	await act(() =>
		getComposerEditor("fixture", EMPTY_DRAFT.document).editor.update(
			() => $replaceComposerDocument(composerDocumentFromText("prefilled draft!")),
			{ discrete: true },
		),
	);
	expect(editor()?.textContent).toBe("prefilled draft!");
	expect(container.textContent).not.toContain("interaction.prefillNote");
});

it("直接发送扩展填写的草稿后，空输入框不保留来源提示", async () => {
	fixture.prompt.mockReset().mockResolvedValue(undefined);
	await act(() => root.render(<Composer />));
	await act(() => useDraftStore.getState().prefillFromExtension("fixture", "prefilled draft", "sample-ext"));
	expect(container.textContent).toContain("interaction.prefillNote");

	await act(async () => sendButton()?.click());
	expect(fixture.prompt).toHaveBeenCalledExactlyOnceWith({
		sessionId: "fixture",
		text: "prefilled draft",
		document: undefined,
		images: undefined,
	});
	expect(editor()?.textContent).toBe("");
	expect(container.textContent).not.toContain("interaction.prefillNote");
});

function selectAstra() {
	fixture.model = { audioInput: true };
	const key = environmentKey(LOCAL_ENVIRONMENT);
	useSessionsStore.setState({
		sessions: [
			{
				sessionId: "fixture",
				cwd: "/fixture",
				sessionFile: "/fixture/test.jsonl",
				active: true,
				messageCount: 0,
				createdAt: 1,
				model: { provider: "openai", modelId: "astra" },
			},
		],
		modelsByEnvironment: {
			[key]: [
				{
					provider: "openai",
					providerName: "OpenAI",
					id: "astra",
					label: "Astra",
					authed: true,
					audioInput: true,
				},
			],
		},
	});
}

it.each(["drop", "paste"])("Astra %s 音频仅添加路径，手动发送且没有原声录制按钮", async (action) => {
	await act(() => selectAstra());
	fixture.prompt.mockReset().mockResolvedValue(undefined);
	await act(() => root.render(<Composer />));
	expect(
		container.querySelector('[aria-label="composer.recordAudio"],[aria-label="composer.recordDraft"]'),
	).toBeNull();
	const dt = new DataTransfer();
	dt.items.add(new File(["sample"], "note.wav", { type: "audio/wav" }));
	await act(async () => {
		if (action === "drop") {
			const drop = new Event("drop", { cancelable: true });
			Object.defineProperty(drop, "dataTransfer", { value: { types: ["Files"], items: dt.items } });
			window.dispatchEvent(drop);
		} else {
			editor()?.dispatchEvent(
				new ClipboardEvent("paste", { clipboardData: dt, bubbles: true, cancelable: true }),
			);
		}
	});
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(container.textContent).toContain("note.wav");
	await act(async () => sendButton()?.click());
	expect(fixture.prompt).toHaveBeenCalledOnce();
	const sent = fixture.prompt.mock.calls[0]?.[0];
	expect(sent.document.parts).toContainEqual(
		expect.objectContaining({ type: "file", path: "/project/note.wav" }),
	);
	expect(sent.audio).toBeUndefined();
});

const micButton = (action: string) =>
	container.querySelector<HTMLButtonElement>(`[aria-label="dictation.${action}"]`);
async function setupVoice() {
	fixture.prompt.mockReset();
	fixture.dictate.mockReset().mockImplementation(async ({ action }) => {
		if (action === "start") return { state: "ready" };
		if (action === "cancel") return { state: "cancelled" };
		return { state: "text", text: action === "audio" ? "正在转写" : "检查 tests" };
	});
	const close = vi.fn();
	const flush = vi.fn(async () => {});
	fixture.openMicrophone.mockReset().mockImplementation(async (signal: AbortSignal) => {
		signal.addEventListener("abort", close);
		return { close, flush };
	});
	await act(async () => root.render(<Composer />));
	await editText("fixture", "请替换。");
	await act(() =>
		getComposerEditor("fixture", EMPTY_DRAFT.document).editor.update(
			() => {
				$selectComposerRange(1, 3);
			},
			{ discrete: true },
		),
	);
	return { close, flush };
}

const dictationPreview = () => container.querySelector<HTMLElement>('[role="status"].composer-editor');
const currentRange = () =>
	getComposerEditor("fixture", EMPTY_DRAFT.document).editor.getEditorState().read($readComposerRange);

const voiceSpinner = () =>
	container.querySelector('button[aria-busy="true"] [class~="motion-safe:animate-spin"]');

it("等待识别服务和麦克风时原位转圈，点击可取消，迟到的开麦结果不会进入听写", async () => {
	const { close, flush } = await setupVoice();
	const recognition = deferred<{ state: string }>();
	const microphone = deferred<{ close: typeof close; flush: typeof flush }>();
	fixture.dictate.mockReturnValueOnce(recognition.promise);
	fixture.openMicrophone.mockReturnValueOnce(microphone.promise);
	const button = micButton("start");
	await act(async () => button?.click());
	expect(voiceSpinner()).toBeTruthy();
	expect(micButton("cancel")).toBe(button);
	expect(fixture.openMicrophone).not.toHaveBeenCalled();
	await act(async () => recognition.resolve({ state: "ready" }));
	expect(voiceSpinner()).toBeTruthy();
	expect(fixture.openMicrophone).toHaveBeenCalledOnce();
	await act(async () => button?.click());
	await act(async () => microphone.resolve({ close, flush }));
	expect(close).toHaveBeenCalledOnce();
	expect(voiceSpinner()).toBeNull();
	expect(micButton("start")).toBe(button);
	expect(editor()?.textContent).toBe("请替换。");
});

it("确认后短暂等待仍显示勾，超过 150 毫秒再转圈，最终转写只插入一次", async () => {
	const { flush } = await setupVoice();
	await act(async () => micButton("start")?.click());
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	const result = deferred<{ state: string; text: string }>();
	fixture.dictate.mockReturnValueOnce(result.promise);
	vi.useFakeTimers();
	try {
		const confirm = micButton("finish");
		await act(async () => confirm?.click());
		expect(confirm?.disabled).toBe(true);
		expect(confirm?.getAttribute("aria-busy")).toBe("true");
		await act(async () => vi.advanceTimersByTimeAsync(149));
		expect(voiceSpinner()).toBeNull();
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expect(voiceSpinner()?.closest("button")).toBe(confirm);
		expect(dictationPreview()?.textContent).toBe("请正在转写。");
		await act(async () => confirm?.click());
		expect(flush).toHaveBeenCalledOnce();
		await act(async () => result.resolve({ state: "text", text: "检查" }));
		expect(voiceSpinner()).toBeNull();
		expect(editor()?.textContent).toBe("请检查。");
		expect(fixture.prompt).not.toHaveBeenCalled();
	} finally {
		vi.useRealTimers();
	}
});

it("听写在选区内预览，底栏只有波形、计时、取消和确认，Enter 只插入一次", async () => {
	const { flush } = await setupVoice();
	await act(async () => micButton("start")?.click());
	expect(sendButton()).toBeNull();
	expect(container.querySelector('[aria-label="composer.addImage"]')).toBeNull();
	expect(micButton("cancel")).toBeTruthy();
	expect(micButton("finish")).toBeTruthy();
	expect(container.querySelector("time")?.textContent).toBe("0:00");
	expect(document.activeElement).toBe(dictationPreview());
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	expect(dictationPreview()?.textContent).toBe("请正在转写。");
	expect(dictationPreview()?.querySelector(".text-ink-dim")?.textContent).toBe("正在转写");
	expect(
		composerDocumentText(useDraftStore.getState().bySession.fixture?.document ?? EMPTY_DRAFT.document),
	).toBe("请替换。");
	await act(async () => {
		dictationPreview()?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
		);
	});
	expect(flush).toHaveBeenCalledOnce();
	expect(dictationPreview()).toBeNull();
	expect(sendButton()?.disabled).toBe(false);
	expect(editor()?.textContent).toBe("请检查 tests。");
	await act(async () => {
		editor()?.dispatchEvent(
			new KeyboardEvent("keydown", { key: "Enter", repeat: true, bubbles: true, cancelable: true }),
		);
	});
	expect(fixture.prompt).not.toHaveBeenCalled();
	expect(useDraftStore.getState().bySession.fixture?.audio?.length ?? 0).toBe(0);
	expect(fixture.dictate.mock.calls.map(([r]) => r.action)).toEqual(["start", "audio", "finish"]);
});

it("空输入只显示正在听，点勾后使用最终结果并恢复编辑", async () => {
	await setupVoice();
	await editText("fixture", "");
	await act(async () => micButton("start")?.click());
	expect(dictationPreview()?.textContent).toBe("dictation.listening");
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	expect(dictationPreview()?.textContent).toBe("正在转写");
	await act(async () => micButton("finish")?.click());
	expect(editor()?.textContent).toBe("检查 tests");
	expect(fixture.prompt).not.toHaveBeenCalled();
});

it("点叉丢弃临时文字并还原原选区", async () => {
	await setupVoice();
	await act(async () => micButton("start")?.click());
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	await act(async () => micButton("cancel")?.click());
	expect(dictationPreview()).toBeNull();
	expect(editor()?.textContent).toBe("请替换。");
	expect(currentRange()).toEqual({ start: 1, end: 3 });
	expect(fixture.prompt).not.toHaveBeenCalled();
});

it("Esc 停止麦克风且忽略排队中的识别结果", async () => {
	const { close } = await setupVoice();
	await act(async () => micButton("start")?.click());
	const late = deferred<{ state: string; text: string }>();
	fixture.dictate.mockReturnValueOnce(late.promise);
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	await act(async () => {
		window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
	});
	await act(async () => late.resolve({ state: "text", text: "迟来的结果" }));
	expect(close).toHaveBeenCalledOnce();
	expect(micButton("start")).not.toBeNull();
	expect(editor()?.textContent).toBe("请替换。");
	expect(currentRange()).toEqual({ start: 1, end: 3 });
	expect(fixture.dictate).toHaveBeenLastCalledWith(expect.objectContaining({ action: "cancel" }));
});

it("切换会话后丢弃旧会话的最终转写", async () => {
	await setupVoice();
	await act(async () => micButton("start")?.click());
	const late = deferred<{ state: string; text: string }>();
	fixture.dictate.mockReturnValueOnce(late.promise);
	await act(async () => micButton("finish")?.click());
	await act(async () => useSessionsStore.setState({ activeSessionId: "fixture-b" }));
	await act(async () => late.resolve({ state: "text", text: "迟来的结果" }));
	expect(editor()?.textContent).not.toContain("迟来的结果");
	expect(
		composerDocumentText(useDraftStore.getState().bySession.fixture?.document ?? EMPTY_DRAFT.document),
	).toBe("请替换。");
	expect(fixture.prompt).not.toHaveBeenCalled();
});

it("首次点麦克风打开音频设置并直接下载，重开不重复下载，完成后不自动录音", async () => {
	const settings = useLocalSettingsStore.getState();
	const packs = useAudioPacks.getState();
	await setupVoice();
	const installation = deferred<{ state: string }>();
	fixture.dictate.mockResolvedValueOnce({ state: "missing" }).mockReturnValueOnce(installation.promise);
	try {
		await act(async () => micButton("start")?.click());
		expect(useLocalSettingsStore.getState()).toMatchObject({ open: true, category: "audio" });
		expect(useAudioPacks.getState().asr.phase).toBe("installing");
		expect(container.textContent).not.toContain("dictation.missing");
		expect(container.textContent).not.toContain("dictation.download");
		expect(micButton("start")).not.toBeNull();
		await act(() => useLocalSettingsStore.getState().setOpen(false));
		await act(async () => micButton("start")?.click());
		expect(useLocalSettingsStore.getState()).toMatchObject({ open: true, category: "audio" });
		expect(fixture.dictate.mock.calls.map(([r]) => r.action)).toEqual(["start", "install"]);
		await act(async () => installation.resolve({ state: "installed" }));
		expect(useAudioPacks.getState().asr.phase).toBe("ready");
		expect(editor()?.textContent).toBe("请替换。");
		expect(fixture.openMicrophone).not.toHaveBeenCalled();
	} finally {
		useLocalSettingsStore.setState(settings);
		useAudioPacks.setState(packs);
	}
});

it("拒绝麦克风权限后保留原草稿并恢复输入按钮", async () => {
	await setupVoice();
	fixture.openMicrophone.mockRejectedValueOnce(new Error("permission denied"));
	await act(async () => micButton("start")?.click());
	expect(fixture.dictate.mock.calls.map(([r]) => r.action)).toEqual(["start", "cancel"]);
	expect(editor()?.textContent).toBe("请替换。");
	expect(micButton("start")).not.toBeNull();
});

it("英文听写接在已有单词后时保留词间空格", async () => {
	await setupVoice();
	await editText("fixture", "Please");
	await act(() =>
		getComposerEditor("fixture", EMPTY_DRAFT.document).editor.update(
			() => {
				$getRoot().selectEnd();
			},
			{ discrete: true },
		),
	);
	await act(async () => micButton("start")?.click());
	fixture.dictate.mockResolvedValueOnce({ state: "text", text: "cont" });
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	expect(dictationPreview()?.textContent).toBe("Please cont");
	fixture.dictate.mockResolvedValueOnce({ state: "text", text: "continue" });
	await act(async () => micButton("finish")?.click());
	expect(editor()?.textContent).toBe("Please continue");
});

it("听写预览保留选区两侧的文件和技能引用，确认后仍可编辑", async () => {
	await setupVoice();
	const file = { type: "file", path: "/project/a.ts", label: "a.ts" } as const;
	const skill = { type: "skill", id: "skill:review", label: "review" } as const;
	await act(async () =>
		useDraftStore.getState().updateDraft("fixture", (draft) => ({
			...draft,
			document: { version: 1, parts: [file, { type: "text", text: " 旧内容 " }, skill] },
		})),
	);
	await act(async () =>
		getComposerEditor("fixture", EMPTY_DRAFT.document).editor.update(
			() => {
				$selectComposerRange(6, 9);
			},
			{ discrete: true },
		),
	);
	await act(async () => micButton("start")?.click());
	await act(async () => fixture.openMicrophone.mock.calls[0]?.[1](new Float32Array([0.1])));
	expect(dictationPreview()?.textContent).toBe("@a.ts 正在转写 review");
	expect(dictationPreview()?.querySelectorAll(".composer-reference")).toHaveLength(2);
	await act(async () => micButton("finish")?.click());
	expect(useDraftStore.getState().bySession.fixture?.document.parts).toEqual([
		file,
		{ type: "text", text: " 检查 tests " },
		skill,
	]);
});

it("外部替换草稿时停止听写，不把旧的转写插入新内容", async () => {
	const { close } = await setupVoice();
	await act(async () => micButton("start")?.click());
	await editText("fixture", "扩展提供的新内容");
	expect(close).toHaveBeenCalledOnce();
	expect(dictationPreview()).toBeNull();
	expect(micButton("start")).toBeTruthy();
	expect(fixture.dictate).toHaveBeenLastCalledWith(expect.objectContaining({ action: "cancel" }));
});
