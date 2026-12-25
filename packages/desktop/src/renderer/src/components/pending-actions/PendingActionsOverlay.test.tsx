// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	emptyTranscript,
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
	type PendingActionsWindowCommand,
	type SessionMeta,
} from "@percho/shared";
import { Window as HappyWindow } from "happy-dom";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { synchronizeInteractions, useInteractionStore } from "../../stores/interactions";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { EMPTY_SCHEDULE, openScheduledPlanChat, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { PendingActionsOverlay } from "./PendingActionsOverlay";

vi.mock("../../stores/scheduled-tasks", async (importOriginal) => {
	const actual = await importOriginal<typeof import("../../stores/scheduled-tasks")>();
	return { ...actual, openScheduledPlanChat: vi.fn(async () => {}) };
});

const api = vi.hoisted(() => ({
	respondPermission: vi.fn(async (_args?: unknown) => {}),
	respondExtensionDialog: vi.fn(async (_args?: unknown) => {}),
	getPendingInteractions: vi.fn(
		async (): Promise<unknown> => ({ revision: 1, permissions: [], dialogs: [], trust: [] }),
	),
	getLoadedSessions: vi.fn(async (): Promise<unknown> => []),
}));
vi.mock("../../environment-api", async (original) => ({
	...(await original<typeof import("../../environment-api")>()),
	getExecutionApi: () => api,
}));

const request = (id = "perm-1", sessionId = "s1") => ({
	id,
	sessionId,
	title: "bash",
	message: "npm run build",
	kind: "command" as const,
	requestedAt: Date.now(),
});
const meta = (sessionId: string, name: string): SessionMeta => ({
	sessionId,
	cwd: "/repo",
	name,
	active: true,
	messageCount: 1,
	createdAt: 1,
});

let host: HTMLDivElement;
let mainControl: HTMLButtonElement;
let popup: HappyWindow;
let popupDocument: Document;
const openPopup = vi.fn<typeof window.open>();
let root: ReturnType<typeof createRoot>;
const token = "pending-test-token";
const restore = vi.fn(async () => true);
const windowPendingActions = vi.fn(async ({ command }: { command: PendingActionsWindowCommand }) => {
	if (command.kind === "prepare") return token;
	if (command.kind === "restore") return restore();
	return null;
});
const originalSwitch = useSessionsStore.getState().switchSession;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
	useUiPreferencesStore.setState({ desktopPendingActionsEnabled: true });
	useTranscriptStore.setState({ bySession: {} });
	useSessionsStore.setState({ sessions: [], switchSession: vi.fn() as unknown as typeof originalSwitch });
	useScheduledTasksStore.setState({
		snapshot: EMPTY_SCHEDULE,
		destination: null,
		unavailable: null,
		ready: true,
	});
	useRemoteConnectionStore.setState({
		status: { revision: -1, state: "disconnected" },
		catalog: { epoch: "", revision: -1, records: [], lastSuccessfulConnectionId: null },
	});
	useInteractionStore.setState({ ready: {} });
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
	api.respondPermission.mockReset().mockResolvedValue(undefined);
	api.respondExtensionDialog.mockReset().mockResolvedValue(undefined);
	api.getPendingInteractions
		.mockReset()
		.mockResolvedValue({ revision: 1, permissions: [], dialogs: [], trust: [] });
	api.getLoadedSessions.mockReset().mockResolvedValue([]);
	vi.mocked(openScheduledPlanChat).mockReset().mockResolvedValue(undefined);
	windowPendingActions.mockClear();
	restore.mockReset().mockResolvedValue(true);
	vi.stubGlobal("pi", { windowPendingActions });
	popup = new HappyWindow({ url: "about:blank" });
	popupDocument = popup.document as unknown as Document;
	openPopup.mockReset().mockReturnValue(popup as unknown as Window);
	vi.spyOn(window, "open").mockImplementation(openPopup);
	host = document.createElement("div");
	mainControl = document.createElement("button");
	document.body.append(host, mainControl);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	mainControl.remove();
	await popup.close();
	vi.restoreAllMocks();
	useSessionsStore.setState({ switchSession: originalSwitch });
	vi.unstubAllGlobals();
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
});

