// @vitest-environment happy-dom
import {
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
	type SessionCatalogChange,
	type SessionCatalogPage,
	type SessionMeta,
} from "@percho/shared";
import { act, useLayoutEffect } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerEnvironment } from "../../environment-registry";
import { useLocalSessionsStore } from "../../stores/local-sessions";
import { useProjectsStore } from "../../stores/projects";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { sessionCatalogPageKey, useSessionCatalogStore } from "../../stores/session-catalog";
import { useSessionsStore } from "../../stores/sessions";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { useSessionSearch } from "../session-search/use-session-search";
import { Sidebar } from "./Sidebar";

vi.hoisted(() => vi.stubGlobal("localStorage", { getItem: () => null, setItem: () => {} }));
const api = vi.hoisted(() => ({
	querySessionCatalog: vi.fn(),
	querySessionProjects: vi.fn(),
	verifySessionCatalog: vi.fn(),
	onSessionCatalogChanged: vi.fn((_notify: (change: SessionCatalogChange) => void) => () => {}),
	saveUiState: vi.fn(async () => {}),
}));
vi.mock("../../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("../../api", () => ({ getPi: () => api }));
vi.mock("../../i18n", () => ({ useT: () => (key: string) => key }));
vi.mock("../../lib/use-edge-fade", () => ({ useEdgeFade: () => {} }));
vi.mock("./useSidebarRenderWidth", () => ({ useSidebarRenderWidth: () => 240 }));
vi.mock("./SidebarHeader", () => ({ SidebarHeader: () => <div data-sidebar-header-fixture="" /> }));
const channels = vi.hoisted(() => ({ available: false }));
vi.mock("../channels/ChannelDirectory", () => ({
	ChannelDirectory: ({ onAvailability }: { onAvailability: (value: boolean) => void }) => {
		useLayoutEffect(() => onAvailability(channels.available), [onAvailability]);
		return null;
	},
}));
vi.mock("./SidebarFooter", () => ({ SidebarFooter: () => null }));
vi.mock("./SidebarResizeHandle", () => ({ SidebarResizeHandle: () => null }));
vi.mock("./AddProjectDialog", () => ({ AddProjectDialog: () => null }));
vi.mock("./SessionMenu", () => ({ useSessionMenu: () => ({ open: vi.fn(), element: null }) }));

const cwd = "/project";
const key = environmentKey(LOCAL_ENVIRONMENT);
let host: HTMLDivElement;
let root: Root;
let unregisterRemote: (() => void) | undefined;
const result = (patch: Partial<SessionCatalogPage> = {}): SessionCatalogPage => ({
	sessions: [],
	revision: "1",
	complete: false,
	errors: 1,
	scan: null,
	diagnostics: { errors: 1, reasons: { unreadable: 1 } },
	...patch,
});
const current = () =>
	useSessionCatalogStore.getState().byEnvironment[key]?.pages[
		sessionCatalogPageKey({ cwd, archived: false })
	];
function notify(change: SessionCatalogChange) {
	const handler = api.onSessionCatalogChanged.mock.calls[0]?.[0];
	if (!handler) throw new Error("Missing catalog subscription");
	handler(change);
}
async function render(expanded: boolean) {
	await act(async () => {
		useUiPreferencesStore.setState({ expandedGroups: expanded ? [cwd] : [] });
		root.render(<Sidebar />);
	});
}

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.useFakeTimers();
	vi.clearAllMocks();
	channels.available = false;
	useLocalSessionsStore.setState({ pending: {} });
	api.verifySessionCatalog.mockResolvedValue([]);
	useSessionCatalogStore.getState().clear();
	useRemoteConnectionStore.setState({ status: { revision: 1, state: "disconnected" } });
	useSessionsStore.setState({ sessions: [], activeSessionId: null, newSessionDraft: null });
	useProjectsStore.setState({ addedProjects: [cwd], allSessions: [], search: "" });
	useUiPreferencesStore.setState({
		sidebarCollapsed: false,
		expandedGroupsTouched: true,
		expandedGroups: [],
		pinnedProjects: [],
		pinnedSessions: [],
	});
	api.querySessionProjects.mockResolvedValue({
		projects: [],
		revision: "1",
		complete: false,
		errors: 1,
		scan: null,
	});
	api.querySessionCatalog.mockResolvedValue(result());
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	unregisterRemote?.();
	unregisterRemote = undefined;
	useSessionCatalogStore.getState().clear();
	vi.useRealTimers();
	vi.restoreAllMocks();
	vi.unstubAllGlobals();
});

