import { beforeEach, describe, expect, it, vi } from "vitest";

/** window.pi 的 mock：settings store 经 getPi() 访问，测试环境无 preload 注入 */
const piMock = vi.hoisted(() => ({
	// refresh() 会并行拉多个本地配置，无关成员给最小 stub
	getPermissionConfig: vi.fn(() => Promise.resolve({ enabled: true })),
	getChannelWatchConfig: vi.fn(() => Promise.resolve({ enabled: true })),
	getCodemodeConfig: vi.fn(() => Promise.resolve({ enabled: true, only: false })),
	setCodemodeOnly: vi.fn(() => Promise.resolve()),
	setCodemodeEnabled: vi.fn(() => Promise.resolve()),
	setChannelWatchEnabled: vi.fn(() => Promise.resolve()),
	lanGetStatus: vi.fn(() => Promise.resolve(null)),
	listProviders: vi.fn(() => Promise.resolve([])),
	listModels: vi.fn(() => Promise.resolve([])),
	getModelDiagnostics: vi.fn(async (): Promise<string | null> => null),
	getModelPrefs: vi.fn(() => Promise.resolve({ hiddenModels: {}, subagentModels: {} })),
	listSubagents: vi.fn(() => Promise.resolve([])),
	loadUiState: vi.fn(async () => null),
	getLoadedResources: vi.fn(async () => ({
		skills: [],
		skillDiagnostics: [],
		extensions: [],
		extensionErrors: [],
	})),
}));
vi.mock("../api", () => ({
	getPi: () =>
		Object.assign(piMock, {
			forEnvironment: (environment: { kind: string }) => {
				if (environment.kind !== "local") throw new Error("Unexpected remote fixture");
				return piMock;
			},
		}),
}));

import { beginSessionBaseline, finishSessionBaseline } from "./session-event-boundary";
import { useSessionsStore } from "./sessions";
import { useSettingsStore } from "./settings";

it("迟到的目录告警不覆盖重新打开的会话基线", async () => {
	const original = {
		sessionId: "diagnostic-session",
		cwd: "/project",
		active: true,
		messageCount: 0,
		createdAt: 1,
		modelDiagnostic: "old warning",
	};
	useSessionsStore.setState({ sessions: [original] });
	const token = beginSessionBaseline(original.sessionId);
	finishSessionBaseline(original.sessionId, token, 0, () => {});
	let finish!: (diagnostic: string | null) => void;
	piMock.getModelDiagnostics.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const pending = useSettingsStore.getState().refresh();
	await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
	// 模型选择器已重新校验配置，随后重开会话取得更新的基线。
	const reopenedToken = beginSessionBaseline(original.sessionId);
	finishSessionBaseline(original.sessionId, reopenedToken, 0, () => {
		useSessionsStore.setState({ sessions: [{ ...original, modelDiagnostic: null }] });
	});
	finish("old warning");
	await pending;
	expect(useSessionsStore.getState().sessions[0]?.modelDiagnostic).toBeNull();
});

it("本地目录先发布不会阻止较新联网结果清除会话告警", async () => {
	useSessionsStore.setState({
		sessions: [
			{ sessionId: "diagnostic-concurrent", cwd: "/project", active: true, messageCount: 0, createdAt: 1 },
		],
	});
	const finishes: Array<(diagnostic: string | null) => void> = [];
	piMock.getModelDiagnostics.mockImplementationOnce(() => new Promise((resolve) => finishes.push(resolve)));
	piMock.getModelDiagnostics.mockImplementationOnce(() => new Promise((resolve) => finishes.push(resolve)));
	const local = useSettingsStore.getState().refresh();
	await vi.waitFor(() => expect(finishes).toHaveLength(1));
	const network = useSettingsStore.getState().refreshProvidersFromNetwork();
	await vi.waitFor(() => expect(finishes).toHaveLength(2));
	finishes[0]?.("old warning");
	await local;
	expect(useSessionsStore.getState().sessions[0]?.modelDiagnostic).toBe("old warning");
	finishes[1]?.(null);
	await network;
	expect(useSessionsStore.getState().sessions[0]?.modelDiagnostic).toBeNull();
});

function resetStore() {
	useSettingsStore.setState({
		channelWatchEnabled: null,
		codemodeEnabled: null,
		codemodeOnly: null,
		codemodeSaving: false,
		error: null,
		loading: false,
	});
}

beforeEach(() => {
	vi.clearAllMocks();
	resetStore();
});

