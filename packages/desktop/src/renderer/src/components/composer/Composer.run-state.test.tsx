// @vitest-environment happy-dom

import type { SessionEvent } from "@percho/shared";
import {
	composerDocumentFromText,
	composerDocumentText,
	emptyTranscript,
	environmentEntityKey,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { EMPTY_DRAFT, NEW_SESSION_DRAFT_KEY, useDraftStore } from "../../stores/drafts";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { Composer } from "./Composer";
import { getComposerEditor, releaseComposerEditor } from "./editor-host";

const fixture = vi.hoisted(() => ({
	prompt: vi.fn(),
	createSession: vi.fn(),
	setSessionName: vi.fn(),
	render: vi.fn(),
}));
vi.mock("../../i18n", () => ({
	useT: () => {
		fixture.render();
		return (key: string) => key;
	},
}));
vi.mock("../../api", () => ({
	getPi: () => ({ showComposerEditMenu: async () => {}, cancelComposerEditMenu: async () => {} }),
}));
vi.mock("../../environment-api", () => ({
	environmentSupports: () => true,
	getExecutionApi: () => ({
		prompt: fixture.prompt,
		createSession: fixture.createSession,
		setSessionName: fixture.setSessionName,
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
it("远端结果未知时检查原连接，不重复发送", async () => {
	const environment = { kind: "ssh", connectionId: "fixture-remote", environmentId: "runtime" } as const;
	const id = environmentEntityKey(environment, "fixture");
	const previous = useRemoteConnectionStore.getState();
	fixture.prompt.mockReset().mockRejectedValueOnce(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] uncertain"));
	useRemoteConnectionStore.setState({
		status: { state: "connected", revision: 1, environment },
		open: false,
		targetEnvironment: null,
	});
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
		expect(useRemoteConnectionStore.getState()).toMatchObject({ open: true, targetEnvironment: environment });
		expect(fixture.prompt).toHaveBeenCalledTimes(1);
	} finally {
		await act(() =>
			useRemoteConnectionStore.setState({
				status: previous.status,
				open: previous.open,
				targetEnvironment: previous.targetEnvironment,
			}),
		);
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