it.each([true, false])(
	"top-level navigation shares one spacing rule with channels available=%s",
	async (available) => {
		channels.available = available;
		await render(false);
		const header = host.querySelector("[data-sidebar-header-fixture]");
		const actions = host.querySelector("[data-sidebar-primary-actions]");
		expect(actions).not.toBeNull();
		expect(actions?.contains(header)).toBe(true);
		expect(actions?.className).toContain("gap-1");
		const bell = [...(actions?.querySelectorAll("button") ?? [])].find(
			(button) => button.textContent === "channels.entry",
		);
		expect(!!bell).toBe(available);
		if (available) expect(bell?.className).toContain("h-[34px]");
		expect(host.querySelector("[data-sidebar-scroll-root]")?.className).toContain("pt-1");
	},
);

it("keeps task chats out of the project list but discoverable in global search", async () => {
	const recent = { cwd, active: false, messageCount: 2, createdAt: 17 };
	const task = { ...recent, sessionId: "task", sessionFile: "/fixture-task.jsonl", name: "Morning report" };
	const ordinary = {
		...recent,
		sessionId: "ordinary",
		sessionFile: "/fixture-ordinary.jsonl",
		name: "Ordinary conversation",
	};
	const previous = useScheduledTasksStore.getState().ownedSessions;
	api.querySessionCatalog.mockResolvedValue(
		result({ sessions: [task, ordinary], complete: true, errors: 0 }),
	);
	function SearchResults() {
		const { items } = useSessionSearch("Morning report");
		return <div data-global-search-results="">{items.map(({ session }) => session.name).join(", ")}</div>;
	}
	try {
		await act(async () => {
			useScheduledTasksStore.setState({ ownedSessions: new Set([task.sessionId]) });
			useUiPreferencesStore.setState({ expandedGroups: [cwd] });
			root.render(
				<>
					<Sidebar />
					<SearchResults />
				</>,
			);
		});
		const projectList = host.querySelector("[data-sidebar-scroll-root]");
		expect(projectList?.textContent).toContain("Ordinary conversation");
		expect(projectList?.textContent).not.toContain("Morning report");
		expect(host.querySelector("[data-global-search-results]")?.textContent).toBe("Morning report");
	} finally {
		await act(() => useScheduledTasksStore.setState({ ownedSessions: previous }));
	}
});

it("shows accepted create/fork rows until the original project page takes over without duplicates", async () => {
	const create: SessionMeta = {
		sessionId: "create-pending",
		sessionFile: "/simulation/create.jsonl",
		cwd,
		name: "Created",
		messageCount: 0,
		createdAt: 1,
		active: true,
	};
	const fork: SessionMeta = {
		...create,
		sessionId: "fork-pending",
		sessionFile: "/simulation/fork.jsonl",
		name: "Forked",
		messageCount: 2,
	};
	const count = (id: string) => host.querySelectorAll(`[data-session-id="${id}"]`).length;
	api.querySessionCatalog.mockResolvedValue(result({ complete: true, errors: 0, diagnostics: undefined }));
	api.verifySessionCatalog.mockImplementation(async ({ references }) =>
		references.map((reference: { sessionId: string }) =>
			reference.sessionId === fork.sessionId
				? { reference, status: "present", meta: fork }
				: { reference, status: "missing" },
		),
	);
	await render(true);
	await act(() => {
		useLocalSessionsStore.getState().record(create);
		useLocalSessionsStore.getState().record(fork);
	});
	expect(count(create.sessionId)).toBe(1);
	expect(count(fork.sessionId)).toBe(1);
	const store = useSessionCatalogStore.getState();
	const global = { archived: false, limit: 20, sort: "modified" as const };
	api.querySessionCatalog.mockResolvedValueOnce(result({ sessions: [create], complete: true, errors: 0 }));
	await act(async () => {
		await store.loadPage(LOCAL_ENVIRONMENT, global);
		store.releasePage(LOCAL_ENVIRONMENT, global);
	});
	expect(count(create.sessionId)).toBe(1);
	const project = { cwd, archived: false };
	api.querySessionCatalog.mockResolvedValueOnce(
		result({ sessions: [create, fork], complete: true, errors: 0 }),
	);
	await act(() => store.loadPage(LOCAL_ENVIRONMENT, project));
	expect(count(create.sessionId)).toBe(1);
	expect(count(fork.sessionId)).toBe(1);
	// Once indexed, ordinary page changes apply; neither accepted row stays as a permanent extra.
	await act(() => store.loadPage(LOCAL_ENVIRONMENT, project));
	expect(count(create.sessionId)).toBe(0);
	expect(count(fork.sessionId)).toBe(0);
});

