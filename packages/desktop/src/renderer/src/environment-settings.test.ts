import {
	type AvailableModel,
	type EnvironmentRef,
	environmentEntityKey,
	environmentKey,
	LOCAL_ENVIRONMENT,
} from "@percho/shared";
import { describe, expect, it, vi } from "vitest";

const fixture = vi.hoisted(() => {
	const api = () => ({
		listModels: vi.fn(async (): Promise<AvailableModel[]> => []),
		setChannelWatchEnabled: vi.fn(async (_args: unknown) => {}),
		mcpConfigList: vi.fn(async (_args: unknown) => ({ global: [], project: [] })),
		getPackageInventory: vi.fn(async () => ({ packages: [] })),
		listGitBranches: vi.fn(async (_args: unknown) => ({ current: "main", branches: ["main"] })),
	});
	const remote = api();
	const local = {
		...api(),
		forEnvironment: vi.fn((environment: { kind: string }) => (environment.kind === "local" ? local : remote)),
	};
	return { local, remote };
});
vi.mock("./api", () => ({ getPi: () => fixture.local }));

import { getExecutionApi } from "./environment-api";
import { getCatalogStore } from "./stores/catalog";
import { getMcpStore } from "./stores/mcp";
import { selectEnvironmentModels, useSessionsStore } from "./stores/sessions";
import { getSettingsStore } from "./stores/settings";

const remote: EnvironmentRef = { kind: "ssh", connectionId: "company", environmentId: "data" };
const key = (id: string) => environmentEntityKey(remote, id);

describe("settings operation ownership", () => {
	it("late remote failure rolls back only its own settings after switching to a local project", async () => {
		const remoteStore = getSettingsStore(remote);
		const localStore = getSettingsStore(LOCAL_ENVIRONMENT);
		remoteStore.setState({ channelWatchEnabled: true, error: null });
		localStore.setState({ channelWatchEnabled: true, error: null });
		let fail!: (error: Error) => void;
		fixture.remote.setChannelWatchEnabled.mockImplementationOnce(
			() =>
				new Promise((_resolve, reject) => {
					fail = reject;
				}),
		);
		const pending = remoteStore.getState().setChannelWatchEnabled(false);
		useSessionsStore.setState({ activeSessionId: null, newSessionDraft: null, cwd: "/same" });
		await localStore.getState().setChannelWatchEnabled(false);
		fail(new Error("remote disk read-only"));
		await pending;
		expect(fixture.remote.setChannelWatchEnabled).toHaveBeenCalledWith({ enabled: false });
		expect(remoteStore.getState().channelWatchEnabled).toBe(true);
		expect(localStore.getState().channelWatchEnabled).toBe(false);
		expect(localStore.getState().error).toBeNull();
	});
	it("MCP, package catalog and Git use the captured environment and unwrap only the owned directory", async () => {
		await getMcpStore(remote).getState().load(key("/same"));
		getCatalogStore(remote).setState({ selectedProjectPath: key("/same") });
		await getCatalogStore(remote).getState().refreshInventory();
		const git = getExecutionApi(key("/same"));
		useSessionsStore.setState({ cwd: "/elsewhere" });
		await git.listGitBranches({ cwd: key("/same") });
		expect(fixture.remote.mcpConfigList).toHaveBeenCalledWith({ cwd: "/same" });
		expect(fixture.remote.getPackageInventory).toHaveBeenCalledOnce();
		expect(fixture.remote.getPackageInventory).toHaveBeenCalledWith({ projectPath: "/same" });
		expect(fixture.remote.listGitBranches).toHaveBeenCalledWith({ cwd: "/same" });
		expect(fixture.local.mcpConfigList).not.toHaveBeenCalled();
		expect(fixture.local.getPackageInventory).not.toHaveBeenCalled();
		expect(fixture.local.listGitBranches).not.toHaveBeenCalled();
	});
});

it("a late remote model catalog is cached for its owner without replacing the local picker", async () => {
	const model: AvailableModel = {
		provider: "local",
		providerName: "Local",
		id: "local",
		label: "Local",
		authed: true,
	};
	useSessionsStore.setState({ activeSessionId: key("remote-session") });
	let complete!: (models: AvailableModel[]) => void;
	fixture.remote.listModels.mockImplementationOnce(
		() =>
			new Promise((resolve) => {
				complete = resolve;
			}),
	);
	const pending = useSessionsStore.getState().loadModels(remote);
	useSessionsStore.setState({
		activeSessionId: null,
		newSessionDraft: null,
		modelsByEnvironment: { [environmentKey(LOCAL_ENVIRONMENT)]: [model] },
	});
	complete([]);
	await pending;
	expect(selectEnvironmentModels(useSessionsStore.getState())).toEqual([model]);
	expect(selectEnvironmentModels(useSessionsStore.getState(), remote)).toEqual([]);
	expect(fixture.local.listModels).not.toHaveBeenCalled();
});
