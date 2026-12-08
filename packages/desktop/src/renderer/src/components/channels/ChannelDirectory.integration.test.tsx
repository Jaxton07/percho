// @vitest-environment happy-dom
import { type ChannelDirectoryPage, type EnvironmentRef, LOCAL_ENVIRONMENT } from "@percho/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	local: { getChannelWatchConfig: vi.fn(), getChannelDirectory: vi.fn(), onChannelDataChanged: vi.fn() },
	remote: { getChannelWatchConfig: vi.fn(), getChannelDirectory: vi.fn(), onChannelDataChanged: vi.fn() },
}));
vi.mock("../../environment-api", () => ({
	getExecutionApi: (environment: EnvironmentRef) =>
		environment.kind === "local" ? fixture.local : fixture.remote,
}));

import { registerEnvironment } from "../../environment-registry";
import { useI18nStore } from "../../i18n";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { useRemoteConnectionStore } from "../../stores/remote-connection";
import { useLocalSettingsStore } from "../../stores/settings";
import { useUiPreferencesStore } from "../../stores/ui-preferences";
import { ChannelDirectory } from "./ChannelDirectory";

const remote = { kind: "ssh", connectionId: "server", environmentId: "identity" } as const;
const page = (topic: string): ChannelDirectoryPage => ({
	databaseId: "database",
	channels: [
		{
			databaseId: "database",
			projectRoot: "/project",
			topic,
			subscriberCount: 1,
			archived: false,
			lastMessageAt: null,
		},
	],
});
let host: HTMLDivElement;
let root: Root;
let unregister: () => void;
let available = false;

beforeEach(() => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	vi.resetAllMocks();
	useI18nStore.setState({ language: "zh" });
	useUiPreferencesStore.setState({ sidebarCollapsed: false });
	useChannelNavigation.setState({ sidebarMode: "channels", content: "conversation", target: null });
	useRemoteConnectionStore.setState({
		status: {
			revision: 1,
			state: "connected",
			epoch: "epoch",
			generation: 1,
			instanceId: "instance",
			environment: remote,
		},
		catalog: {
			epoch: "epoch",
			revision: 1,
			lastSuccessfulConnectionId: "server",
			records: [
				{
					connectionId: "server",
					alias: "我的服务器",
					revision: 1,
					binding: { environmentId: "identity", uid: 1000, canonicalAgentDir: "/agent" },
				},
			],
		},
	});
	unregister = registerEnvironment(remote);
	fixture.local.getChannelWatchConfig.mockResolvedValue({ enabled: true });
	fixture.remote.getChannelWatchConfig.mockResolvedValue({ enabled: true });
	fixture.local.onChannelDataChanged.mockReturnValue(() => {});
	fixture.remote.onChannelDataChanged.mockReturnValue(() => {});
	fixture.local.getChannelDirectory.mockResolvedValue(page("本机频道"));
	fixture.remote.getChannelDirectory.mockImplementation(async ({ filter }) =>
		page(filter === "all" ? "服务器全部频道" : "服务器活跃频道"),
	);
	available = false;
	host = document.createElement("div");
	document.body.append(host);
	root = createRoot(host);
});
afterEach(async () => {
	await act(() => root.unmount());
	host.remove();
	unregister();
	useChannelNavigation.setState({ sidebarMode: "sessions", content: "conversation", target: null });
	vi.unstubAllGlobals();
});
async function mount() {
	await act(async () =>
		root.render(
			<ChannelDirectory
				onAvailability={(value) => {
					available = value;
				}}
			/>,
		),
	);
}
function button(label: string) {
	const result = host.querySelector<HTMLButtonElement>(`button[aria-label="${label}"]`);
	if (!result) throw new Error(`Missing button: ${label}`);
	return result;
}
async function select(label: string, text: string) {
	await act(() => button(label).click());
	const option = [...document.querySelectorAll<HTMLButtonElement>("[role=option]")].find((item) =>
		item.textContent?.includes(text),
	);
	if (!option) throw new Error(`Missing option: ${text}`);
	await act(async () => option.click());
}