it.each([true, false])(
	"a newer page beats an older archived reference regardless of response order (page first: %s)",
	async (pageFirst) => {
		const item: SessionMeta = {
			sessionId: "pinned-race",
			name: "Pinned",
			cwd,
			sessionFile: "/simulation/pinned.jsonl",
			createdAt: 1,
			messageCount: 1,
			active: false,
		};
		const row = () => host.querySelector('[data-session-id="pinned-race"]');
		let finishVerification!: (value: unknown) => void;
		let finishPage!: (value: SessionCatalogPage) => void;
		useUiPreferencesStore.setState({ pinnedSessions: [item.sessionId] });
		const summary = { projects: [], revision: "race", complete: true, errors: 0 };
		api.querySessionProjects.mockResolvedValue(summary);
		await useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT);
		api.querySessionCatalog.mockResolvedValue(
			result({ revision: "race", diagnostics: undefined, complete: true, errors: 0 }),
		);
		api.verifySessionCatalog.mockReturnValue(
			new Promise((resolve) => {
				finishVerification = resolve;
			}),
		);
		await render(true);
		api.querySessionCatalog.mockReturnValueOnce(
			new Promise((resolve) => {
				finishPage = resolve;
			}),
		);
		await act(() => {
			void useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, { cwd, archived: false });
		});
		const positive = async () =>
			act(async () =>
				finishPage(
					result({ revision: "race", sessions: [item], complete: true, errors: 0, diagnostics: undefined }),
				),
			);
		const archived = async () =>
			act(async () => finishVerification([{ reference: { sessionId: item.sessionId }, status: "archived" }]));
		if (pageFirst) {
			await positive();
			expect(row()).not.toBeNull();
			await archived();
		} else {
			await archived();
			await positive();
		}
		expect(row()).not.toBeNull();

		// A later catalog revision can invalidate the page and authorize a fresh negative observation.
		api.verifySessionCatalog.mockResolvedValue([
			{ reference: { sessionId: item.sessionId }, status: "missing" },
		]);
		api.querySessionProjects.mockResolvedValue({ ...summary, revision: "later" });
		await act(() => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
		expect(row()).toBeNull();
		expect(useUiPreferencesStore.getState().pinnedSessions).toContain(item.sessionId);
	},
);

it("首次展开请求 effect 运行前也不闪现加载提示", async () => {
	let firstPaint = "";
	function CaptureFirstPaint() {
		useLayoutEffect(() => {
			firstPaint = host.textContent ?? "";
		}, []);
		return null;
	}
	await act(async () => {
		useUiPreferencesStore.setState({ expandedGroups: [cwd] });
		root.render(
			<>
				<Sidebar />
				<CaptureFirstPaint />
			</>,
		);
	});
	expect(firstPaint).toContain("project");
	expect(firstPaint).not.toContain("sidebar.catalogLoading");
});

it("首次项目发现失败且没有分组时，项目区提供本机项目列表重试入口", async () => {
	useProjectsStore.setState({ addedProjects: [] });
	api.querySessionProjects.mockRejectedValueOnce(new Error("discovery unavailable"));
	await render(false);
	const retry = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("sidebar.catalogLocalProjectsRetry"),
	);
	expect(retry).toBeDefined();
	if (!retry) throw new Error("Missing project discovery retry");
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		complete: true,
		errors: 0,
		revision: "recovered",
	});
	await act(async () => retry.click());
	expect(api.querySessionProjects).toHaveBeenCalledTimes(2);
	expect(host.textContent).toContain("project");
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
	expect(host.textContent).not.toContain("sidebar.catalogPartial");
});

it("本机已有项目时仍展示没有项目的远端首次发现失败入口", async () => {
	const remote = { kind: "ssh", connectionId: "host", environmentId: "remote" } as const;
	unregisterRemote = registerEnvironment(remote);
	useRemoteConnectionStore.setState({ status: { revision: 1, state: "connected", environment: remote } });
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		revision: "local",
		complete: true,
		errors: 0,
		scan: null,
	});
	api.querySessionProjects.mockRejectedValueOnce(new Error("remote unavailable"));
	await render(false);
	expect(host.textContent).toContain("project");
	expect(host.textContent).toContain("sidebar.catalogRemoteProjectsRetry");
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
});

