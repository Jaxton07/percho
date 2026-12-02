import type { ConfiguredPackageInfo, EnvironmentRef, PackageUpdateResult } from "@percho/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { packageUpdateKey } from "../lib/package-updates";

const fixture = vi.hoisted(() => ({
	api: {
		updatePackage: vi.fn(),
		listConfiguredPackages: vi.fn(),
		checkPackageUpdates: vi.fn(),
		removePackage: vi.fn(),
	},
	refresh: vi.fn(),
	getApi: vi.fn(),
}));
vi.mock("../environment-api", () => ({ getExecutionApi: fixture.getApi }));
vi.mock("./settings", () => ({
	getSettingsStore: () => ({ getState: () => ({ refreshAfterMutation: fixture.refresh }) }),
}));

const user = { source: "npm:demo", scope: "user" as const, targetVersion: "2.0.0" };
const updated: PackageUpdateResult = {
	status: "updated",
	from: "1.0.0",
	to: "2.0.0",
	reload: { reloaded: 1, busy: 0, failed: 0 },
};
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
let store: ReturnType<typeof import("./catalog").getCatalogStore>;
beforeEach(async () => {
	vi.resetModules();
	vi.resetAllMocks();
	fixture.getApi.mockReturnValue(fixture.api);
	fixture.api.updatePackage.mockResolvedValue(updated);
	fixture.api.listConfiguredPackages.mockResolvedValue([
		{ source: user.source, scope: user.scope, installedVersion: "2.0.0" },
	] satisfies ConfiguredPackageInfo[]);
	fixture.refresh.mockResolvedValue(undefined);
	store = (await import("./catalog")).getCatalogStore();
});
afterEach(() => vi.unstubAllGlobals());

it("updates the displayed target once and publishes the actual installation with its outcome", async () => {
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const key = packageUpdateKey(user, null);
	const pending = store.getState().updateConfiguredPackage(user.source, user.scope, user.targetVersion);
	expect(store.getState().packageUpdateStates[key]).toEqual({ status: "updating" });
	await store.getState().updateConfiguredPackage(user.source, user.scope, "3.0.0");
	expect(fixture.api.updatePackage).toHaveBeenCalledExactlyOnceWith(user);
	response.resolve(updated);
	await pending;
	expect(store.getState().packageUpdateStates[key]).toEqual({ status: "finished", result: updated });
	expect(store.getState().configuredPackages?.[0]?.installedVersion).toBe("2.0.0");
});

it("keeps project update results with the captured session after changing the displayed project", async () => {
	store.setState({ configuredSessionId: "project-a" });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const pending = store.getState().updateConfiguredPackage("npm:demo", "project", "2.0.0");
	store.setState({ configuredSessionId: "project-b", configuredPackages: [] });
	response.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage).toHaveBeenCalledWith({
		...user,
		scope: "project",
		sessionId: "project-a",
	});
	expect(store.getState().packageUpdateStates['["project-a","project:npm:demo"]']).toEqual({
		status: "finished",
		result: updated,
	});
	expect(store.getState().packageUpdateStates['["project-b","project:npm:demo"]']).toBeUndefined();
	expect(store.getState().configuredPackages).toEqual([]);
	expect(fixture.refresh).not.toHaveBeenCalled();
});

it("updates each installation once in order using the clicked version snapshot", async () => {
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise).mockResolvedValue(updated);
	const second = { ...user, source: "npm:other" };
	const pending = store.getState().updatePackages([user, { ...user }, second]);
	expect(fixture.api.updatePackage).toHaveBeenCalledTimes(1);
	expect(store.getState().packageUpdateStates["user:npm:other"]).toEqual({ status: "waiting" });
	second.targetVersion = "3.0.0";
	await store.getState().updatePackages([user]);
	first.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage.mock.calls.map(([args]) => args)).toEqual([
		user,
		{ ...user, source: "npm:other" },
	]);
	expect(store.getState().packageUpdateStates["user:npm:other"]).toEqual({
		status: "finished",
		result: updated,
	});
	expect(fixture.api.listConfiguredPackages).toHaveBeenCalledOnce();
	expect(store.getState().updatingBatch).toBe(false);
});