async function openStatus() {
	const indicator = host.querySelector<HTMLButtonElement>("button[data-sidebar-status]");
	if (!indicator) throw new Error("Missing status indicator");
	if (indicator.getAttribute("aria-expanded") !== "true") await act(() => indicator.click());
}
async function showDiagnostic() {
	const toggle = document.querySelector<HTMLButtonElement>('[role="dialog"] button[aria-expanded]');
	if (!toggle) throw new Error("Missing diagnostic toggle");
	if (toggle.getAttribute("aria-expanded") !== "true") await act(() => toggle.click());
}
function retryButton() {
	const retry = [...document.querySelectorAll<HTMLButtonElement>('[role="dialog"] button')].find((item) =>
		item.textContent?.includes("重新加载"),
	);
	if (!retry) throw new Error("Missing retry");
	return retry;
}

it("shows a failure instead of a false empty result when no directory is cached", async () => {
	fixture.local.getChannelDirectory.mockRejectedValue(new Error("private diagnostic"));
	await mount();
	expect(host.textContent).not.toContain("暂无活跃频道");
	expect(document.body.textContent).not.toContain("private diagnostic");
	expect(host.querySelector('button[aria-label^="本机 · "]')).not.toBeNull();
	await openStatus();
	expect(document.querySelector('[role="dialog"] pre')).toBeNull();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain("private diagnostic");
	await act(() => document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true })));
	expect(document.querySelector('[role="dialog"]')).toBeNull();
	await openStatus();
	expect(document.querySelector('[role="dialog"] pre')).toBeNull();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain("private diagnostic");
});

it("does not let a late directory success hide a newer config failure", async () => {
	let resolveOld!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveOld = resolve;
			}),
		)
		.mockResolvedValue(page("配置恢复频道"));
	fixture.local.getChannelWatchConfig
		.mockResolvedValueOnce({ enabled: true })
		.mockRejectedValueOnce(new Error("配置读取失败"))
		.mockResolvedValue({ enabled: true });
	await mount();
	const listener = fixture.local.onChannelDataChanged.mock.calls[0]?.[0];
	if (!listener) throw new Error("Missing listener");
	await act(async () => listener({ kind: "availability", databaseId: null }));
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("配置读取失败");
	await act(async () => resolveOld({ databaseId: "database", channels: [] }));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("配置读取失败");
	expect(host.textContent).not.toContain("暂无活跃频道");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).toContain("配置恢复频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("retains trusted channels if the first refresh after reopening fails", async () => {
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce(page("可信旧频道"))
		.mockRejectedValueOnce(new Error("恢复刷新失败"))
		.mockResolvedValue(page("恢复频道"));
	await mount();
	expect(host.textContent).toContain("可信旧频道");
	await act(() => useUiPreferencesStore.setState({ sidebarCollapsed: true }));
	await act(async () => useUiPreferencesStore.setState({ sidebarCollapsed: false }));
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("恢复刷新失败");
	expect(host.textContent).toContain("可信旧频道");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).toContain("恢复频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("preserves config failure across a status switch and allows recovery", async () => {
	fixture.local.getChannelWatchConfig
		.mockRejectedValueOnce(new Error("配置读取失败"))
		.mockResolvedValue({ enabled: true });
	await mount();
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("配置读取失败");
	await select("筛选频道", "已归档");
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("配置读取失败");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).toContain("本机频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("allows retry after repeated synchronous subscription failures", async () => {
	fixture.local.onChannelDataChanged
		.mockImplementationOnce(() => {
			throw new Error("订阅首次失败");
		})
		.mockImplementationOnce(() => {
			throw new Error("订阅再次失败");
		})
		.mockReturnValue(() => {});
	await mount();
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("订阅首次失败");
	let retry = retryButton();
	await act(async () => retry?.click());
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("订阅再次失败");
	retry = retryButton();
	expect(retry?.disabled).toBe(false);
	await act(async () => retry?.click());
	expect(host.textContent).toContain("本机频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("does not expose old instance channels while a reconnected instance is loading", async () => {
	let resolveNew!: (value: ChannelDirectoryPage) => void;
	fixture.remote.getChannelDirectory.mockResolvedValue(page("旧实例可信频道"));
	await mount();
	await select("频道环境", "我的服务器");
	expect(host.textContent).toContain("旧实例可信频道");
	fixture.remote.getChannelDirectory.mockReturnValue(
		new Promise<ChannelDirectoryPage>((resolve) => {
			resolveNew = resolve;
		}),
	);
	await act(() => useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } }));
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				revision: 3,
				state: "connected",
				epoch: "epoch",
				generation: 2,
				instanceId: "new-instance",
				environment: remote,
			},
		}),
	);
	expect(host.textContent).not.toContain("旧实例可信频道");
	expect(host.textContent).toContain("加载频道");
	await act(async () => resolveNew(page("新实例频道")));
	expect(host.textContent).toContain("新实例频道");
});