it("远端发现诊断显示匹配别名和真实原因", async () => {
	const remote = { kind: "ssh", connectionId: "host", environmentId: "remote" } as const;
	unregisterRemote = registerEnvironment(remote);
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment: remote },
		catalog: {
			epoch: "test",
			revision: 1,
			lastSuccessfulConnectionId: null,
			records: [
				{
					connectionId: "host",
					alias: "server alias",
					revision: 1,
					binding: { environmentId: "remote", uid: 1, canonicalAgentDir: "/agent" },
				},
			],
		},
	});
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "local",
		complete: true,
		errors: 0,
	});
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "remote",
		complete: false,
		errors: 1,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await render(false);
	expect(host.textContent).toContain("server alias");
	const details = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "sidebar.catalogDetails",
	);
	expect(details).toBeDefined();
	await act(() => details?.click());
	expect(document.body.textContent).toContain("sidebar.catalogReasonDiscovery");
});

it("刷新诊断失败保留可信项目并提供环境级恢复", async () => {
	useProjectsStore.setState({ addedProjects: [] });
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		revision: "good",
		complete: true,
		errors: 0,
		scan: null,
	});
	await render(true);
	expect([...host.querySelectorAll("button")].some((button) => button.textContent === "project")).toBe(true);
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "bad",
		complete: false,
		errors: 1,
		scan: null,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
		environmentDiagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await act(async () => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	expect([...host.querySelectorAll("button")].some((button) => button.textContent === "project")).toBe(true);
	expect(host.textContent).toContain("sidebar.catalogLocalProjectsRetry");
});

it("已归属单个项目的诊断不额外显示为环境发现故障", async () => {
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd, sessionCount: 1, lastActive: 1 }],
		revision: "issues",
		complete: false,
		errors: 1,
		diagnostics: { errors: 1, reasons: { unreadable: 1 } },
		environmentDiagnostics: { errors: 0, reasons: {} },
	});
	await render(true);
	expect(host.textContent).toContain("sidebar.catalogIssues");
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
	await render(false);
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
});

it.each([
	{ complete: false, scanning: false },
	{ complete: true, scanning: false },
	{ complete: false, scanning: true },
])("新环境故障优先于旧项目诊断（完整=$complete，扫描中=$scanning）", async ({ complete, scanning }) => {
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		revision: "old",
		complete: false,
		errors: 1,
		scan: null,
		diagnostics: { errors: 1, reasons: { unreadable: 1 } },
		environmentDiagnostics: { errors: 0, reasons: {} },
	});
	await render(false);
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		revision: "new",
		complete,
		errors: 2,
		scan: scanning ? { id: "retry", startedAt: Date.now() } : null,
		diagnostics: { errors: 2, reasons: { unreadable: 1, discovery: 1 } },
		environmentDiagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await act(async () => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	expect(host.textContent).toContain(
		scanning ? "sidebar.catalogProjectsRetrying" : "sidebar.catalogLocalProjectsRetry",
	);
	const details = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "sidebar.catalogDetails",
	);
	await act(() => details?.click());
	expect(document.body.textContent).toContain("sidebar.catalogReasonDiscovery");
	expect(document.body.textContent).not.toContain("sidebar.catalogReasonUnreadable");
});

it("扫描进行中尚无新故障时保留旧环境错误", async () => {
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		revision: "old",
		complete: false,
		errors: 1,
		scan: null,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
		environmentDiagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await render(false);
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "new",
		complete: false,
		errors: 0,
		scan: { id: "retry", startedAt: Date.now() },
		diagnostics: { errors: 0, reasons: {} },
		environmentDiagnostics: { errors: 0, reasons: {} },
	});
	await act(async () => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	expect(host.textContent).toContain("sidebar.catalogProjectsRetrying");
	const details = [...host.querySelectorAll("button")].find(
		(button) => button.textContent === "sidebar.catalogDetails",
	);
	await act(() => details?.click());
	expect(document.body.textContent).toContain("sidebar.catalogReasonDiscovery");
});