const disclosureSelector = '[data-pending-disclosure="desktop"]';
const disclosure = () => popupDocument.querySelector(disclosureSelector);
const buttons = () => [...popupDocument.querySelectorAll("button")];
const toggle = () => {
	const found = disclosure()?.querySelector<HTMLButtonElement>("button[aria-expanded]");
	if (!found) throw new Error("popup disclosure button not found");
	return found;
};
const button = (text: string) => {
	const found = buttons().find((entry) => entry.textContent === text);
	if (!found) throw new Error(`button not found: ${text}`);
	return found;
};
const cardTarget = () => {
	const found = popupDocument.querySelector<HTMLButtonElement>("[data-pending-open]");
	if (!found) throw new Error("pending card target not found");
	return found;
};
const render = async () => act(() => root.render(<PendingActionsOverlay />));
const renderExpanded = async () => {
	await render();
	const summary = toggle();
	if (summary.getAttribute("aria-expanded") === "false") await act(() => summary.click());
};

it("shows a local permission card and clears it after allow once succeeds", async () => {
	useSessionsStore.setState({ sessions: [meta("s1", "重构设计稿组件库")] });
	useTranscriptStore.setState({
		bySession: {
			s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] },
		},
	});
	await renderExpanded();
	expect(popupDocument.body.textContent).toContain("会话 · 重构设计稿组件库");
	expect(popup.document.body.textContent).toContain("bash");
	await act(async () => button("允许一次").click());
	expect(api.respondPermission).toHaveBeenCalledExactlyOnceWith({ requestId: "perm-1", answer: "allow" });
	expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toEqual([]);
	await vi.waitFor(() => expect(disclosure()).toBeNull());
});

it("retains an inert exit snapshot until the capsule opacity transition finishes", async () => {
	useTranscriptStore.getState().addPermission("s1", request());
	await renderExpanded();
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	Object.defineProperty(toggle(), "getAnimations", {
		configurable: true,
		value: () => [{ transitionProperty: "opacity", finished }],
	});
	await act(async () => button("允许一次").click());
	expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toEqual([]);
	expect(disclosure()?.getAttribute("data-exiting")).toBe("true");
	expect(
		disclosure()?.querySelector("section")?.hasAttribute("inert") ?? disclosure()?.matches("section[inert]"),
	).toBe(true);
	expect(windowPendingActions).not.toHaveBeenCalledWith({ command: { kind: "close", token } });
	await act(() => finish());
	expect(windowPendingActions).toHaveBeenCalledWith({ command: { kind: "close", token } });
	expect(disclosure()).toBeNull();
});

it("cancels an exit when another authoritative request arrives and ignores the old completion", async () => {
	useTranscriptStore.getState().addPermission("s1", request());
	await renderExpanded();
	const node = disclosure();
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	Object.defineProperty(toggle(), "getAnimations", {
		configurable: true,
		value: () => [{ transitionProperty: "opacity", finished }],
	});
	await act(() => useTranscriptStore.setState({ bySession: {} }));
	expect(disclosure()?.getAttribute("data-exiting")).toBe("true");
	await act(() => useTranscriptStore.getState().addPermission("s1", request("perm-2")));
	expect(disclosure()).toBe(node);
	expect(disclosure()?.getAttribute("data-exiting")).not.toBe("true");
	expect(
		disclosure()?.querySelector("section[inert]") ??
			(disclosure()?.matches("section[inert]") ? disclosure() : null),
	).toBeNull();
	await act(() => finish());
	expect(windowPendingActions).not.toHaveBeenCalledWith({ command: { kind: "close", token } });
	expect(openPopup).toHaveBeenCalledTimes(1);
	expect(disclosure()).toBe(node);
});

it("closes immediately on opt-out even while an exit transition is pending", async () => {
	useTranscriptStore.getState().addPermission("s1", request());
	await renderExpanded();
	let finish!: () => void;
	const finished = new Promise<void>((resolve) => {
		finish = resolve;
	});
	Object.defineProperty(toggle(), "getAnimations", {
		configurable: true,
		value: () => [{ transitionProperty: "opacity", finished }],
	});
	await act(() => useTranscriptStore.setState({ bySession: {} }));
	expect(disclosure()?.getAttribute("data-exiting")).toBe("true");
	await act(() => useUiPreferencesStore.setState({ desktopPendingActionsEnabled: false }));
	expect(disclosure()).toBeNull();
	expect(windowPendingActions).toHaveBeenCalledWith({ command: { kind: "close", token } });
	await act(() => finish());
	expect(windowPendingActions.mock.calls.filter(([{ command }]) => command.kind === "close")).toHaveLength(1);
	expect(api.respondPermission).not.toHaveBeenCalled();
});

