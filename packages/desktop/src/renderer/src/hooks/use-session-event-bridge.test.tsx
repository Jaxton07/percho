// @vitest-environment happy-dom
import type { EnvironmentApi, EnvironmentRef, SessionEvent, SessionEventEnvelope } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useChannelNavigation } from "../stores/channel-navigation";
import { useScheduledTasksStore } from "../stores/scheduled-tasks";
import { useSessionsStore } from "../stores/sessions";
import { useTranscriptStore } from "../stores/transcript";
import { useSessionEventBridge } from "./use-session-event-bridge";

const bridge = vi.hoisted(() => ({ listener: null as ((event: SessionEventEnvelope) => void) | null }));
vi.mock("../environment-api", () => ({
	subscribeExecutionEnvironments: (install: (api: EnvironmentApi, env: EnvironmentRef) => () => void) => {
		const off = () => {};
		const api = {
			onEvent: (listener: (event: SessionEventEnvelope) => void) => {
				bridge.listener = listener;
				return () => {
					bridge.listener = null;
				};
			},
			onPermissionRequest: () => off,
			onPermissionResolved: () => off,
			onExtensionDialogRequest: () => off,
			onExtensionDialogResolved: () => off,
			onSkillRefresh: () => off,
			onExtensionNotify: () => off,
			onExtensionEditorText: () => off,
			onTrustRequest: () => off,
			onTrustResolved: () => off,
		} as unknown as EnvironmentApi;
		return install(api, { kind: "local" });
	},
}));

const target = {
	environment: { kind: "local" as const },
	databaseId: "db",
	projectRoot: "/project",
	topic: "topic",
};
const onTrustRequest = () => {};
function Bridge() {
	useSessionEventBridge({ onTrustRequest });
	return null;
}
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
const send = (event: SessionEvent) => {
	if (!bridge.listener) throw new Error("event listener missing");
	bridge.listener({ sessionId: "s1", event });
};
const start = () => send({ type: "agent_start" });
const end = () => send({ type: "agent_end", messages: [], willRetry: false });
const unseen = () => useTranscriptStore.getState().bySession.s1?.unseenCompletion;

beforeEach(async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useTranscriptStore.setState({ bySession: {} });
	useSessionsStore.setState({ activeSessionId: "s1" });
	useChannelNavigation.getState().showConversation();
	host = document.createElement("div");
	root = createRoot(host);
	await act(async () => root.render(<Bridge />));
});
afterEach(async () => {
	await act(async () => root.unmount());
	useScheduledTasksStore.setState({ destination: null });
	useChannelNavigation.getState().showConversation();
	vi.unstubAllGlobals();
});

it("频道显示时相同后台会话完成仍标记未查看", () => {
	useChannelNavigation.getState().openChannel(target);
	start();
	end();
	expect(unseen()).toBe(true);
});

it.each([
	{ page: "plans" },
	{ page: "history", planId: "plan" },
	{ page: "chat", from: { page: "plans" }, sessionId: "s2", preparingRunId: "run" },
] as const)("任务页面遮挡聊天时保留完成提醒 $page", (destination) => {
	useScheduledTasksStore.setState({ destination });
	start();
	end();
	expect(unseen()).toBe(true);
});

it("显示相同会话时完成不标记未查看", () => {
	start();
	end();
	expect(unseen()).toBe(false);
});

it.each([true, false])("挂起增量后切换内容，结束时读取最新状态 channel=%s", (channel) => {
	if (!channel) useChannelNavigation.getState().openChannel(target);
	start();
	send({
		type: "tool_execution_update",
		toolCallId: "tool",
		toolName: "bash",
		args: {},
		partialResult: "hello",
	});
	if (channel) useChannelNavigation.getState().openChannel(target);
	else useChannelNavigation.getState().showConversation();
	end();
	expect(unseen()).toBe(channel);
});