it("revalidates a remote empty cache when selecting that environment again", async () => {
	let changed = false;
	let resolveFresh!: (value: ChannelDirectoryPage) => void;
	fixture.remote.getChannelDirectory.mockImplementation(() =>
		changed
			? new Promise<ChannelDirectoryPage>((resolve) => {
					resolveFresh = resolve;
				})
			: Promise.resolve({ databaseId: "database", channels: [] }),
	);
	await mount();
	await select("频道环境", "我的服务器");
	expect(host.textContent).toContain("暂无活跃频道");
	await select("频道环境", "本机");
	changed = true;
	await select("频道环境", "我的服务器");
	expect(host.textContent).not.toContain("暂无活跃频道");
	expect(host.textContent).toContain("加载频道");
	await act(async () => resolveFresh(page("远端新频道")));
	expect(host.textContent).toContain("远端新频道");
});

it("keeps a failed directory visible when a structural event starts another query", async () => {
	let resolveNext!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce(page("可信频道"))
		.mockRejectedValueOnce(new Error("目录失败"))
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveNext = resolve;
			}),
		);
	await mount();
	const listener = fixture.local.onChannelDataChanged.mock.calls[0]?.[0];
	if (!listener) throw new Error("Missing listener");
	await act(async () => listener({ kind: "messages", databaseId: "database" }));
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("目录失败");
	await act(async () => listener({ kind: "directory", databaseId: "database" }));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("目录失败");
	await act(async () => listener({ kind: "availability", databaseId: "database" }));
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("目录失败");
	await act(async () => resolveNext(page("恢复频道")));
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
	expect(host.textContent).toContain("恢复频道");
});

it("does not show stale channels after the feature is disabled", async () => {
	await mount();
	expect(host.textContent).toContain("本机频道");
	fixture.local.getChannelWatchConfig.mockResolvedValue({ enabled: false });
	const listener = fixture.local.onChannelDataChanged.mock.calls[0]?.[0];
	if (!listener) throw new Error("Missing listener");
	await act(async () => listener({ kind: "availability", databaseId: null }));
	expect(host.textContent).toContain("频道功能已关闭");
	expect(host.textContent).not.toContain("本机频道");
});

it("shows config failure and, after retry, the disabled feature rather than an empty directory", async () => {
	fixture.local.getChannelWatchConfig
		.mockRejectedValueOnce(new Error("配置失败"))
		.mockResolvedValue({ enabled: false });
	await mount();
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("配置失败");
	expect(host.textContent).not.toContain("暂无活跃频道");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).toContain("频道功能已关闭");
	expect(host.textContent).not.toContain("暂无活跃频道");
	expect(fixture.local.getChannelDirectory).not.toHaveBeenCalled();
});

it.each(["collapsed", "hidden"] as const)(
	"ignores late responses while %s and reloads when visible",
	async (kind) => {
		let resolveOld!: (value: ChannelDirectoryPage) => void;
		fixture.local.getChannelDirectory
			.mockReturnValueOnce(
				new Promise<ChannelDirectoryPage>((resolve) => {
					resolveOld = resolve;
				}),
			)
			.mockResolvedValue(page("恢复后频道"));
		const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(false);
		await mount();
		await act(() => {
			if (kind === "collapsed") useUiPreferencesStore.setState({ sidebarCollapsed: true });
			else {
				hidden.mockReturnValue(true);
				document.dispatchEvent(new Event("visibilitychange"));
			}
		});
		await act(async () => resolveOld(page("隐藏时旧频道")));
		expect(host.textContent).not.toContain("隐藏时旧频道");
		await act(async () => {
			if (kind === "collapsed") useUiPreferencesStore.setState({ sidebarCollapsed: false });
			else {
				hidden.mockReturnValue(false);
				document.dispatchEvent(new Event("visibilitychange"));
			}
		});
		expect(host.textContent).toContain("恢复后频道");
		expect(host.textContent).not.toContain("隐藏时旧频道");
		hidden.mockRestore();
	},
);

