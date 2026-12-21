// @vitest-environment happy-dom
import {
	type EnvironmentRef,
	LOCAL_ENVIRONMENT,
	type McpRuntimeInventory,
	REMOTE_OUTCOME_UNKNOWN,
} from "@percho/shared";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { beforeEach, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => ({
	callback: undefined as ((payload: McpRuntimeInventory) => void) | undefined,
	api: {
		mcpConfigList: vi.fn(),
		onMcpServersChanged: vi.fn(),
		mcpLogin: vi.fn().mockResolvedValue(undefined),
		mcpReconnect: vi.fn().mockResolvedValue(undefined),
		mcpConfigUpsert: vi.fn(),
	},
}));
const routes = vi.hoisted(() => new Map<string, typeof fixture.api>());
vi.mock("../../../environment-api", () => ({
	getExecutionApi: (ref?: EnvironmentRef) =>
		(ref?.kind === "ssh" ? routes.get(ref.connectionId) : routes.get("local")) ?? fixture.api,
}));
vi.mock("../../../i18n", () => ({
	useT: () => (key: string, args?: { count?: number }) =>
		`${key}${args?.count === undefined ? "" : ` ${args.count}`}`,
}));

import { EnvironmentContext } from "../../../environment-context";
import { useMcpStore } from "../../../stores/mcp";
import { useRemoteConnectionStore } from "../../../stores/remote-connection";
import { useSessionsStore } from "../../../stores/sessions";
import { McpPanel } from "./McpPanel";

beforeEach(() => {
	useSessionsStore.setState({ activeSessionId: "s", cwd: "/a" });
	useMcpStore.setState({ selectedInstanceId: undefined });
});

it.each([true, false])("SSH 回读真实配置，响应丢失前是否已写入：%s", async (written) => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const id = `mcp-unknown-${written}`;
	const ssh = { kind: "ssh", connectionId: id, environmentId: id } as const;
	const other = { kind: "ssh", connectionId: `${id}-other`, environmentId: "other" } as const;
	const host = document.createElement("div");
	const root = createRoot(host);
	const render = (environment: EnvironmentRef) =>
		root.render(
			<EnvironmentContext.Provider value={environment}>
				<McpPanel />
			</EnvironmentContext.Provider>,
		);
	const switchButton = () => host.querySelector<HTMLButtonElement>('[role="switch"]');
	const config = (enabled: boolean, restartRequired = false) => ({
		global: [
			{
				name: "same",
				source: "user",
				transport: { kind: "stdio", command: "node" },
				enabled,
				exposure: "direct",
				tools: [],
			},
		],
		project: [],
		errors: [],
		projectTrusted: false,
		globalPath: "/global",
		restartRequired,
	});
	const route = () => ({
		mcpConfigList: vi.fn().mockResolvedValue(config(true)),
		mcpConfigUpsert: vi.fn(),
		onMcpServersChanged: vi.fn(() => () => {}),
		mcpLogin: vi.fn(),
		mcpReconnect: vi.fn(),
	});
	const remote = route();
	const local = route();
	const secondRemote = route();
	routes.set(id, remote);
	routes.set(other.connectionId, secondRemote);
	routes.set("local", local);
	const setStatus = (state: "connected" | "disconnected", revision: number) => {
		useRemoteConnectionStore.setState({
			status: {
				state,
				revision,
				connections: {
					[id]: { state, revision, environment: ssh },
					[other.connectionId]: { state: "connected", revision, environment: other },
				},
			},
		});
	};
	const oldStatus = useRemoteConnectionStore.getState().status;
	let persisted = true;
	let online = true;
	remote.mcpConfigList.mockImplementation(async () => {
		if (!online) throw new Error("offline");
		return config(persisted, !persisted);
	});
	const lost = Promise.withResolvers<never>();
	remote.mcpConfigUpsert.mockReturnValue(lost.promise);
	try {
		setStatus("connected", 1);
		await act(async () => render(ssh));
		await act(async () => switchButton()?.click());
		expect(switchButton()?.getAttribute("aria-busy")).toBe("true");
		await act(async () => switchButton()?.click());
		expect(remote.mcpConfigUpsert).toHaveBeenCalledTimes(1);
		expect(remote.mcpConfigUpsert).toHaveBeenCalledWith({
			scope: "user",
			cwd: undefined,
			name: "same",
			enabled: false,
		});
		await act(async () => render(other));
		await act(async () => {
			persisted = !written;
			online = false;
			setStatus("disconnected", 2);
			lost.reject(new Error(REMOTE_OUTCOME_UNKNOWN));
		});
		expect(switchButton()?.getAttribute("aria-checked")).toBe("true");
		expect(host.textContent).not.toContain("settings.mcp.toggleUnknown");
		await act(async () => render(LOCAL_ENVIRONMENT));
		expect(switchButton()?.getAttribute("aria-checked")).toBe("true");
		await act(async () => render(ssh));
		expect(host.textContent).toContain("settings.mcp.toggleUnknown");
		expect(switchButton()?.getAttribute("aria-disabled")).toBe("true");
		await act(async () => {
			online = true;
			setStatus("connected", 3);
		});
		expect(switchButton()?.getAttribute("aria-checked")).toBe(String(!written));
		expect(host.textContent).not.toContain("settings.mcp.toggleUnknown");
		if (written) expect(host.textContent).toContain("settings.mcp.restartRequiredRemote");
		expect(remote.mcpConfigUpsert).toHaveBeenCalledTimes(1);
		expect(local.mcpConfigUpsert).not.toHaveBeenCalled();
		expect(secondRemote.mcpConfigUpsert).not.toHaveBeenCalled();
	} finally {
		await act(() => root.unmount());
		useRemoteConnectionStore.setState({ status: oldStatus });
		routes.clear();
		vi.unstubAllGlobals();
	}
});