it("closes immediately when no opacity transition is present", async () => {
	useTranscriptStore.getState().addPermission("s1", request());
	await render();
	Object.defineProperty(toggle(), "getAnimations", {
		configurable: true,
		value: () => [{ transitionProperty: "transform", finished: new Promise(() => {}) }],
	});
	await act(() => useTranscriptStore.setState({ bySession: {} }));
	expect(disclosure()).toBeNull();
	expect(windowPendingActions).toHaveBeenCalledWith({ command: { kind: "close", token } });
});

it("keeps the card and reports failure in the popup while the request is still pending", async () => {
	useTranscriptStore.setState({
		bySession: { s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] } },
	});
	api.respondPermission.mockRejectedValueOnce(new Error("network down"));
	api.getPendingInteractions.mockResolvedValueOnce({
		revision: 2,
		permissions: [request()],
		dialogs: [],
		trust: [],
	});
	await renderExpanded();
	await act(async () => button("拒绝").click());
	expect(popupDocument.querySelector("[data-pending-item]")).not.toBeNull();
	expect(popupDocument.querySelector('[role="alert"]')?.textContent).toContain("network down");
	expect(useToastsStore.getState().toasts).toEqual([]);
});

it("removes the card without an error toast when reconciliation shows it was handled elsewhere", async () => {
	useTranscriptStore.setState({
		bySession: { s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] } },
	});
	api.respondPermission.mockRejectedValueOnce(new Error("already resolved"));
	api.getPendingInteractions.mockResolvedValueOnce({ revision: 3, permissions: [], dialogs: [], trust: [] });
	await renderExpanded();
	await act(async () => button("拒绝").click());
	await vi.waitFor(() => expect(disclosure()).toBeNull());
	expect(useToastsStore.getState().toasts).toEqual([]);
});

it("shows permission before a queued dialog in the same session and surfaces the dialog after resolution", async () => {
	useTranscriptStore.setState({
		bySession: {
			s1: {
				...emptyTranscript(),
				pendingPermissions: [request()],
				pendingDialogs: [
					{
						id: "dlg-1",
						sessionId: "s1",
						title: "确认操作",
						kind: "confirm",
						requestedAt: Date.now(),
					},
				],
			},
		},
	});
	await renderExpanded();
	expect(popup.document.body.textContent).toContain("bash");
	expect(popupDocument.body.textContent).not.toContain("需要你确认");
	await act(async () => button("拒绝").click());
	await vi.waitFor(() => expect(popupDocument.body.textContent).toContain("需要你确认"));
	await act(async () => button("确认").click());
	expect(api.respondExtensionDialog).toHaveBeenCalledExactlyOnceWith({
		requestId: "dlg-1",
		answer: { confirmed: true },
	});
	expect(disclosure()).toBeNull();
});

it("labels scheduled approvals without creating a card from schedule state alone", async () => {
	const plan = {
		id: "plan-1",
		version: 1,
		name: "每日构建检查",
		prompt: "run build",
		cwd: "/repo",
		status: "active" as const,
		anchorAt: 1,
		timeZone: "Asia/Shanghai",
		rule: { type: "daily" as const, time: "09:00" },
		mode: "dedicated" as const,
		notify: true,
		target: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
	};
	useScheduledTasksStore.setState({
		snapshot: {
			plans: [plan],
			runs: [
				{
					id: "run-1",
					planId: "plan-1",
					version: 1,
					trigger: "scheduled",
					dueAt: 100,
					status: "approval",
					session: { sessionId: "s1", sessionFile: "/repo/s1.jsonl" },
				},
			],
			proposals: [],
		},
	});
	await render();
	expect(disclosure()).toBeNull();
	expect(windowPendingActions).not.toHaveBeenCalled();
	await act(async () => useTranscriptStore.getState().addPermission("s1", request()));
	await act(() => toggle().click());
	expect(popupDocument.body.textContent).toContain("定时任务 · 每日构建检查");
	await act(() => useTranscriptStore.setState({ bySession: {} }));
	expect(disclosure()).toBeNull();
});