it("does not append a late page after switching away from and back to its environment", async () => {
	let resolveOld!: (value: ChannelDirectoryPage) => void;
	let resolveFresh!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce({ ...page("本机首页"), nextCursor: "next" })
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveOld = resolve;
			}),
		)
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveFresh = resolve;
			}),
		);
	await mount();
	const more = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("显示更多"));
	if (!more) throw new Error("Missing more button");
	await act(async () => more.click());
	await select("频道环境", "我的服务器");
	await select("频道环境", "本机");
	await act(async () => resolveOld(page("旧分页频道")));
	expect(host.textContent).not.toContain("旧分页频道");
	await act(async () => resolveFresh(page("刷新后频道")));
	expect(host.textContent).toContain("刷新后频道");
	expect(host.textContent).not.toContain("旧分页频道");
});

it("does not mix an old environment's late page into the selected environment", async () => {
	let resolveMore!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce({ ...page("本机首页"), nextCursor: "next" })
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveMore = resolve;
			}),
		);
	await mount();
	const more = [...host.querySelectorAll("button")].find((item) => item.textContent?.includes("显示更多"));
	if (!more) throw new Error("Missing more button");
	await act(async () => more.click());
	await select("频道环境", "我的服务器");
	await act(async () => resolveMore(page("本机旧分页")));
	expect(host.textContent).toContain("服务器活跃频道");
	expect(host.textContent).not.toContain("本机旧分页");
});

it("does not show a late failure from another environment", async () => {
	let rejectLocal!: (reason: Error) => void;
	fixture.local.getChannelDirectory.mockReturnValueOnce(
		new Promise((_, reject) => {
			rejectLocal = reject;
		}),
	);
	await mount();
	await select("频道环境", "我的服务器");
	await act(async () => rejectLocal(new Error("本机旧错误")));
	expect(host.textContent).toContain("服务器活跃频道");
	expect(host.textContent).not.toContain("本机旧错误");
});

it("ignores a previous remote instance's late response after reconnect", async () => {
	let resolveOld!: (value: ChannelDirectoryPage) => void;
	fixture.remote.getChannelDirectory
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveOld = resolve;
			}),
		)
		.mockResolvedValue(page("新实例频道"));
	await mount();
	await select("频道环境", "我的服务器");
	await act(() => useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } }));
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				revision: 3,
				state: "connected",
				epoch: "epoch",
				generation: 2,
				instanceId: "new-instance",
				environment: remote,
			},
		}),
	);
	expect(host.textContent).toContain("新实例频道");
	await act(async () => resolveOld(page("旧实例频道")));
	expect(host.textContent).toContain("新实例频道");
	expect(host.textContent).not.toContain("旧实例频道");
});

it("retains trusted channels during refresh failure and recovers on retry", async () => {
	let rejectRefresh!: (reason: Error) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce(page("可信频道"))
		.mockReturnValueOnce(
			new Promise((_, reject) => {
				rejectRefresh = reject;
			}),
		)
		.mockResolvedValue(page("可信频道"));
	await mount();
	const listener = fixture.local.onChannelDataChanged.mock.calls[0]?.[0];
	if (!listener) throw new Error("Missing listener");
	await act(async () => listener({ kind: "messages", databaseId: "database" }));
	expect(host.textContent).toContain("可信频道");
	// 短读取保留缓存，不立刻挂进行中图标；失败仍应立即可发现。
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
	await act(async () => rejectRefresh(new Error("刷新失败")));
	expect(host.textContent).toContain("可信频道");
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("刷新失败");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).toContain("可信频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("distinguishes empty results for active, archived and all", async () => {
	fixture.local.getChannelDirectory.mockResolvedValue({ databaseId: "database", channels: [] });
	await mount();
	expect(host.textContent).toContain("暂无活跃频道");
	await select("筛选频道", "已归档");
	expect(host.textContent).toContain("暂无已归档频道");
	await select("筛选频道", "全部");
	expect(host.textContent).toContain("暂无频道");
});

