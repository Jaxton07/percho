// @vitest-environment happy-dom
import type { SessionMeta } from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useProjectsStore } from "../../stores/projects";
import { useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useSessionWorkspaceStore } from "../../stores/session-workspace";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { SessionTabBar } from "./SessionTabBar";

const api = vi.hoisted(() => ({ platform: "linux", saveUiState: vi.fn(async () => {}) }));
vi.mock("../../api", () => ({ getPi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("./UpdateButton", () => ({ UpdateButton: () => null }));
vi.mock("../session-search/SessionSearchDialog", () => ({
	SessionSearchDialog: ({ onClose }: { onClose: () => void }) => (
		<div role="dialog">
			<button type="button" onClick={onClose}>
				close search
			</button>
		</div>
	),
}));

const sessions = ["a", "b"].map(
	(id) =>
		({
			sessionId: id,
			sessionFile: `/${id}.jsonl`,
			cwd: "/project",
			name: id,
		}) as SessionMeta,
);
const members = sessions.map((s) => ({ sessionId: s.sessionId, file: s.sessionFile as string }));
const target = {
	environment: { kind: "local" as const },
	databaseId: "db",
	projectRoot: "/project",
	topic: "topic",
};
const openSession = vi.fn(async () => {});
const draft = vi.fn();
let host: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.clearAllMocks();
	useChannelNavigation.getState().showConversation();
	useUiPreferencesStore.setState({ barSessionsVisible: true, pinnedSessions: [] });
	useSessionWorkspaceStore.setState({ members, activeFile: "/a.jsonl", recentFile: "/a.jsonl" });
	useSessionsStore.setState({ sessions, activeSessionId: "a", activateNewSessionDraft: draft });
	useProjectsStore.setState({ allSessions: sessions, openSession });
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(async () => root.unmount());
	host.remove();
	useScheduledTasksStore.setState({ destination: null });
	useTranscriptStore.setState({ bySession: {} });
	useChannelNavigation.getState().showConversation();
	vi.unstubAllGlobals();
});
const render = async () => act(async () => root.render(<SessionTabBar />));
function pill(id: string) {
	const button = host.querySelector<HTMLButtonElement>(`[data-tab-id="${id}"] button`);
	if (!button) throw new Error(`Missing tab: ${id}`);
	return button;
}
const remove = async (id: string) =>
	act(async () => {
		const action = pill(id).querySelector<HTMLElement>('[title="tabbar.removeFromWorkspace"]');
		if (!action) throw new Error(`Missing removal action: ${id}`);
		action.click();
	});
it("计划页不清除完成未读，返回同一聊天才清除", async () => {
	useScheduledTasksStore.setState({ destination: { page: "plans" } });
	const store = useTranscriptStore.getState();
	store.applyEvent("a", { type: "agent_start" });
	store.applyEvent("a", { type: "agent_end", messages: [], willRetry: false });
	await render();
	expect(useTranscriptStore.getState().bySession.a?.unseenCompletion).toBe(true);
	await act(async () => useScheduledTasksStore.setState({ destination: null }));
	expect(useTranscriptStore.getState().bySession.a?.unseenCompletion).toBe(false);
});
it("频道中后台胶囊不高亮，移除当前项及最后一项不触发接替", async () => {
	useChannelNavigation.getState().openChannel(target);
	await render();
	expect(pill("a").classList.contains("bg-bubble")).toBe(false);
	await remove("a");
	expect(useSessionWorkspaceStore.getState().members).toEqual([members[1]]);
	expect(openSession).not.toHaveBeenCalled();
	expect(draft).not.toHaveBeenCalled();
	await remove("b");
	expect(useSessionWorkspaceStore.getState().members).toEqual([]);
	expect(openSession).not.toHaveBeenCalled();
	expect(draft).not.toHaveBeenCalled();
	expect(useChannelNavigation.getState().content).toBe("channel");
});

it("搜索紧随折叠图标，侧栏收起和频道视图中仍可打开关闭", async () => {
	useUiPreferencesStore.setState({ sidebarCollapsed: true });
	useChannelNavigation.getState().openChannel(target);
	await render();
	const toggle = host.querySelector("[data-sidebar-toggle]");
	const search = host.querySelector<HTMLButtonElement>("[data-session-search-toggle]");
	expect(toggle).not.toBeNull();
	expect(search).not.toBeNull();
	expect(toggle?.nextElementSibling?.contains(search)).toBe(true);
	await act(() => search?.click());
	expect(host.querySelector('[role="dialog"]')).not.toBeNull();
	await act(() =>
		[...host.querySelectorAll("button")].find((button) => button.textContent === "close search")?.click(),
	);
	expect(host.querySelector('[role="dialog"]')).toBeNull();
	expect(useChannelNavigation.getState().content).toBe("channel");
});

it("普通会话移除当前胶囊仍接替右邻，最后一项回草稿", async () => {
	await render();
	expect(pill("a").classList.contains("bg-bubble")).toBe(true);
	await remove("a");
	expect(openSession).toHaveBeenCalledExactlyOnceWith(sessions[1]);
	await remove("b");
	expect(draft).toHaveBeenCalledOnce();
});