it("扫描仍有异常时保留旧项目并展示新发现的项目", async () => {
	useProjectsStore.setState({ addedProjects: [] });
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd, sessionCount: 1, lastActive: 1 }],
		revision: "old",
		complete: true,
		errors: 0,
	});
	await render(false);
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [{ cwd: "/new-project", sessionCount: 1, lastActive: 2 }],
		revision: "new",
		complete: false,
		errors: 1,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await act(async () => useSessionCatalogStore.getState().loadProjects(LOCAL_ENVIRONMENT));
	const labels = [...host.querySelectorAll("button")].map((button) => button.textContent);
	expect(labels).toContain("project");
	expect(labels).toContain("new-project");
});

it("远端断线重连后迟到的旧目录不能覆盖新结果", async () => {
	const remote = { kind: "ssh", connectionId: "host", environmentId: "remote" } as const;
	unregisterRemote = registerEnvironment(remote);
	useRemoteConnectionStore.setState({
		status: { revision: 1, generation: 1, state: "connected", environment: remote },
	});
	let finish!: (value: unknown) => void;
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "local",
		complete: true,
		errors: 0,
	});
	api.querySessionProjects.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await render(false);
	await act(async () => {
		useRemoteConnectionStore.setState({
			status: { revision: 2, generation: 2, state: "disconnected", environment: remote },
		});
	});
	api.querySessionProjects.mockResolvedValueOnce({
		projects: [],
		revision: "new",
		complete: true,
		errors: 0,
	});
	await act(async () => {
		useRemoteConnectionStore.setState({
			status: { revision: 3, generation: 3, state: "connected", environment: remote },
		});
	});
	await act(async () =>
		finish({
			projects: [{ cwd: "/ghost", sessionCount: 1, lastActive: 1 }],
			revision: "old",
			complete: true,
			errors: 0,
		}),
	);
	expect([...host.querySelectorAll("button")].some((button) => button.textContent === "ghost")).toBe(false);
});

it("目录以扫描诊断返回首次发现故障时仍提供真实重新扫描的入口", async () => {
	useProjectsStore.setState({ addedProjects: [] });
	api.querySessionProjects.mockResolvedValue({
		projects: [],
		revision: "1",
		complete: false,
		errors: 1,
		scan: null,
		diagnostics: { errors: 1, reasons: { discovery: 1 } },
	});
	await render(false);
	const retry = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("sidebar.catalogLocalProjectsRetry"),
	);
	expect(retry).toBeDefined();
	if (!retry) throw new Error("Missing diagnostic retry");
	api.querySessionProjects.mockResolvedValue({
		projects: [{ cwd, sessionCount: 1, archivedCount: 0, lastActive: 1 }],
		complete: true,
		errors: 0,
		revision: "recovered",
		scan: null,
	});
	api.querySessionCatalog.mockResolvedValue(result({ complete: true, errors: 0, scan: null }));
	await act(async () => retry.click());
	expect(api.querySessionCatalog).toHaveBeenCalledWith({ query: { limit: 1, refresh: true } });
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
});

it.each(["issues", "error"])("%s 的重试在途时禁用按钮，避免重复请求", async (kind) => {
	if (kind === "error") api.querySessionCatalog.mockRejectedValueOnce(new Error("failed"));
	await render(true);
	const label = kind === "issues" ? "sidebar.catalogIssues" : "sidebar.catalogRetry";
	const retry = [...host.querySelectorAll("button")].find((button) => button.textContent?.includes(label));
	if (!retry) throw new Error("Missing retry");
	let finish: (page: SessionCatalogPage) => void = () => {};
	api.querySessionCatalog.mockReturnValue(
		new Promise<SessionCatalogPage>((resolve) => {
			finish = resolve;
		}),
	);
	await act(async () => retry.click());
	expect(retry.disabled).toBe(true);
	const calls = api.querySessionCatalog.mock.calls.length;
	await act(async () => retry.click());
	expect(api.querySessionCatalog).toHaveBeenCalledTimes(calls);
	await act(async () =>
		finish(result({ complete: true, errors: 0, diagnostics: { errors: 0, reasons: {} } })),
	);
	expect(host.textContent).not.toContain(label);
});