it("reloads instead of showing an old empty result after the sidebar is hidden", async () => {
	let resolveNext!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce({ databaseId: "database", channels: [] })
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveNext = resolve;
			}),
		);
	await mount();
	expect(host.textContent).toContain("暂无活跃频道");
	await act(() => useChannelNavigation.getState().setSidebarMode("sessions"));
	await act(async () => useChannelNavigation.getState().setSidebarMode("channels"));
	expect(host.textContent).not.toContain("暂无活跃频道");
	await act(async () => resolveNext(page("恢复频道")));
	expect(host.textContent).toContain("恢复频道");
});

it("does not reuse an old successful empty result after a status round trip", async () => {
	let resolveNext!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory
		.mockResolvedValueOnce({ databaseId: "database", channels: [] })
		.mockReturnValueOnce(
			new Promise<ChannelDirectoryPage>((resolve) => {
				resolveNext = resolve;
			}),
		);
	await mount();
	expect(host.textContent).toContain("暂无活跃频道");
	await select("筛选频道", "已归档");
	await select("筛选频道", "活跃");
	expect(host.textContent).not.toContain("暂无活跃频道");
	await act(async () => resolveNext(page("过期归档")));
	expect(host.textContent).not.toContain("过期归档");
});

it("does not restore stale active results during a fast status round trip", async () => {
	let resolveActive!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory.mockImplementation(({ filter }) =>
		filter === "active"
			? new Promise<ChannelDirectoryPage>((resolve) => {
					resolveActive = resolve;
				})
			: Promise.resolve(page("归档频道")),
	);
	await mount();
	await select("筛选频道", "已归档");
	await select("筛选频道", "活跃");
	await act(async () => resolveActive(page("过期频道")));
	expect(host.textContent).not.toContain("过期频道");
	expect(host.textContent).toContain("加载频道");
});

it("does not issue duplicate retries while the directory retry is pending", async () => {
	let resolvePage!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory.mockRejectedValueOnce(new Error("directory failed")).mockReturnValueOnce(
		new Promise<ChannelDirectoryPage>((resolve) => {
			resolvePage = resolve;
		}),
	);
	await mount();
	await openStatus();
	const retry = retryButton();
	await act(async () => retry.click());
	await act(async () => retry.click());
	await act(async () => resolvePage(page("恢复频道")));
	expect(host.textContent).toContain("恢复频道");
	expect(fixture.local.getChannelDirectory).toHaveBeenCalledTimes(2);
});

it("shows loading until the first directory query confirms the active empty state", async () => {
	let resolvePage!: (value: ChannelDirectoryPage) => void;
	fixture.local.getChannelDirectory.mockReturnValueOnce(
		new Promise<ChannelDirectoryPage>((resolve) => {
			resolvePage = resolve;
		}),
	);
	await mount();
	expect(host.textContent).toContain("加载频道");
	expect(host.textContent).not.toContain("暂无活跃频道");
	await act(async () => resolvePage({ databaseId: "database", channels: [] }));
	expect(host.textContent).toContain("暂无活跃频道");
});

it("keeps a directory failure visible until the retried directory query completes", async () => {
	let resolvePage!: (value: ChannelDirectoryPage) => void;
	const pendingPage = new Promise<ChannelDirectoryPage>((resolve) => {
		resolvePage = resolve;
	});
	fixture.local.getChannelDirectory
		.mockRejectedValueOnce(new Error("directory failed"))
		.mockReturnValueOnce(pendingPage);
	await mount();
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("directory failed");
	const retry = retryButton();
	await act(async () => retry.click());
	expect(host.textContent).not.toContain("没有频道");
	expect(document.querySelector('[role="dialog"]')?.textContent).toContain("directory failed");
	await act(async () => resolvePage(page("恢复频道")));
	expect(host.textContent).toContain("恢复频道");
	expect(host.querySelector("button[data-sidebar-status]")).toBeNull();
});