async function openDetails(host: HTMLElement) {
	const button = [...host.querySelectorAll("button")].find(
		(item) => item.textContent === "settings.mcp.details",
	);
	if (!button) throw new Error("Missing details disclosure");
	await act(async () => button.click());
}

it("默认隐藏元数据，详情仍能查看路径、会话、工具与编辑字段", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useMcpStore.setState({ selectedInstanceId: undefined });
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "compact-server",
				source: "user",
				transport: { kind: "stdio", command: "/private/bin/mock-mcp", args: ["--flag"] },
				description: "hidden server description",
				enabled: true,
				exposure: "direct",
				tools: [],
			},
		],
		project: [
			{
				name: "project-demo",
				source: "project",
				transport: { kind: "url", url: "https://mock.invalid/mcp" },
				enabled: true,
				exposure: "deferred",
				tools: [],
			},
		],
		errors: [],
		projectTrusted: true,
		globalPath: "/global/mcp.json",
		projectPath: "/a/.pi/mcp.json",
		contextCwd: "/a",
		runtime: {
			epoch: "compact-metadata",
			revision: 1,
			instances: [
				{
					instanceId: "compact-instance",
					sessionId: "s",
					cwd: "/a",
					available: true,
					errors: [],
					servers: [
						{
							name: "compact-server",
							source: "/global/mcp.json",
							state: "connected",
							tools: [{ name: "mcp__compact_server__echo", readOnly: true }],
						},
					],
				},
			],
		},
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		for (const hidden of [
			"/private/bin/mock-mcp",
			"hidden server description",
			"https://mock.invalid/mcp",
			"/global/mcp.json",
			"/a/.pi/mcp.json",
			"settings.mcp.context",
			"settings.mcp.transportStdio",
			"settings.mcp.toolsReadOnly",
		])
			expect(host.textContent).not.toContain(hidden);
		expect(host.querySelector("select")).toBeNull();
		await openDetails(host);
		expect(host.textContent).toContain("/global/mcp.json");
		expect(host.textContent).toContain("/a/.pi/mcp.json");
		expect(host.querySelector("select")?.value).toBe("compact-instance");
		await openDetails(host);
		expect(host.querySelector("select")).toBeNull();
		expect(host.textContent).not.toContain("/global/mcp.json");
		await act(async () =>
			[...host.querySelectorAll("button")].find((button) => button.textContent === "compact-server")?.click(),
		);
		expect(host.querySelector<HTMLInputElement>("#mcp-command")?.value).toBe("/private/bin/mock-mcp");
		expect(host.querySelector<HTMLInputElement>("#mcp-args")?.value).toBe("--flag");
		expect(host.querySelector<HTMLInputElement>("#mcp-desc")?.value).toBe("hidden server description");
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "settings.mcp.back")
				?.click(),
		);
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "settings.mcp.toolsCount 1")
				?.click(),
		);
		expect(host.textContent).toContain("mcp__compact_server__echo");
		expect(host.textContent).toContain("settings.mcp.toolReadOnly");
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("未确定操作实例时才提示选择，也能在详细信息中改选", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useMcpStore.setState({ selectedInstanceId: undefined });
	fixture.api.mcpReconnect.mockResolvedValue(undefined);
	const instances: McpRuntimeInventory["instances"] = ["first", "second"].map((id) => ({
		instanceId: id,
		sessionId: `other-${id}`,
		cwd: "/a",
		available: true,
		errors: [],
		servers: [{ name: "compact-server", source: "/global", state: "connected", tools: [] }],
	}));
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "compact-server",
				source: "user",
				transport: { kind: "unknown" },
				enabled: true,
				exposure: "direct",
				tools: [],
			},
		],
		project: [],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
		runtime: { epoch: "compact-selection", revision: 1, instances },
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	const choose = async (value: string) => {
		const picker = host.querySelector("select");
		if (!picker) throw new Error("Missing instance picker");
		await act(async () => {
			picker.value = value;
			picker.dispatchEvent(new Event("change", { bubbles: true }));
		});
	};
	try {
		await act(async () => root.render(<McpPanel />));
		expect(host.querySelector("select")?.value).toBe("");
		expect(host.textContent).not.toContain("settings.mcp.context");
		await choose("second");
		expect(host.querySelector("select")).toBeNull();
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "settings.mcp.reconnect")
				?.click(),
		);
		expect(fixture.api.mcpReconnect).toHaveBeenLastCalledWith({
			instanceId: "second",
			name: "compact-server",
		});
		await openDetails(host);
		await choose("first");
		expect(host.querySelector("select")?.value).toBe("first");
		await openDetails(host);
		expect(host.querySelector("select")).toBeNull();
		await act(async () =>
			useMcpStore.getState().applyServersChanged({
				epoch: "compact-selection",
				revision: 2,
				instances: instances.filter((item) => item.instanceId === "second"),
			}),
		);
		expect(host.querySelector("select")?.value).toBe("");
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("保存启用后重开仍提示重启，实时停用不能重连或再次启用", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const server = {
		name: "disabled-server",
		source: "user",
		transport: { kind: "unknown" },
		enabled: false,
		exposure: "deferred",
		tools: [],
	};
	const runtime = {
		epoch: "disabled",
		revision: 1,
		instances: [
			{
				instanceId: "i-disabled",
				sessionId: "s",
				cwd: "/a",
				available: true,
				errors: [],
				servers: [{ name: server.name, source: "/global", state: "disabled", tools: [] }],
			},
		],
	};
	const base = {
		global: [server],
		project: [],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
		runtime,
	};
	const saved = { ...base, restartRequired: true, global: [{ ...server, enabled: true }] };
	fixture.api.mcpConfigList.mockResolvedValue(base);
	fixture.api.mcpConfigUpsert.mockResolvedValue({ config: saved });
	fixture.api.onMcpServersChanged.mockReturnValue(() => {});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
		expect(toggle?.getAttribute("aria-label")).toBe("settings.mcp.toggleGlobal");
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		await act(async () => toggle?.click());
		expect(host.querySelector('[role="switch"]')).toBe(toggle);
		expect(toggle?.getAttribute("aria-checked")).toBe("true");
		expect(fixture.api.mcpConfigUpsert).toHaveBeenLastCalledWith({
			scope: "user",
			cwd: "/a",
			name: server.name,
			enabled: true,
		});
		expect(host.textContent).toContain("settings.mcp.restartRequired");
		expect(host.textContent?.match(/settings\.mcp\.waitingForRestart/g)).toHaveLength(1);
		expect(host.textContent).not.toContain("settings.mcp.enable");
		expect(
			[...host.querySelectorAll("button")].find((b) => b.textContent === "settings.mcp.reconnect")?.disabled,
		).toBe(true);
		await act(() => root.unmount());
		fixture.api.mcpConfigList.mockResolvedValue(saved);
		const reopened = createRoot(host);
		await act(async () => reopened.render(<McpPanel />));
		expect(host.textContent).toContain("settings.mcp.restartRequired");
		await act(() => reopened.unmount());
		fixture.api.mcpConfigList.mockResolvedValue({ ...base, restartRequired: false });
		await act(async () => useMcpStore.getState().load("/a", "s"));
		expect(useMcpStore.getState().restartRequired).toBe(false);
	} finally {
		vi.unstubAllGlobals();
	}
});