it("opens a scheduled session through the existing scheduled chat navigation", async () => {
	const plan = {
		id: "plan-nav",
		version: 1,
		name: "每日构建检查",
		prompt: "run build",
		cwd: "/repo",
		status: "active" as const,
		anchorAt: 1,
		timeZone: "Asia/Shanghai",
		rule: { type: "daily" as const, time: "09:00" },
		mode: "dedicated" as const,
		notify: true,
		target: { sessionId: "sched-1", sessionFile: "/repo/sched.jsonl" },
	};
	useScheduledTasksStore.setState({
		snapshot: { plans: [plan], runs: [], proposals: [] },
	});
	useTranscriptStore.setState({
		bySession: {
			"sched-1": {
				...emptyTranscript(),
				pendingPermissions: [request("sched-perm", "sched-1")],
				pendingDialogs: [],
			},
		},
	});
	await renderExpanded();
	await act(() => mainControl.focus());
	await act(async () => cardTarget().click());
	expect(openScheduledPlanChat).toHaveBeenCalledExactlyOnceWith(
		"plan-nav",
		{ sessionId: "sched-1", sessionFile: "/repo/sched.jsonl" },
		mainControl,
	);
	expect(useSessionsStore.getState().switchSession).not.toHaveBeenCalled();
});

it("shows remote alias and disables actions offline, then restores actions after reconnect", async () => {
	const env: EnvironmentRef = { kind: "ssh", connectionId: "c1", environmentId: "e1" };
	const sessionId = environmentEntityKey(env, "s1");
	const requestId = environmentEntityKey(env, "perm-1");
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "disconnected" },
		catalog: {
			epoch: "epoch",
			revision: 1,
			records: [
				{
					connectionId: "c1",
					alias: "公司主机",
					revision: 1,
					binding: {
						environmentId: "e1",
						uid: 1000,
						canonicalAgentDir: "/home/user/.percho",
					},
				},
			],
			lastSuccessfulConnectionId: "c1",
		},
	});
	useTranscriptStore.setState({
		bySession: {
			[sessionId]: {
				...emptyTranscript(),
				pendingPermissions: [{ ...request(requestId, sessionId), id: requestId, sessionId }],
				pendingDialogs: [],
			},
		},
	});
	useSessionsStore.setState({ sessions: [{ ...meta(sessionId, "远端会话"), cwd: sessionId }] });
	await renderExpanded();
	expect(popupDocument.body.textContent).toContain("远端 公司主机 · 远端会话");
	expect(popupDocument.body.textContent).toContain("等待远端连接");
	const card = popupDocument.querySelector("[data-pending-item]");
	expect(card?.querySelectorAll("button:not([data-pending-open])")).toHaveLength(0);
	await act(async () => cardTarget().click());
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledWith(sessionId);
	expect(api.getLoadedSessions).not.toHaveBeenCalled();
	await act(() => {
		useRemoteConnectionStore.setState({
			status: {
				revision: 2,
				state: "connected",
				environment: env,
				alias: "公司主机",
				generation: 1,
				instanceId: "i1",
			},
		});
		useInteractionStore.setState({ ready: { [environmentKey(env)]: true } });
	});
	await act(async () => button("允许一次").click());
	expect(api.respondPermission).toHaveBeenCalledWith({ requestId, answer: "allow" });
});