it("browses one environment and status without changing the open channel target", async () => {
	const target = {
		environment: LOCAL_ENVIRONMENT,
		databaseId: "open",
		projectRoot: "/open",
		topic: "正在阅读",
	};
	useChannelNavigation.setState({ content: "channel", target });
	await mount();
	expect(host.textContent).toContain("本机频道");
	expect(host.textContent).not.toContain("服务器活跃频道");
	expect(button("频道环境").textContent).toContain("本机");
	await select("频道环境", "我的服务器");
	expect(host.textContent).toContain("服务器活跃频道");
	expect(host.textContent).not.toContain("本机频道");
	expect(host.textContent).not.toContain('["ssh"');
	await select("筛选频道", "全部");
	expect(host.textContent).toContain("服务器全部频道");
	expect(button("频道环境").textContent).toContain("我的服务器");
	expect(useChannelNavigation.getState().target).toBe(target);
	expect(useChannelNavigation.getState().content).toBe("channel");
	expect(available).toBe(true);
});

it("retains an offline selection and does not rebind it when connection records change", async () => {
	await mount();
	await select("频道环境", "我的服务器");
	await act(() => useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } }));
	expect(button("频道环境").textContent).toContain("我的服务器");
	expect(host.querySelector('[data-remote-cloud-state="offline"]')).not.toBeNull();
	expect(host.textContent).toContain("服务器活跃频道");
	await act(() => useChannelNavigation.getState().setSidebarMode("sessions"));
	await act(async () => useChannelNavigation.getState().setSidebarMode("channels"));
	expect(button("频道环境").textContent).toContain("我的服务器");
	await act(() =>
		useRemoteConnectionStore.setState((state) => ({ catalog: { ...state.catalog, records: [] } })),
	);
	expect(button("频道环境").textContent).not.toContain("identity");
	expect(host.querySelector('[data-remote-cloud-state="offline"]')).not.toBeNull();
	expect(host.textContent).toContain("服务器活跃频道");
	await select("频道环境", "本机");
	expect(host.textContent).toContain("本机频道");
});

it("offers no offline settings or retry action and allows explicit retry after reconnecting", async () => {
	await mount();
	await select("频道环境", "我的服务器");
	fixture.remote.getChannelDirectory.mockRejectedValueOnce(new Error("离线前诊断"));
	const listener = fixture.remote.onChannelDataChanged.mock.calls[0]?.[0];
	if (!listener) throw new Error("Missing listener");
	await act(async () => listener({ kind: "messages", databaseId: "database" }));
	await act(() => useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } }));
	const setOpen = vi.spyOn(useLocalSettingsStore.getState(), "openRemoteManagement");
	const reads = fixture.remote.getChannelDirectory.mock.calls.length;
	const configs = fixture.remote.getChannelWatchConfig.mock.calls.length;
	await openStatus();
	await showDiagnostic();
	expect(document.querySelector('[role="dialog"] pre')?.textContent).toContain("离线前诊断");
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("连接详情");
	expect(document.querySelector('[role="dialog"]')?.textContent).not.toContain("重新加载");
	expect(setOpen).not.toHaveBeenCalled();
	expect(fixture.remote.getChannelDirectory).toHaveBeenCalledTimes(reads);
	expect(fixture.remote.getChannelWatchConfig).toHaveBeenCalledTimes(configs);
	fixture.remote.getChannelDirectory.mockRejectedValueOnce(new Error("重连读取失败"));
	await act(async () =>
		useRemoteConnectionStore.setState({
			status: {
				revision: 3,
				state: "connected",
				epoch: "epoch",
				generation: 2,
				instanceId: "instance",
				environment: remote,
			},
		}),
	);
	await openStatus();
	await act(async () => retryButton().click());
	expect(host.textContent).toContain("服务器活跃频道");
	expect(fixture.remote.getChannelDirectory).toHaveBeenCalledTimes(reads + 2);
	expect(setOpen).not.toHaveBeenCalled();
	setOpen.mockRestore();
});

it("keeps environment selection reachable when channels are disabled and a saved server is offline", async () => {
	fixture.local.getChannelWatchConfig.mockResolvedValue({ enabled: false });
	await act(() => useRemoteConnectionStore.setState({ status: { revision: 2, state: "disconnected" } }));
	await mount();
	expect(available).toBe(true);
	await select("频道环境", "我的服务器");
	expect(host.textContent).toContain("执行环境已离线");
	expect(host.textContent).not.toContain("没有频道");
});
