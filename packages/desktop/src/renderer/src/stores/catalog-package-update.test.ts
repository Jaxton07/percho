import {
	type EnvironmentRef,
	environmentEntityKey,
	type InstalledPackageInfo,
	type PackageUpdateResult,
} from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";
import { packageUpdateKey } from "../lib/package-updates";

const fixture = vi.hoisted(() => ({
	api: {
		updatePackage: vi.fn(),
		getPackageInventory: vi.fn(),
		checkPackageUpdates: vi.fn(),
		removePackage: vi.fn(),
	},
	refresh: vi.fn(),
	openManagement: vi.fn(),
	getApi: vi.fn(),
}));
vi.mock("../environment-api", () => ({ getExecutionApi: fixture.getApi }));
vi.mock("./settings", () => ({
	useLocalSettingsStore: { getState: () => ({ openRemoteManagement: fixture.openManagement }) },
	getSettingsStore: () => ({ getState: () => ({ refreshAfterMutation: fixture.refresh }) }),
}));
function pkg(name = "demo", scope: "user" | "project" = "user"): InstalledPackageInfo {
	return {
		id: `${scope}:${name}`,
		source: `npm:${name}`,
		scope,
		name,
		description: "",
		types: ["extension"],
		kind: "package",
		status: "installed",
		declarations: [`npm:${name}`],
		installedVersion: "1.0.0",
	};
}
const user = pkg();
const other = pkg("other");
const target = (item: InstalledPackageInfo) => ({ package: item, targetVersion: "2.0.0" });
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
	fixture.api.getPackageInventory.mockResolvedValue({ packages: [{ ...user, installedVersion: "2.0.0" }] });
	fixture.refresh.mockResolvedValue(undefined);
	store = (await import("./catalog")).getCatalogStore();
	store.setState({ inventory: { packages: [user, other] } });
});
it("updates the displayed target once and publishes the actual installation with its outcome", async () => {
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const key = packageUpdateKey(user);
	const pending = store.getState().updateConfiguredPackage(user, "2.0.0");
	expect(store.getState().packageUpdateStates[key]).toEqual({ status: "updating" });
	await store.getState().updateConfiguredPackage(user, "3.0.0");
	expect(fixture.api.updatePackage).toHaveBeenCalledExactlyOnceWith({
		source: user.source,
		scope: user.scope,
		targetVersion: "2.0.0",
	});
	response.resolve(updated);
	await pending;
	expect(store.getState().packageUpdateStates[key]).toEqual({ status: "finished", result: updated });
	expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("2.0.0");
});
it("keeps project update results with the captured project after changing the displayed project", async () => {
	const project = pkg("demo", "project");
	store.setState({ selectedProjectPath: "a", inventory: { packages: [project], project: { path: "a" } } });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const pending = store.getState().updateConfiguredPackage(project, "2.0.0");
	store.setState({ selectedProjectPath: "b", inventory: { packages: [] } });
	response.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage).toHaveBeenCalledWith({
		source: project.source,
		scope: "project",
		projectPath: "a",
		targetVersion: "2.0.0",
	});
	expect(store.getState().packageUpdateStates[packageUpdateKey(project)]).toEqual({
		status: "finished",
		result: updated,
	});
	expect(store.getState().inventory?.packages).toEqual([]);
	expect(fixture.refresh).not.toHaveBeenCalled();
});
it("updates each installation once in order using the clicked version snapshot", async () => {
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise).mockResolvedValue(updated);
	const second = target(other);
	const pending = store.getState().updatePackages([target(user), target(user), second]);
	expect(fixture.api.updatePackage).toHaveBeenCalledTimes(1);
	expect(store.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({ status: "waiting" });
	second.targetVersion = "3.0.0";
	await store.getState().updatePackages([target(user)]);
	first.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage.mock.calls.map(([args]) => args)).toEqual([
		{ source: user.source, scope: "user", targetVersion: "2.0.0" },
		{ source: other.source, scope: "user", targetVersion: "2.0.0" },
	]);
	expect(fixture.api.getPackageInventory).toHaveBeenCalledOnce();
	expect(store.getState().updatingBatch).toBe(false);
});
it.each(["before-install", "context", "install", "verify"] as const)(
	"continues only a confirmed pre-install failure, not %s failures",
	async (stage) => {
		fixture.api.updatePackage.mockResolvedValueOnce({ status: "failed", stage, error: "fixture failure" });
		await store.getState().updatePackages([target(user), target(other)]);
		expect(fixture.api.updatePackage).toHaveBeenCalledTimes(stage === "before-install" ? 2 : 1);
		if (stage !== "before-install")
			expect(store.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({
				status: "not-run",
				reason: "failed",
			});
		expect(store.getState().updatingBatch).toBe(false);
		expect(fixture.api.getPackageInventory).toHaveBeenCalledTimes(stage === "context" ? 0 : 1);
	},
);
it("preserves an installed result with reload warnings and continues the batch", async () => {
	const warning = { ...updated, reload: { reloaded: 0, busy: 1, failed: 1 } };
	fixture.api.updatePackage.mockResolvedValueOnce(warning);
	await store.getState().updatePackages([target(user), target(other)]);
	expect(fixture.api.updatePackage).toHaveBeenCalledTimes(2);
	expect(store.getState().packageUpdateStates[packageUpdateKey(user)]).toEqual({
		status: "finished",
		result: warning,
	});
});
it("stops an unsafe thrown failure without submitting the remaining package", async () => {
	fixture.api.updatePackage.mockRejectedValueOnce(new Error("transport failure"));
	await store.getState().updatePackages([target(user), target(other)]);
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(store.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({
		status: "not-run",
		reason: "failed",
	});
});
it("keeps remaining project updates bound to the original context after switching projects", async () => {
	const firstPkg = pkg("demo", "project");
	const secondPkg = pkg("other", "project");
	store.setState({
		selectedProjectPath: "a",
		inventory: { packages: [firstPkg, secondPkg], project: { path: "a" } },
	});
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = store.getState().updatePackages([target(firstPkg), target(secondPkg)]);
	store.setState({ selectedProjectPath: "b", inventory: { packages: [] } });
	first.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage.mock.calls.map(([args]) => args.projectPath)).toEqual(["a", "a"]);
	expect(store.getState().inventory?.packages).toEqual([]);
	expect(fixture.api.getPackageInventory).not.toHaveBeenCalled();
});
async function remoteSetup() {
	const { registerEnvironment } = await import("../environment-registry");
	const environment: EnvironmentRef = { kind: "ssh", connectionId: "server", environmentId: "agent" };
	const release = registerEnvironment(environment);
	const { useRemoteConnectionStore } = await import("./remote-connection");
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	const remote = (await import("./catalog")).getCatalogStore(environment);
	remote.setState({ inventory: { packages: [user, other] } });
	return { release, environment, remote, connection: useRemoteConnectionStore };
}
it("does not resume a batch after disconnect and reconnect to the same remote identity", async () => {
	const { release, environment, remote } = await remoteSetup();
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = remote.getState().updatePackages([target(user), target(other)]);
	release();
	const again = (await import("../environment-registry")).registerEnvironment(environment);
	try {
		first.resolve(updated);
		await pending;
		expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
		expect(fixture.api.getPackageInventory).not.toHaveBeenCalled();
		expect(remote.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({
			status: "not-run",
			reason: "interrupted",
		});
	} finally {
		again();
	}
});
it("stops when the transport generation changes even if the environment remains registered", async () => {
	const { release, environment, remote, connection } = await remoteSetup();
	const first = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(first.promise);
	const pending = remote.getState().updatePackages([target(user), target(other)]);
	connection.setState({ status: { revision: 3, state: "connected", environment, generation: 2 } });
	try {
		first.resolve(updated);
		await pending;
		expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
		expect(fixture.api.getPackageInventory).not.toHaveBeenCalled();
		expect(remote.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({
			status: "not-run",
			reason: "interrupted",
		});
	} finally {
		release();
	}
});
it.each(["single", "batch"] as const)(
	"checks an unknown remote outcome before allowing %s retry",
	async (mode) => {
		const { release, environment, remote, connection } = await remoteSetup();
		const operation = {
			environment,
			id: environmentEntityKey(environment, "runtime:1:2"),
			operation: { instanceId: "runtime", epoch: 1, sequence: 2 },
			createdAt: 1,
		};
		fixture.api.updatePackage.mockImplementationOnce(async () => {
			connection.setState({
				status: { revision: 2, state: "connected", environment, generation: 1, operations: [operation] },
			});
			throw new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] unknown (runtime:1:2)");
		});
		try {
			await remote.getState().updateConfiguredPackage(user, "2.0.0");
			const retry = () =>
				mode === "single"
					? remote.getState().updateConfiguredPackage(user, "2.0.0")
					: remote.getState().updatePackages([target(user)]);
			await retry();
			expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
			expect(fixture.openManagement).toHaveBeenCalledWith(environment);
			connection.setState({
				status: {
					revision: 3,
					state: "connected",
					environment,
					generation: 1,
					operations: [{ ...operation, receipt: { state: "succeeded" } }],
				},
			});
			await retry();
			expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
			expect(remote.getState().packageUpdateStates[packageUpdateKey(user)]).toMatchObject({
				status: "finished",
				result: { status: "skipped", to: "2.0.0" },
			});
		} finally {
			release();
		}
	},
);
it("stops the remaining batch when npm completed without changing to the target version", async () => {
	fixture.api.updatePackage.mockResolvedValueOnce({ status: "unchanged", from: "1.0.0", to: "1.0.0" });
	await store.getState().updatePackages([target(user), target(other)]);
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(store.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual({
		status: "not-run",
		reason: "failed",
	});
});
it("refreshes the visible context for a shared user installation after switching projects", async () => {
	store.setState({ selectedProjectPath: "a" });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(response.promise);
	const pending = store.getState().updateConfiguredPackage(user, "2.0.0");
	store.setState({ selectedProjectPath: "b", inventory: { packages: [] } });
	response.resolve(updated);
	await pending;
	expect(fixture.api.getPackageInventory).toHaveBeenCalledExactlyOnceWith({ projectPath: "b" });
	expect(fixture.refresh).toHaveBeenCalledWith("packages");
});
it("does not update or remove the same project installation while an update is pending", async () => {
	const project = pkg("demo", "project");
	store.setState({ selectedProjectPath: "a", inventory: { packages: [project], project: { path: "a" } } });
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValueOnce(response.promise);
	const pending = store.getState().updateConfiguredPackage(project, "2.0.0");
	await store.getState().updateConfiguredPackage(project, "2.0.0");
	await store.getState().removeConfiguredPackage(project);
	response.resolve(updated);
	await pending;
	expect(fixture.api.updatePackage).toHaveBeenCalledOnce();
	expect(fixture.api.removePackage).not.toHaveBeenCalled();
});
it("refuses removal of an installation while its update is pending", async () => {
	const response = deferred<PackageUpdateResult>();
	fixture.api.updatePackage.mockReturnValue(response.promise);
	const pending = store.getState().updateConfiguredPackage(user, "2.0.0");
	await store.getState().removeConfiguredPackage(user);
	expect(fixture.api.removePackage).not.toHaveBeenCalled();
	response.resolve(updated);
	await pending;
});