it.each([
	[0, false],
	[25, false],
	[25, true],
])("后台刷新保留缓存会话（版本提前 %i 毫秒通知，慢请求=%s）", async (earlyRevisionMs, slow) => {
	const other = "/other";
	const projects = [cwd, other];
	const page = (project: string, revision: string) =>
		result({
			sessions: [{ sessionId: project, cwd: project, active: false, createdAt: 1, messageCount: 1 }],
			revision,
			complete: true,
			errors: 0,
			diagnostics: undefined,
		});
	const summary = { projects: [], revision: "1", complete: true, errors: 0, scan: null };
	useProjectsStore.setState({ addedProjects: projects });
	api.querySessionProjects.mockResolvedValue(summary);
	api.querySessionCatalog.mockImplementation(async ({ query }) => page(query.cwd, "1"));
	await act(async () => {
		useUiPreferencesStore.setState({ expandedGroups: projects });
		root.render(<Sidebar />);
	});
	await act(async () => notify(summary));
	await act(async () => vi.advanceTimersByTimeAsync(150));

	const expectStableSidebar = (showLoading = false) => {
		for (const project of projects) {
			const group = host.querySelector(`[data-sidebar-group-key="${project}"]`);
			expect(group?.querySelector(`[data-session-id="${project}"]`)).toBeTruthy();
			expect(group?.textContent).not.toMatch(
				/sidebar\.(catalog(?:Partial|Retry|Issues|Updating)|noSessions)/,
			);
			expect(group?.textContent?.includes("sidebar.catalogLoading")).toBe(showLoading);
		}
	};
	expectStableSidebar();
	const unchangedScan = { id: "unchanged", startedAt: Date.now() };
	await act(async () => notify({ ...summary, scan: unchangedScan }));
	expectStableSidebar();
	await act(async () => notify(summary));
	await act(async () => vi.advanceTimersByTimeAsync(150));
	expectStableSidebar();

	let finish!: () => void;
	const pending = new Promise<void>((resolve) => {
		finish = resolve;
	});
	api.querySessionCatalog.mockImplementation(async ({ query }) => {
		await pending;
		return page(query.cwd, "2");
	});
	const updated = { ...summary, revision: "2" };
	api.querySessionProjects.mockResolvedValue(updated);
	const scan = { id: "updated", startedAt: Date.now() };
	await act(async () => notify({ ...summary, scan }));
	if (earlyRevisionMs) {
		await act(async () => notify({ ...updated, scan }));
		expectStableSidebar();
		await act(async () => vi.advanceTimersByTimeAsync(earlyRevisionMs));
	}
	await act(async () => notify(updated));
	expectStableSidebar();
	await act(async () => vi.advanceTimersByTimeAsync(149 - earlyRevisionMs));
	expectStableSidebar();
	await act(async () => vi.advanceTimersByTimeAsync(1));
	expectStableSidebar();
	if (slow) {
		await act(async () => vi.advanceTimersByTimeAsync(1999));
		expectStableSidebar();
		await act(async () => vi.advanceTimersByTimeAsync(1));
		expectStableSidebar(true);
	}
	await act(async () => finish());
	expectStableSidebar();
});

it.each([false, true])("目录通知后迟到的旧页不清空已显示行（有新增行=%s）", async (withNewRow) => {
	const row = (sessionId: string) => ({ sessionId, cwd, active: false, createdAt: 1, messageCount: 1 });
	const summary = { projects: [], revision: "1", complete: true, errors: 0, scan: null };
	const cached = result({ sessions: [row("cached")], complete: true, errors: 0, diagnostics: undefined });
	api.querySessionProjects.mockResolvedValue(summary);
	api.querySessionCatalog.mockResolvedValue(cached);
	await render(true);
	let finish!: (page: SessionCatalogPage) => void;
	api.querySessionCatalog.mockReturnValueOnce(
		new Promise((resolve) => {
			finish = resolve;
		}),
	);
	await act(() => {
		void useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, { cwd, archived: false });
	});
	const updated = { ...summary, revision: "2" };
	await act(() => notify(updated));
	await act(() => finish({ ...cached, sessions: withNewRow ? [row("added")] : [] }));
	expect(host.querySelector('[data-session-id="cached"]')).not.toBeNull();
	expect(!!host.querySelector('[data-session-id="added"]')).toBe(withNewRow);
	expect(host.textContent).not.toMatch(/sidebar\.(catalog(?:Partial|Retry)|noSessions)/);

	api.querySessionProjects.mockResolvedValue(updated);
	api.querySessionCatalog.mockResolvedValue({ ...cached, revision: "2", sessions: [] });
	await act(() => vi.advanceTimersByTimeAsync(150));
	expect(host.querySelector('[data-session-id="cached"]')).toBeNull();
	expect(host.textContent).toContain("sidebar.noSessions");
});