it.each(["before-install", "context", "install", "verify"] as const)(
	"continues only a confirmed pre-install failure, not %s failures",
	async (stage) => {
		fixture.api.updatePackage.mockResolvedValueOnce({ status: "failed", stage, error: "fixture failure" });
		await store.getState().updatePackages([user, { ...user, source: "npm:other" }]);
		expect(fixture.api.updatePackage).toHaveBeenCalledTimes(stage === "before-install" ? 2 : 1);
		if (stage !== "before-install") {
			expect(store.getState().packageUpdateStates["user:npm:other"]).toEqual({
				status: "not-run",
				reason: "failed",
			});
		}
		expect(store.getState().updatingBatch).toBe(false);
		expect(fixture.api.listConfiguredPackages).toHaveBeenCalledTimes(stage === "context" ? 0 : 1);
	},
);

it("preserves an installed result with reload warnings and continues the batch", async () => {
	const warning = { ...updated, reload: { reloaded: 0, busy: 1, failed: 1 } };
	fixture.api.updatePackage.mockResolvedValueOnce(warning);
	await store.getState().updatePackages([user, { ...user, source: "npm:other" }]);
	expect(fixture.api.updatePackage).toHaveBeenCalledTimes(2);
	expect(store.getState().packageUpdateStates["user:npm:demo"]).toEqual({
		status: "finished",
		result: warning,
	});
});

it("stops an unknown outcome without replaying it or submitting the remaining package", async () => {
	fixture.api.updatePackage.mockRejectedValueOnce(new Error("operation outcome may be unknown"));
	await store.getState().updatePackages([user, { ...user, source: "npm:other" }]);
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(store.getState().packageUpdateStates["user:npm:demo"]).toEqual({
		status: "unknown",
		error: "operation outcome may be unknown",
	});
	expect(store.getState().packageUpdateStates["user:npm:other"]).toEqual({
		status: "not-run",
		reason: "interrupted",
	});
});

it("keeps remaining project updates bound to the original context after switching projects", async () => {
	store.setState({ configuredSessionId: "a" });
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = store.getState().updatePackages([
		{ ...user, scope: "project" },
		{ ...user, source: "npm:other", scope: "project" },
	]);
	store.setState({ configuredSessionId: "b", configuredPackages: [] });
	first.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage.mock.calls.map(([args]) => args.sessionId)).toEqual(["a", "a"]);
	expect(store.getState().configuredPackages).toEqual([]);
	expect(fixture.api.listConfiguredPackages).not.toHaveBeenCalled();
});

it("does not resume a batch after disconnect and reconnect to the same remote identity", async () => {
	const { registerEnvironment } = await import("../environment-registry");
	const environment: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "agent" };
	const disconnect = registerEnvironment(environment);
	const remoteStore = (await import("./catalog")).getCatalogStore(environment);
	const { useRemoteConnectionStore } = await import("./remote-connection");
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1 },
	});
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = remoteStore.getState().updatePackages([user, { ...user, source: "npm:other" }]);
	disconnect();
	const disconnectAgain = registerEnvironment(environment);
	try {
		first.resolve(updated);
		await pending;
		expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
		expect(fixture.api.listConfiguredPackages).not.toHaveBeenCalled();
		expect(fixture.refresh).not.toHaveBeenCalled();
		expect(remoteStore.getState().packageUpdateStates["user:npm:other"]).toEqual({
			status: "not-run",
			reason: "interrupted",
		});
	} finally {
		disconnectAgain();
	}
});

it("stops when the transport generation changes even if the environment remains registered", async () => {
	const { registerEnvironment } = await import("../environment-registry");
	const environment: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "agent" };
	const disconnect = registerEnvironment(environment);
	const { useRemoteConnectionStore } = await import("./remote-connection");
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1 },
	});
	const remoteStore = (await import("./catalog")).getCatalogStore(environment);
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = remoteStore.getState().updatePackages([user, { ...user, source: "npm:other" }]);
	useRemoteConnectionStore.setState({
		status: { revision: 3, state: "connected", environment, generation: 2 },
	});
	try {
		first.resolve(updated);
		await pending;
		expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
		expect(fixture.api.listConfiguredPackages).not.toHaveBeenCalled();
		expect(remoteStore.getState().packageUpdateStates["user:npm:other"]).toEqual({
			status: "not-run",
			reason: "interrupted",
		});
	} finally {
		disconnect();
	}
});