it("保存停用配置后，当前仍连接的服务器依然可以重连", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useMcpStore.setState({ selectedInstanceId: undefined });
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "still-connected",
				source: "user",
				transport: { kind: "unknown" },
				enabled: false,
				exposure: "direct",
				tools: [],
			},
		],
		project: [],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
		restartRequired: true,
		runtime: {
			epoch: "disabled-config-live-connection",
			revision: 1,
			instances: [
				{
					instanceId: "disable-pending",
					sessionId: "s",
					cwd: "/a",
					available: true,
					errors: [],
					servers: [{ name: "still-connected", source: "/global", state: "connected", tools: [] }],
				},
			],
		},
	});
	fixture.api.mcpReconnect.mockResolvedValue(undefined);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		const reconnect = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "settings.mcp.reconnect",
		);
		expect(reconnect).toBeDefined();
		expect(reconnect?.disabled).toBe(false);
		await act(async () => reconnect?.click());
		expect(fixture.api.mcpReconnect).toHaveBeenLastCalledWith({
			instanceId: "disable-pending",
			name: "still-connected",
		});
		expect(host.textContent).toContain("settings.mcp.restartRequired");
		expect(host.textContent).toContain("settings.mcp.waitingForRestart");
		const toggle = host.querySelector<HTMLButtonElement>('[role="switch"]');
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		fixture.api.mcpConfigUpsert.mockRejectedValueOnce(new Error("validation rejected"));
		await act(async () => toggle?.click());
		expect(toggle?.getAttribute("aria-checked")).toBe("false");
		expect(host.textContent).toContain("settings.mcp.toggleFailed");
		expect(host.textContent).not.toContain("settings.mcp.toggleUnknown");
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("既有全局连接仍可用时，也展示新保存的项目覆盖与待生效状态", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const entry = {
		name: "shared",
		transport: { kind: "stdio", command: "fixture" },
		exposure: "direct",
		tools: [],
	};
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [{ ...entry, source: "user", enabled: true }],
		project: [{ ...entry, source: "project", overridesGlobal: true, enabled: false }],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		projectPath: "/a/.pi/mcp.json",
		contextCwd: "/a",
		restartRequired: true,
		runtime: {
			epoch: "pending-override",
			revision: 1,
			instances: [
				{
					instanceId: "original",
					sessionId: "s",
					cwd: "/a",
					available: true,
					errors: [],
					servers: [{ name: "shared", source: "/global", state: "connected", tools: [] }],
				},
			],
		},
	});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		const [global, project] = host.querySelectorAll<HTMLElement>('[class~="group/row"]');
		if (!global || !project) throw new Error("Missing pending override rows");
		expect(global.textContent).toContain("settings.mcp.state.overridden");
		expect(global.textContent).toContain("settings.mcp.reconnect");
		expect(project.textContent).toContain("settings.mcp.waitingForRestart");
		expect(project.textContent).not.toContain("settings.mcp.reconnect");
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("同名覆盖配置只在实际生效行显示重连加载和错误", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useMcpStore.setState({ selectedInstanceId: undefined });
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "same-name",
				source: "user",
				transport: { kind: "unknown" },
				enabled: true,
				exposure: "direct",
				tools: [],
			},
		],
		project: [
			{
				name: "same-name",
				source: "project",
				transport: { kind: "unknown" },
				enabled: true,
				exposure: "direct",
				tools: [],
			},
		],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		projectPath: "/a/.pi/mcp.json",
		contextCwd: "/a",
		runtime: {
			epoch: "overridden-row-actions",
			revision: 1,
			instances: [
				{
					instanceId: "override-owner",
					sessionId: "s",
					cwd: "/a",
					available: true,
					errors: [],
					servers: [
						{
							name: "same-name",
							source: "/global",
							override: "/a/.pi/mcp.json",
							state: "connected",
							tools: [],
						},
					],
				},
			],
		},
	});
	let rejectPending: (error: Error) => void = () => {};
	fixture.api.mcpReconnect.mockReturnValueOnce(
		new Promise<void>((_, reject) => {
			rejectPending = reject;
		}),
	);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		const rows = host.querySelectorAll<HTMLElement>('[class~="group/row"]');
		const globalRow = rows[0];
		const projectRow = rows[1];
		if (!globalRow || !projectRow) throw new Error("Missing overridden server rows");
		const button = [...projectRow.querySelectorAll("button")].find(
			(item) => item.textContent === "settings.mcp.reconnect",
		);
		await act(async () => button?.click());
		expect(fixture.api.mcpReconnect).toHaveBeenLastCalledWith({
			instanceId: "override-owner",
			name: "same-name",
		});
		expect(projectRow.textContent).toContain("settings.mcp.reconnecting");
		expect(globalRow.textContent).not.toContain("settings.mcp.reconnecting");
		await act(async () => rejectPending(new Error("project-row-only-error")));
		expect(projectRow.textContent).toContain("project-row-only-error");
		expect(globalRow.textContent).not.toContain("project-row-only-error");
	} finally {
		await act(async () => rejectPending(new Error("fixture cleanup")));
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("手写的不支持配置仍展示服务器及 SDK 诊断", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "legacy",
				source: "user",
				transport: { kind: "stdio", command: "node" },
				enabled: true,
				exposure: "codemode",
				tools: [],
			},
		],
		project: [],
		errors: ['global: server "legacy": exposure must be one of "codemode", "deferred", "direct", "hidden"'],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
	});
	fixture.api.onMcpServersChanged.mockReturnValue(() => {});
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		expect(host.textContent).toContain("legacy");
		expect(host.textContent).toContain('server "legacy": exposure must be one of');
	} finally {
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});

