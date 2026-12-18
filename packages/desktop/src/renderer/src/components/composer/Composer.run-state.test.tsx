// @vitest-environment happy-dom

import type { SessionEvent } from "@percho/shared";
import {
	composerDocumentFromText,
	composerDocumentText,
	emptyTranscript,
	environmentEntityKey,
} from "@percho/shared";
import type { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteOperationBlocked } from "../../lib/remote-operation-feedback";
import { EMPTY_DRAFT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionsStore } from "../../stores/sessions";
import { useLocalSettingsStore } from "../../stores/settings";
import { useTranscriptStore } from "../../stores/transcript";
import { DockSlot } from "../session/DockSlot";
import { Composer } from "./Composer";
import { $replaceComposerDocument } from "./editor-document";
import { getComposerEditor, releaseComposerEditor } from "./editor-host";

const fixture = vi.hoisted(() => ({
	prompt: vi.fn(),
	createSession: vi.fn(),
	setSessionName: vi.fn(),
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
vi.mock("../../api", () => ({
	getPi: () => ({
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
		setSessionName: fixture.setSessionName,
		respondPermission: fixture.respondPermission,
		ensureProjectTrust: async () => {},
		getPermissionConfig: async () => ({ enabled: true }),
	}),
}));
vi.mock("../../hooks/use-session-state", () => ({
	useActiveModelInfo: () => undefined,
	useSessionReadOnly: () => false,
}));
vi.mock("../../plugins/RegionHost", () => ({ RegionHost: () => null }));
vi.mock("./ModelPicker", () => ({ ModelPicker: () => null }));
vi.mock("./PermissionPicker", () => ({ PermissionPicker: () => null }));
vi.mock("./ContextRing", () => ({ ContextRing: () => null }));
vi.mock("./use-slash-menu", () => ({
	useSlashMenu: () => ({
		slashCommands: [],
		slashOpen: false,
		setSlashDismissed: () => {},
		updateToken: () => {},
		restoreSlashPill: () => {},
		handleKeyDown: () => false,
	}),
}));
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
	vi.spyOn(useSessionsStore.getState(), "loadModels").mockResolvedValue(undefined);
	useSessionsStore.setState({ activeSessionId: "fixture", sessions: [], newSessionDraft: null });
	useTranscriptStore.setState({
		bySession: { fixture: { ...emptyTranscript(), pendingPermissions: [], pendingDialogs: [] } },
	});
	useDraftStore.setState({ bySession: {}, pendingBySession: {}, errorsBySession: {}, failedBySession: {} });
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
