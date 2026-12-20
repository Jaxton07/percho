// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	emptyTranscript,
	environmentEntityKey,
	environmentKey,
	type SessionMeta,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useI18nStore } from "../../i18n";
import { useInteractionStore } from "../../stores/interactions";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { EMPTY_SCHEDULE, openScheduledPlanChat, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionsStore } from "../../stores/sessions";
import { useToastsStore } from "../../stores/toasts";
import { useTranscriptStore } from "../../stores/transcript";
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
let root: ReturnType<typeof createRoot>;
const originalSwitch = useSessionsStore.getState().switchSession;
beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useI18nStore.setState({ language: "zh" });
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
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	useSessionsStore.setState({ switchSession: originalSwitch });
	vi.unstubAllGlobals();
	useToastsStore.setState({ toasts: [], overflowCount: 0 });
});

const buttons = () => [...host.querySelectorAll<HTMLButtonElement>("button")];
const button = (text: string) => {
	const found = buttons().find((entry) => entry.textContent?.includes(text));
	if (!found) throw new Error(`button not found: ${text}`);
	return found;
};
const render = async () => act(() => root.render(<PendingActionsOverlay />));

it("shows a local permission card and clears it after allow once succeeds", async () => {
	useSessionsStore.setState({ sessions: [meta("s1", "重构设计稿组件库")] });
	useTranscriptStore.setState({
		bySession: {
			s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] },
		},
	});
	await render();
	expect(host.textContent).toContain("会话 · 重构设计稿组件库");
	expect(host.textContent).toContain("bash");
	await act(async () => button("允许一次").click());
	expect(api.respondPermission).toHaveBeenCalledExactlyOnceWith({ requestId: "perm-1", answer: "allow" });
	expect(useTranscriptStore.getState().bySession.s1?.pendingPermissions).toEqual([]);
	await vi.waitFor(() => expect(host.querySelector("[data-pending-item]")).toBeNull());
});

it("keeps the card and toasts when answering fails while the request is still pending", async () => {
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
	await render();
	await act(async () => button("拒绝").click());
	await vi.waitFor(() => expect(useToastsStore.getState().toasts).toHaveLength(1));
	expect(host.querySelector("[data-pending-item]")).not.toBeNull();
	expect(useToastsStore.getState().toasts[0]).toMatchObject({
		titleKey: "interaction.responseFailed",
		detail: "network down",
	});
});

it("removes the card without an error toast when reconciliation shows it was handled elsewhere", async () => {
	useTranscriptStore.setState({
		bySession: { s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] } },
	});
	api.respondPermission.mockRejectedValueOnce(new Error("already resolved"));
	api.getPendingInteractions.mockResolvedValueOnce({ revision: 3, permissions: [], dialogs: [], trust: [] });
	await render();
	await act(async () => button("拒绝").click());
	await vi.waitFor(() => expect(host.querySelector("[data-pending-item]")).toBeNull());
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
	await render();
	expect(host.textContent).toContain("bash");
	expect(host.textContent).not.toContain("需要你确认");
	await act(async () => button("拒绝").click());
	await vi.waitFor(() => expect(host.textContent).toContain("需要你确认"));
	await act(async () => button("确认").click());
	expect(api.respondExtensionDialog).toHaveBeenCalledExactlyOnceWith({
		requestId: "dlg-1",
		answer: { confirmed: true },
	});
	expect(host.querySelector("[data-pending-item]")).toBeNull();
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
	expect(host.querySelector("[data-pending-item]")).toBeNull();
	useTranscriptStore.setState({
		bySession: { s1: { ...emptyTranscript(), pendingPermissions: [request()], pendingDialogs: [] } },
	});
	await render();
	expect(host.textContent).toContain("定时任务 · 每日构建检查");
	useTranscriptStore.setState({ bySession: {} });
	await render();
	expect(host.querySelector("[data-pending-item]")).toBeNull();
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
	await render();
	const go = button("去会话");
	await act(() => go.focus());
	await act(async () => go.click());
	expect(openScheduledPlanChat).toHaveBeenCalledExactlyOnceWith(
		"plan-nav",
		{ sessionId: "sched-1", sessionFile: "/repo/sched.jsonl" },
		go,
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
	await render();
	expect(host.textContent).toContain("远端 公司主机 · 远端会话");
	expect(host.textContent).toContain("等待远端连接");
	expect(buttons().map((entry) => entry.textContent)).toEqual(["去会话"]);
	await act(async () => button("去会话").click());
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledWith(sessionId);
	expect(api.getLoadedSessions).not.toHaveBeenCalled();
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
	await render();
	await act(async () => button("允许一次").click());
	expect(api.respondPermission).toHaveBeenCalledWith({ requestId, answer: "allow" });
});

it("opens a normal session through the explicit button and loads a missing remote summary", async () => {
	useTranscriptStore.setState({
		bySession: {
			"local-1": { ...emptyTranscript(), pendingPermissions: [request("p1", "local-1")], pendingDialogs: [] },
		},
	});
	useSessionsStore.setState({ sessions: [meta("local-1", "本地会话")] });
	await render();
	await act(async () => button("去会话").click());
	expect(useSessionsStore.getState().switchSession).toHaveBeenCalledWith("local-1");

	const env: EnvironmentRef = { kind: "ssh", connectionId: "c2", environmentId: "e2" };
	const remoteSession = environmentEntityKey(env, "remote-1");
	const remoteRequest = environmentEntityKey(env, "p2");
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
	api.getLoadedSessions.mockResolvedValueOnce([
		{ meta: { ...meta(remoteSession, "远端历史会话"), cwd: remoteSession } },
	]);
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
	await render();
	await act(async () => button("去会话").click());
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
	await render();
	await act(async () => button("去会话").click());
	await vi.waitFor(() =>
		expect(useToastsStore.getState().toasts[0]).toMatchObject({ titleKey: "remote.pendingExpired" }),
	);
	expect(api.getPendingInteractions).toHaveBeenCalled();
	expect(host.querySelector("[data-pending-item]")).toBeNull();
	expect(useSessionsStore.getState().switchSession).not.toHaveBeenCalled();
});