it("does not refresh another project's resources when a package mutation finishes after switching", async () => {
	useSessionsStore.setState({ activeSessionId: "project-a" });
	let finish!: (value: never[]) => void;
	piMock.listProviders.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				finish = resolve;
			}),
	);
	const pending = useSettingsStore.getState().refreshAfterMutation("packages", "project-a");
	await vi.waitFor(() => expect(finish).toBeTypeOf("function"));
	useSessionsStore.setState({ activeSessionId: "project-b" });
	finish([]);
	await pending;
	expect(piMock.getLoadedResources).not.toHaveBeenCalled();
});

describe("settings store：channelWatchEnabled（乐观更新 + 失败回滚）", () => {
	it("独立加载：getChannelWatchConfig 结果进 store", async () => {
		piMock.getChannelWatchConfig.mockResolvedValue({ enabled: true });
		await useSettingsStore.getState().refresh();
		expect(useSettingsStore.getState().channelWatchEnabled).toBe(true);
	});

	it("加载失败不置值（保持 null，静默）", async () => {
		piMock.getChannelWatchConfig.mockRejectedValue(new Error("boom"));
		await useSettingsStore.getState().refresh();
		expect(useSettingsStore.getState().channelWatchEnabled).toBeNull();
	});

	it("切换成功：乐观更新生效", async () => {
		useSettingsStore.setState({ channelWatchEnabled: false });
		await useSettingsStore.getState().setChannelWatchEnabled(true);
		expect(piMock.setChannelWatchEnabled).toHaveBeenCalledWith({ enabled: true });
		expect(useSettingsStore.getState().channelWatchEnabled).toBe(true);
		expect(useSettingsStore.getState().error).toBeNull();
	});

	it("切换失败：回滚上一状态并记录错误", async () => {
		useSettingsStore.setState({ channelWatchEnabled: true });
		piMock.setChannelWatchEnabled.mockRejectedValue(new Error("disk full"));
		await useSettingsStore.getState().setChannelWatchEnabled(false);
		expect(useSettingsStore.getState().channelWatchEnabled).toBe(true);
		expect(useSettingsStore.getState().error).toBe("disk full");
	});
});

describe("Code Mode 设置", () => {
	it("通用设置加载默认开启状态", async () => {
		await useSettingsStore.getState().refresh();
		expect(useSettingsStore.getState().codemodeEnabled).toBe(true);
		expect(useSettingsStore.getState().codemodeOnly).toBe(false);
	});

	it("保存成功才发布新状态；失败保留原值", async () => {
		useSettingsStore.setState({ codemodeEnabled: true });
		await useSettingsStore.getState().setCodemodeEnabled(false);
		expect(piMock.setCodemodeEnabled).toHaveBeenCalledWith({ enabled: false });
		expect(useSettingsStore.getState().codemodeEnabled).toBe(false);
		piMock.setCodemodeEnabled.mockRejectedValueOnce(new Error("disk full"));
		await useSettingsStore.getState().setCodemodeEnabled(true);
		expect(useSettingsStore.getState().codemodeEnabled).toBe(false);
		expect(useSettingsStore.getState().codemodeSaving).toBe(false);
		expect(useSettingsStore.getState().error).toBe("disk full");
	});

	it("保存之后到达的旧读取不能覆盖开关", async () => {
		let finish!: (config: { enabled: boolean; only: boolean }) => void;
		piMock.getCodemodeConfig.mockImplementationOnce(
			() =>
				new Promise((resolve) => {
					finish = resolve;
				}),
		);
		await useSettingsStore.getState().refresh();
		await useSettingsStore.getState().setCodemodeEnabled(false);
		finish({ enabled: true, only: false });
		await Promise.resolve();
		expect(useSettingsStore.getState().codemodeEnabled).toBe(false);
	});
	it("独占模式保存成功后发布，失败保留原值", async () => {
		useSettingsStore.setState({ codemodeEnabled: true, codemodeOnly: false });
		await useSettingsStore.getState().setCodemodeOnly(true);
		expect(piMock.setCodemodeOnly).toHaveBeenCalledWith({ only: true });
		expect(useSettingsStore.getState().codemodeOnly).toBe(true);
		piMock.setCodemodeOnly.mockRejectedValueOnce(new Error("disk full"));
		await useSettingsStore.getState().setCodemodeOnly(false);
		expect(useSettingsStore.getState().codemodeOnly).toBe(true);
		expect(useSettingsStore.getState().error).toBe("disk full");
		expect(useSettingsStore.getState().codemodeSaving).toBe(false);
	});
});