it("opens a normal session from the card and loads a missing remote summary", async () => {
	useTranscriptStore.setState({
		bySession: {
			"local-1": { ...emptyTranscript(), pendingPermissions: [request("p1", "local-1")], pendingDialogs: [] },
		},
	});
	useSessionsStore.setState({ sessions: [meta("local-1", "本地会话")] });
	await renderExpanded();
	await act(async () => cardTarget().click());
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledWith("local-1");

	const env: EnvironmentRef = { kind: "ssh", connectionId: "c2", environmentId: "e2" };
	const remoteSession = environmentEntityKey(env, "remote-1");
	const remoteRequest = environmentEntityKey(env, "p2");
	api.getLoadedSessions.mockResolvedValueOnce([
		{ meta: { ...meta(remoteSession, "远端历史会话"), cwd: remoteSession } },
	]);
	await act(() => {
		useRemoteConnectionStore.setState({
			status: {
				revision: 1,
				state: "connected",
				environment: env,
				generation: 1,
				instanceId: "i1",
				epoch: "e",
			},
		});
		useTranscriptStore.setState({
			bySession: {
				[remoteSession]: {
					...emptyTranscript(),
					pendingPermissions: [request(remoteRequest, remoteSession)],
					pendingDialogs: [],
				},
			},
		});
		useSessionsStore.setState({ sessions: [] });
	});
	await act(async () => cardTarget().click());
	await vi.waitFor(() =>
		expect(useSessionsStore.getState().sessions.some((entry) => entry.sessionId === remoteSession)).toBe(
			true,
		),
	);
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledWith(remoteSession);
});

it("reconciles and reports when a remote pending session no longer exists", async () => {
	const env: EnvironmentRef = { kind: "ssh", connectionId: "c3", environmentId: "e3" };
	const remoteSession = environmentEntityKey(env, "remote-gone");
	const remoteRequest = environmentEntityKey(env, "perm-gone");
	useRemoteConnectionStore.setState({
		status: {
			revision: 1,
			state: "connected",
			environment: env,
			generation: 1,
			instanceId: "i1",
			epoch: "epoch",
		},
	});
	useTranscriptStore.setState({
		bySession: {
			[remoteSession]: {
				...emptyTranscript(),
				pendingPermissions: [
					{ ...request(remoteRequest, remoteSession), id: remoteRequest, sessionId: remoteSession },
				],
				pendingDialogs: [],
			},
		},
	});
	useSessionsStore.setState({ sessions: [] });
	api.getLoadedSessions.mockResolvedValueOnce([]);
	await renderExpanded();
	await act(async () => cardTarget().click());
	await vi.waitFor(() =>
		expect(useToastsStore.getState().toasts[0]).toMatchObject({ titleKey: "remote.pendingExpired" }),
	);
	expect(api.getPendingInteractions).toHaveBeenCalled();
	expect(disclosure()).toBeNull();
	expect(useSessionsStore.getState().switchSession).not.toHaveBeenCalled();
});

it("opens one collapsed popup and keeps it until the authority removes the pending request", async () => {
	mainControl.focus();
	await render();
	expect(windowPendingActions).not.toHaveBeenCalled();
	expect(openPopup).not.toHaveBeenCalled();

	await act(() => {
		useSessionsStore.setState({ sessions: [meta("s1", "构建")] });
		useTranscriptStore.getState().addPermission("s1", request());
	});
	expect(openPopup).toHaveBeenCalledExactlyOnceWith("about:blank", token);
	expect(popupDocument.title).toBe("待处理事项");
	expect(popupDocument.querySelectorAll(disclosureSelector)).toHaveLength(1);
	expect(host.innerHTML).toBe("");
	expect(document.activeElement).toBe(mainControl);
	expect(toggle().getAttribute("aria-label")).toBe("待处理 · 1");
	expect(toggle().getAttribute("aria-expanded")).toBe("false");
	expect(popupDocument.querySelector("[data-pending-item]")).toBeNull();

	await act(() => toggle().click());
	let finishRestore!: (success: boolean) => void;
	restore.mockImplementationOnce(() => new Promise<boolean>((resolve) => (finishRestore = resolve)));
	await act(async () => cardTarget().click());
	expect(windowPendingActions).toHaveBeenLastCalledWith({ command: { kind: "restore", token } });
	expect(useSessionsStore.getState().switchSession).not.toHaveBeenCalled();
	await act(() => finishRestore(true));
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledExactlyOnceWith("s1");
	expect(disclosure()).not.toBeNull();
	expect(windowPendingActions).not.toHaveBeenCalledWith({ command: { kind: "close", token } });
	expect(openPopup).toHaveBeenCalledTimes(1);
	expect(host.innerHTML).toBe("");

	api.getPendingInteractions.mockResolvedValueOnce({
		revision: 5,
		permissions: [],
		dialogs: [],
		trust: [],
	});
	await act(() => synchronizeInteractions(LOCAL_ENVIRONMENT));
	expect(windowPendingActions).toHaveBeenLastCalledWith({ command: { kind: "close", token } });
	expect(disclosure()).toBeNull();
	expect(host.innerHTML).toBe("");
});