it("真实面板接收事件后清空错误及工具，并显示零工具已连接", async () => {
	useMcpStore.setState({ selectedInstanceId: undefined });
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	const instance = {
		instanceId: "i",
		sessionId: "s",
		cwd: "/a",
		available: true,
		errors: [],
		servers: [
			{
				name: "my-server",
				source: "/global",
				state: "failed" as const,
				tools: [{ name: "mcp__my_server__tool" }],
				error: "old error",
			},
		],
	};
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "my-server",
				source: "user",
				transport: { kind: "unknown" },
				enabled: true,
				exposure: "deferred",
				tools: [],
			},
		],
		project: [],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
		runtime: { epoch: "e", revision: 1, instances: [instance] },
	});
	fixture.api.onMcpServersChanged.mockImplementation((callback) => {
		fixture.callback = callback;
		return () => {};
	});
	const host = document.createElement("div");
	document.body.append(host);
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		expect(host.textContent).toContain("settings.mcp.state.failed");
		expect(host.textContent).toContain("settings.mcp.toolsCount 1");
		await act(async () =>
			fixture.callback?.({
				epoch: "e",
				revision: 2,
				instances: [
					{
						...instance,
						servers: [{ ...instance.servers[0]!, state: "connected", tools: [], error: undefined }],
					},
				],
			}),
		);
		expect(host.textContent).toContain("settings.mcp.connectedZero");
		expect(host.textContent).not.toContain("settings.mcp.state.failed");
		expect(host.textContent).not.toContain("settings.mcp.toolsCount 1");
		await act(async () =>
			fixture.callback?.({
				epoch: "e",
				revision: 3,
				instances: [
					{
						...instance,
						servers: [{ name: "my-server", source: "/global", state: "needs-auth", tools: [] }],
					},
				],
			}),
		);
		let rejectReconnect!: (error: Error) => void;
		fixture.api.mcpReconnect.mockReturnValueOnce(
			new Promise<void>((_, reject) => {
				rejectReconnect = reject;
			}),
		);
		const reconnect = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "settings.mcp.reconnect",
		);
		expect(reconnect?.disabled).toBe(false);
		await act(async () => reconnect?.click());
		expect(fixture.api.mcpReconnect).toHaveBeenCalledWith({ instanceId: "i", name: "my-server" });
		expect(reconnect?.disabled).toBe(true);
		await act(async () => rejectReconnect(new Error("reconnect failed")));
		expect(host.textContent).toContain("reconnect failed");
		expect(reconnect?.disabled).toBe(false);
		const login = [...host.querySelectorAll("button")].find(
			(button) => button.textContent === "settings.mcp.login",
		);
		expect(login).toBeDefined();
		await act(async () => login?.click());
		expect(fixture.api.mcpLogin).toHaveBeenCalledWith({ instanceId: "i", name: "my-server" });
		fixture.api.mcpLogin.mockRejectedValueOnce(new Error("login failed"));
		await act(async () =>
			[...host.querySelectorAll("button")]
				.find((button) => button.textContent === "settings.mcp.login")
				?.click(),
		);
		expect(host.textContent).toContain("login failed");
		expect(host.textContent).toContain("settings.mcp.login");
	} finally {
		await act(() => root.unmount());
		host.remove();
		vi.unstubAllGlobals();
	}
});