it.each(["single", "batch"] as const)(
	"checks an unknown remote outcome before allowing %s retry",
	async (mode) => {
		const { registerEnvironment } = await import("../environment-registry");
		const environment: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "agent" };
		const disconnect = registerEnvironment(environment);
		const { useRemoteConnectionStore } = await import("./remote-connection");
		const operation = {
			environment,
			id: "unknown-operation",
			operation: { instanceId: "runtime", epoch: 1, sequence: 2 },
			createdAt: 1,
			receipt: { state: "pending" as const },
		};
		useRemoteConnectionStore.setState({
			status: { revision: 1, state: "connected", environment, generation: 1, operations: [operation] },
		});
		const remoteStore = (await import("./catalog")).getCatalogStore(environment);
		fixture.api.updatePackage.mockRejectedValueOnce(new Error("unknown remote result"));
		try {
			await remoteStore.getState().updateConfiguredPackage(user.source, "user", user.targetVersion);
			const retry = () =>
				mode === "single"
					? remoteStore.getState().updateConfiguredPackage(user.source, "user", user.targetVersion)
					: remoteStore.getState().updatePackages([user]);
			await retry();
			expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
			expect(useRemoteConnectionStore.getState().open).toBe(true);
			if (mode === "batch") {
				fixture.api.updatePackage.mockResolvedValueOnce({
					status: "failed",
					stage: "install",
					error: "npm failed",
				});
				await remoteStore.getState().updatePackages([{ ...user, source: "npm:other" }, user]);
				expect(remoteStore.getState().packageUpdateStates["user:npm:demo"]?.status).toBe("unknown");
			}
			fixture.api.updatePackage.mockClear();
			useRemoteConnectionStore.setState({
				status: {
					...useRemoteConnectionStore.getState().status,
					revision: 2,
					operations: [{ ...operation, receipt: { state: "succeeded" } }],
				},
			});
			fixture.api.listConfiguredPackages.mockClear();
			await retry();
			expect(fixture.api.listConfiguredPackages).toHaveBeenCalled();
			expect(fixture.api.updatePackage).not.toHaveBeenCalled();
			expect(remoteStore.getState().packageUpdateStates["user:npm:demo"]).toMatchObject({
				status: "finished",
				result: { status: "skipped", to: "2.0.0" },
			});
		} finally {
			disconnect();
		}
	},
);

it("stops the remaining batch when npm completed without changing to the target version", async () => {
	fixture.api.updatePackage.mockResolvedValueOnce({ status: "unchanged", from: "1.0.0", to: "1.0.0" });
	await store.getState().updatePackages([user, { ...user, source: "npm:other" }]);
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(store.getState().packageUpdateStates["user:npm:demo"]).toMatchObject({
		status: "finished",
		result: { status: "unchanged" },
	});
	expect(store.getState().packageUpdateStates["user:npm:other"]).toEqual({
		status: "not-run",
		reason: "failed",
	});
});

it("refreshes the visible context for a shared user installation after switching projects", async () => {
	store.setState({ configuredSessionId: "a" });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(response.promise);
	const pending = store.getState().updateConfiguredPackage(user.source, "user", user.targetVersion);
	store.setState({ configuredSessionId: "b", configuredPackages: [] });
	response.resolve(updated);
	await pending;
	expect(fixture.api.listConfiguredPackages).toHaveBeenCalledExactlyOnceWith({ sessionId: "b" });
	expect(fixture.refresh).toHaveBeenCalledWith("packages", "b");
});

it("does not update or remove the same project installation from a second session", async () => {
	const { useSessionsStore } = await import("./sessions");
	useSessionsStore.setState({
		sessions: [
			{ sessionId: "a", cwd: "/same-project", active: true, messageCount: 0, createdAt: 1 },
			{ sessionId: "b", cwd: "/same-project", active: true, messageCount: 0, createdAt: 1 },
		],
	});
	store.setState({ configuredSessionId: "a" });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(response.promise);
	const pending = store.getState().updateConfiguredPackage(user.source, "project", user.targetVersion);
	store.setState({ configuredSessionId: "b" });
	await store.getState().updateConfiguredPackage(user.source, "project", user.targetVersion);
	await store.getState().removeConfiguredPackage(user.source, "project");
	response.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(fixture.api.removePackage).not.toHaveBeenCalled();
});

it("refuses removal of an installation while its update is pending", async () => {
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const pending = store.getState().updateConfiguredPackage(user.source, user.scope, user.targetVersion);
	await store.getState().removeConfiguredPackage(user.source, user.scope);
	expect(fixture.api.removePackage).not.toHaveBeenCalled();
	response.resolve(updated);
	await pending;
});