it("only makes interactive content in the retained macOS viewport capture the pointer", async () => {
	vi.stubGlobal("pi", { platform: "darwin", windowPendingActions });
	useTranscriptStore.getState().addPermission("s1", request());
	await render();
	const move = (el: Element) => {
		el.dispatchEvent(new popup.MouseEvent("mousemove", { bubbles: true }) as unknown as Event);
	};
	const hits = () =>
		windowPendingActions.mock.calls.map(([{ command }]) => command).filter((c) => c.kind === "hit");
	move(toggle());
	move(toggle());
	move(popupDocument.body);
	expect(hits()).toEqual([
		{ kind: "hit", token, active: true },
		{ kind: "hit", token, active: false },
	]);
	await act(() => toggle().click());
	move(button("允许一次"));
	popupDocument.documentElement.dispatchEvent(new popup.MouseEvent("mouseleave") as unknown as Event);
	expect(hits().slice(-2)).toEqual([
		{ kind: "hit", token, active: true },
		{ kind: "hit", token, active: false },
	]);

	const capsule = toggle();
	capsule.setPointerCapture = vi.fn();
	const pointer = (type: string, screenX: number) =>
		act(() => {
			capsule.dispatchEvent(
				new popup.PointerEvent(type, {
					bubbles: true,
					pointerId: 1,
					isPrimary: true,
					screenX,
					screenY: 200,
				}) as unknown as Event,
			);
		});
	move(capsule);
	windowPendingActions.mockClear();
	await pointer("pointerdown", 100);
	await pointer("pointermove", 120);
	move(popupDocument.body);
	move(capsule);
	await pointer("pointerup", 130);
	move(capsule);
	move(popupDocument.body);
	expect(windowPendingActions.mock.calls.map(([{ command }]) => command)).toEqual([
		{ kind: "dragStart", token, x: 100, y: 200 },
		{ kind: "dragMove", token, x: 120, y: 200 },
		{ kind: "dragEnd", token, x: 130, y: 200 },
		{ kind: "hit", token, active: true },
		{ kind: "hit", token, active: false },
	]);
});

it("renders no in-app fallback when disabled or the native popup is unsupported", async () => {
	useUiPreferencesStore.setState({ desktopPendingActionsEnabled: false });
	useTranscriptStore.getState().addPermission("s1", request());
	mainControl.focus();
	await render();
	expect(windowPendingActions).not.toHaveBeenCalled();
	expect(openPopup).not.toHaveBeenCalled();
	expect(document.querySelector("[data-pending-disclosure], [data-pending-item]")).toBeNull();
	expect(disclosure()).toBeNull();
	expect(document.activeElement).toBe(mainControl);

	windowPendingActions.mockResolvedValueOnce(null);
	await act(async () => useUiPreferencesStore.setState({ desktopPendingActionsEnabled: true }));
	expect(windowPendingActions).toHaveBeenCalledExactlyOnceWith({ command: { kind: "prepare" } });
	expect(openPopup).not.toHaveBeenCalled();
	expect(document.querySelector("[data-pending-disclosure], [data-pending-item]")).toBeNull();
	expect(disclosure()).toBeNull();
	expect(document.activeElement).toBe(mainControl);
});

it("closes the popup on opt-out without resolving the underlying approval", async () => {
	useTranscriptStore.getState().addPermission("s1", request());
	await renderExpanded();
	expect(disclosure()).not.toBeNull();
	await act(() => useUiPreferencesStore.setState({ desktopPendingActionsEnabled: false }));
	expect(windowPendingActions).toHaveBeenLastCalledWith({ command: { kind: "close", token } });
	expect(disclosure()).toBeNull();
	expect(host.innerHTML).toBe("");
	expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toHaveLength(1);
	expect(api.respondPermission).not.toHaveBeenCalled();
});