it("切换实例后旧重连的加载和错误不落到新实例", async () => {
	vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
	useMcpStore.setState({ selectedInstanceId: undefined });
	const instances: McpRuntimeInventory["instances"] = ["first", "second"].map((id, index) => ({
		instanceId: id,
		sessionId: index === 0 ? "s" : "other-session",
		cwd: "/a",
		available: true,
		errors: [],
		servers: [{ name: "same-server", source: "/global", state: "connected", tools: [] }],
	}));
	fixture.api.mcpConfigList.mockResolvedValue({
		global: [
			{
				name: "same-server",
				source: "user",
				transport: { kind: "unknown" },
				enabled: true,
				exposure: "direct",
				tools: [],
			},
		],
		project: [],
		errors: [],
		projectTrusted: true,
		globalPath: "/global",
		contextCwd: "/a",
		runtime: { epoch: "row-reconnect-switch", revision: 1, instances },
	});
	let rejectPending: (error: Error) => void = () => {};
	fixture.api.mcpReconnect.mockClear();
	fixture.api.mcpReconnect.mockReturnValueOnce(
		new Promise<void>((_, reject) => {
			rejectPending = reject;
		}),
	);
	const host = document.createElement("div");
	const root = createRoot(host);
	try {
		await act(async () => root.render(<McpPanel />));
		const button = () =>
			[...host.querySelectorAll("button")].find((item) => item.textContent === "settings.mcp.reconnect");
		await act(async () => button()?.click());
		expect(fixture.api.mcpReconnect).toHaveBeenLastCalledWith({ instanceId: "first", name: "same-server" });
		await openDetails(host);
		const selection = host.querySelector("select");
		if (!selection) throw new Error("Missing instance picker");
		await act(async () => {
			selection.value = "second";
			selection.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(button()?.disabled).toBe(false);
		await act(async () => {
			selection.value = "first";
			selection.dispatchEvent(new Event("change", { bubbles: true }));
		});
		const pendingButton = [...host.querySelectorAll("button")].find(
			(item) => item.textContent === "settings.mcp.reconnecting",
		);
		expect(pendingButton?.disabled).toBe(true);
		await act(async () => pendingButton?.click());
		expect(fixture.api.mcpReconnect).toHaveBeenCalledTimes(1);
		await act(async () => rejectPending(new Error("old-instance-error")));
		expect(host.textContent).toContain("old-instance-error");
		await act(async () => {
			selection.value = "second";
			selection.dispatchEvent(new Event("change", { bubbles: true }));
		});
		expect(host.textContent).not.toContain("old-instance-error");
		expect(button()?.disabled).toBe(false);
	} finally {
		await act(async () => rejectPending(new Error("fixture cleanup")));
		await act(() => root.unmount());
		vi.unstubAllGlobals();
	}
});