it("收起的项目不显示目录状态，侧栏底部也不泄漏全局整理提示", async () => {
	await render(false);
	expect(host.textContent).not.toContain("sidebar.catalogPartial");
	expect(host.textContent).not.toContain("sidebar.catalogRetry");
	expect(api.querySessionCatalog).not.toHaveBeenCalled();
	// 旧服务未区分归属时，有项目就不把故障复制为环境级错误。
	expect(host.textContent).not.toContain("sidebar.catalogLocalProjectsRetry");
});

it("展开后仅显示该项目异常，收起后立即移除状态和重试入口", async () => {
	await render(true);
	expect(host.textContent).toContain("sidebar.catalogIssues");
	expect(host.textContent).not.toContain("sidebar.catalogPartial");
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	await render(false);
	expect(host.textContent).not.toContain("sidebar.catalogIssues");
	expect(host.querySelector('[role="status"]')).toBeNull();
});

it("其他项目或未知归属的异常不复制为本项目异常，只说明列表可能不完整", async () => {
	api.querySessionCatalog.mockResolvedValue(result({ diagnostics: { errors: 0, reasons: {} } }));
	await render(true);
	expect(host.textContent).not.toContain("sidebar.catalogIssues");
	expect(host.textContent).toContain("sidebar.catalogPartial");
	expect(host.textContent).not.toContain("sidebar.noSessions");
});

it("快照已确认不完整时，后台重查不撤下重试提示，失败后仍可重试", async () => {
	const cached = [{ sessionId: "cached", cwd, active: false, createdAt: 1, messageCount: 1 }];
	const incomplete = result({ sessions: cached, diagnostics: { errors: 0, reasons: {} } });
	api.querySessionCatalog.mockResolvedValue(incomplete);
	await render(true);
	const retry = (label: string) =>
		[...host.querySelectorAll("button")].find((button) => button.textContent === label);
	const expectCached = () => expect(host.querySelector('[data-session-id="cached"]')).not.toBeNull();
	expectCached();
	expect(retry("sidebar.catalogPartial")).toBeDefined();

	let fail!: (reason: Error) => void;
	api.querySessionCatalog.mockReturnValueOnce(
		new Promise((_resolve, reject) => {
			fail = reject;
		}),
	);
	const scan = { id: "checking", startedAt: Date.now() };
	await act(async () => notify({ revision: "1", complete: false, scan }));
	expect(retry("sidebar.catalogPartial")).toBeDefined();
	await act(async () => notify({ revision: "2", complete: true, scan: null }));
	await act(async () => vi.advanceTimersByTimeAsync(150));
	expectCached();
	expect(retry("sidebar.catalogPartial")?.disabled).toBe(true);
	await act(async () => fail(new Error("read failed")));
	expectCached();
	expect(retry("sidebar.catalogPartial")).toBeUndefined();
	const retryFailedRead = retry("sidebar.catalogRetry");
	if (!retryFailedRead) throw new Error("Missing retry action");
	api.querySessionCatalog.mockResolvedValue(
		result({
			sessions: cached,
			revision: "2",
			complete: true,
			errors: 0,
			diagnostics: undefined,
		}),
	);
	await act(async () => retryFailedRead.click());
	expectCached();
	expect(retry("sidebar.catalogRetry")).toBeUndefined();
	expect(retry("sidebar.catalogPartial")).toBeUndefined();
});

it("处理中超过两秒才提示，收起即隐藏，再次展开不重置活动时间", async () => {
	const scan = { id: "scan", startedAt: Date.now() };
	api.querySessionCatalog.mockResolvedValue(
		result({ errors: 0, diagnostics: { errors: 0, reasons: {} }, scan }),
	);
	await render(true);
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	await act(() => vi.advanceTimersByTime(1999));
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	await act(() => vi.advanceTimersByTime(1));
	expect(host.textContent).toContain("sidebar.catalogUpdating");
	await render(false);
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	await act(() => vi.advanceTimersByTime(10000));
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	await render(true);
	expect(host.textContent).toContain("sidebar.catalogUpdating");

	api.querySessionCatalog.mockResolvedValue(
		result({ complete: true, errors: 0, scan: null, diagnostics: { errors: 0, reasons: {} } }),
	);
	await act(() => useSessionCatalogStore.getState().loadPage(LOCAL_ENVIRONMENT, { cwd, archived: false }));
	expect(current()?.complete).toBe(true);
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	expect(host.textContent).toContain("sidebar.noSessions");
});

it("多个项目状态各自归属，远端离线收进云且收起项目后仍保留", async () => {
	const remote = { kind: "ssh", connectionId: "host", environmentId: "remote" } as const;
	const remoteCwd = environmentEntityKey(remote, "/remote");
	unregisterRemote = registerEnvironment(remote);
	useProjectsStore.setState({ addedProjects: [cwd, "/healthy", remoteCwd] });
	useSessionCatalogStore.setState((state) => ({
		byEnvironment: {
			...state.byEnvironment,
			[environmentKey(remote)]: {
				projects: { projects: [], revision: "1", complete: false, errors: 1 },
				loading: false,
				pages: {
					[sessionCatalogPageKey({ cwd: remoteCwd, archived: false })]: {
						...result(),
						query: { cwd: remoteCwd, archived: false },
						loading: false,
					},
				},
			},
		},
	}));
	api.querySessionCatalog.mockImplementation(async ({ query }) =>
		result({ diagnostics: { errors: query.cwd === cwd ? 1 : 0, reasons: {} } }),
	);
	await act(async () => {
		useUiPreferencesStore.setState({ expandedGroups: [cwd, "/healthy", remoteCwd] });
		root.render(<Sidebar />);
	});
	expect(host.textContent?.match(/sidebar.catalogIssues/g)).toHaveLength(1);
	expect(host.textContent).not.toContain("sidebar.catalogOffline");
	expect(host.querySelectorAll('[data-remote-cloud-state="offline"]')).toHaveLength(1);
	expect(host.textContent?.match(/sidebar.catalogPartial/g)).toHaveLength(1);
	expect(api.querySessionCatalog.mock.calls.every(([input]) => input.query.cwd !== remoteCwd)).toBe(true);
	await render(false);
	expect(host.textContent).not.toMatch(/sidebar.catalog(Issues|Offline|Updating|Loading|Retry|Partial)/);
	expect(host.querySelectorAll('[data-remote-cloud-state="offline"]')).toHaveLength(1);
});

it("重试绑定当前项目并真实请求重扫，成功后不保留一次性参数", async () => {
	await render(true);
	api.querySessionCatalog.mockResolvedValue(
		result({ complete: true, errors: 0, diagnostics: { errors: 0, reasons: {} } }),
	);
	const retry = [...host.querySelectorAll("button")].find((button) =>
		button.textContent?.includes("sidebar.catalogIssues"),
	);
	if (!retry) throw new Error("Missing retry action");
	await act(async () => retry.click());
	expect(api.querySessionCatalog).toHaveBeenLastCalledWith({
		query: { cwd, archived: false, limit: 6, refresh: true },
	});
	expect(current()?.query.refresh).toBeUndefined();
	expect(host.textContent).not.toContain("sidebar.catalogIssues");
});

it.each([500, 2100])("请求耗时 %i 毫秒时仅在超过两秒后显示加载状态，结束即隐藏", async (duration) => {
	let finish: (page: SessionCatalogPage) => void = () => {
		throw new Error("Request did not start");
	};
	api.querySessionCatalog.mockReturnValue(
		new Promise<SessionCatalogPage>((resolve) => {
			finish = resolve;
		}),
	);
	await render(true);
	expect(current()?.loadingStartedAt).toBeDefined();
	expect(host.textContent).not.toContain("sidebar.catalogLoading");
	expect(host.textContent).not.toContain("sidebar.noSessions");
	await act(() => vi.advanceTimersByTime(duration));
	expect(host.textContent?.includes("sidebar.catalogLoading")).toBe(duration >= 2000);
	await act(async () =>
		finish(result({ complete: true, errors: 0, diagnostics: { errors: 0, reasons: {} } })),
	);
	await act(() => vi.advanceTimersByTime(3000));
	expect(host.textContent).not.toContain("sidebar.catalogLoading");
	expect(host.textContent).toContain("sidebar.noSessions");
});

it("旧环境的不完整结果使用中性说明，不伪装为后台仍在工作", async () => {
	api.querySessionCatalog.mockResolvedValue(result({ scan: undefined, diagnostics: undefined }));
	await render(true);
	expect(host.textContent).toContain("sidebar.catalogPartial");
	expect(host.textContent).not.toContain("sidebar.catalogUpdating");
	expect(host.textContent).not.toContain("sidebar.catalogIssues");
});
