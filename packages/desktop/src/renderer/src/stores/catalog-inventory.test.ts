import type { InstalledPackageInfo, PackageInventory } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	getPackageInventory: vi.fn(),
	getBuiltinCapabilities: vi.fn(),
	updatePackage: vi.fn(),
	removePackage: vi.fn(),
	installPackage: vi.fn(),
	checkPackageUpdates: vi.fn(),
}));
const desktop = vi.hoisted(() => ({
	getPackageCatalog: vi.fn(),
	refreshPackageCatalog: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => desktop }));
vi.mock("./settings", () => ({
	useLocalSettingsStore: { getState: () => ({ openRemoteManagement: vi.fn() }) },
	getSettingsStore: () => ({ getState: () => ({ refreshAfterMutation: vi.fn() }) }),
}));
vi.mock("../environment-api", () => ({ getExecutionApi: () => api }));
const pkg: InstalledPackageInfo = {
	id: "user-demo",
	source: "npm:demo",
	scope: "user",
	name: "demo",
	description: "",
	types: ["skill"],
	kind: "package",
	status: "installed",
	declarations: ["npm:demo"],
	installedVersion: "1.0.0",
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
	store = (await import("./catalog")).getCatalogStore();
	api.getPackageInventory.mockResolvedValue({ packages: [pkg] });
	api.checkPackageUpdates.mockResolvedValue([]);
});
it("retains partial inventory and reports later read failures without treating them as empty", async () => {
	api.getPackageInventory.mockResolvedValueOnce({
		packages: [pkg],
		project: { path: "/a", error: "denied" },
	});
	store.getState().setSelectedProjectPath("/a");
	await vi.waitFor(() => expect(store.getState().inventory?.project?.error).toBe("denied"));
	api.getPackageInventory.mockRejectedValueOnce(new Error("offline"));
	await store.getState().refreshInventory();
	expect(store.getState().inventory?.packages).toEqual([pkg]);
	expect(store.getState().inventoryError).toContain("offline");
});

it("refreshes real installation facts after a confirmed install error without clearing the error", async () => {
	store.setState({ inventory: { packages: [] } });
	api.installPackage.mockRejectedValueOnce(new Error("reload failed"));
	api.getPackageInventory.mockResolvedValueOnce({ packages: [pkg] });
	await store.getState().installCatalogPackage("demo");
	expect(store.getState().inventory?.packages).toEqual([pkg]);
	expect(store.getState().installErrors.demo).toBe("reload failed");
	expect(api.installPackage).toHaveBeenCalledOnce();
});

it("refreshes real installation facts after a confirmed removal error without clearing the error", async () => {
	const { packageUpdateKey } = await import("../lib/package-updates");
	store.setState({ inventory: { packages: [pkg] } });
	api.removePackage.mockRejectedValueOnce(new Error("reload failed"));
	api.getPackageInventory.mockResolvedValueOnce({ packages: [] });
	await store.getState().removeConfiguredPackage(pkg);
	expect(store.getState().inventory?.packages).toEqual([]);
	expect(store.getState().removeErrors[packageUpdateKey(pkg)]).toBe("reload failed");
	expect(api.removePackage).toHaveBeenCalledOnce();
});

it.each(["install", "remove"] as const)(
	"does not refresh a replacement connection after a confirmed %s error",
	async (action) => {
		const environment = { kind: "ssh" as const, connectionId: "server", environmentId: "agent" };
		const release = (await import("../environment-registry")).registerEnvironment(environment);
		const connection = (await import("./remote-connection")).useRemoteConnectionStore;
		connection.setState({ status: { revision: 1, state: "connected", environment, generation: 1 } });
		const remote = (await import("./catalog")).getCatalogStore(environment);
		remote.setState({ inventory: { packages: action === "install" ? [] : [pkg] } });
		let reject!: (error: Error) => void;
		const response = new Promise<void>((_resolve, fail) => {
			reject = fail;
		});
		api[action === "install" ? "installPackage" : "removePackage"].mockReturnValueOnce(response);
		try {
			const pending =
				action === "install"
					? remote.getState().installCatalogPackage("demo")
					: remote.getState().removeConfiguredPackage(pkg);
			connection.setState({ status: { revision: 2, state: "connected", environment, generation: 2 } });
			reject(new Error("reload failed"));
			await pending;
			expect(api.getPackageInventory).not.toHaveBeenCalled();
		} finally {
			release();
		}
	},
);

it("reads built-in capabilities without interpreting an access failure as an empty list", async () => {
	api.getBuiltinCapabilities.mockResolvedValueOnce([
		{ id: "one", name: "One", description: "", available: false, reason: "unsupported" },
	]);
	await store.getState().refreshBuiltins();
	api.getBuiltinCapabilities.mockRejectedValueOnce(new Error("offline"));
	await store.getState().refreshBuiltins();
	expect(store.getState().builtins?.[0]?.reason).toBe("unsupported");
	expect(store.getState().builtinsError).toContain("offline");
});

it("locks project target and unique installation identity during a batch", async () => {
	const { packageUpdateKey } = await import("../lib/package-updates");
	const project = { ...pkg, id: "same-install", source: "npm:demo", scope: "project" as const };
	const alias = { ...project, source: "npm:demo@latest" };
	const first = deferred<import("@percho/shared").PackageUpdateResult>();
	api.updatePackage.mockReturnValueOnce(first.promise);
	store.setState({
		selectedProjectPath: "/a",
		inventory: { packages: [project, alias], project: { path: "/a" } },
	});
	const pending = store.getState().updatePackages([
		{ package: project, targetVersion: "2.0.0" },
		{ package: alias, targetVersion: "3.0.0" },
	]);
	store.setState({ selectedProjectPath: "/b", inventory: { packages: [] } });
	first.resolve({ status: "updated", from: "1.0.0", to: "2.0.0" });
	await pending;
	expect(api.updatePackage).toHaveBeenCalledExactlyOnceWith({
		source: "npm:demo",
		scope: "project",
		projectPath: "/a",
		targetVersion: "2.0.0",
	});
	expect(store.getState().packageUpdateStates[packageUpdateKey(project)]?.status).toBe("finished");
	expect(store.getState().inventory?.packages).toEqual([]);
});

it("keeps an unknown result locked for another declaration of the same installation", async () => {
	const { packageUpdateKey } = await import("../lib/package-updates");
	const alias = { ...pkg, source: "npm:demo@latest", declarations: ["npm:demo@latest"] };
	store.setState({
		inventory: { packages: [alias] },
		packageUpdateStates: { [packageUpdateKey(pkg)]: { status: "unknown", error: "lost" } },
	});
	await store.getState().removeConfiguredPackage(alias);
	expect(api.removePackage).not.toHaveBeenCalled();
	expect(store.getState().packageUpdateStates[packageUpdateKey(alias)]?.status).toBe("unknown");
});

it("blocks ambiguous declarations but keeps a valid user installation manageable when the project is denied", async () => {
	const conflict = {
		...pkg,
		id: "conflict",
		source: "npm:conflict",
		status: "conflict" as const,
		declarations: ["npm:conflict", "npm:conflict@latest"],
	};
	store.setState({
		selectedProjectPath: "/denied",
		inventory: { packages: [pkg, conflict], project: { path: "/denied", error: "denied" } },
	});
	api.updatePackage.mockResolvedValue({ status: "updated", from: "1.0.0", to: "2.0.0" });
	await store.getState().updatePackages([
		{ package: conflict, targetVersion: "2.0.0" },
		{ package: pkg, targetVersion: "2.0.0" },
	]);
	expect(api.updatePackage).toHaveBeenCalledExactlyOnceWith({
		source: "npm:demo",
		scope: "user",
		targetVersion: "2.0.0",
	});
});

it("keeps a previous unknown result when an earlier batch target stops execution", async () => {
	const other = { ...pkg, id: "other", source: "npm:other", name: "other", declarations: ["npm:other"] };
	const { packageUpdateKey } = await import("../lib/package-updates");
	const unknown = {
		status: "unknown" as const,
		error: "lost",
		operation: "update" as const,
		targetVersion: "2.0.0",
	};
	store.setState({
		inventory: { packages: [pkg, other] },
		packageUpdateStates: { [packageUpdateKey(other)]: unknown },
	});
	api.updatePackage.mockResolvedValueOnce({ status: "failed", stage: "verify", error: "unsafe" });
	await store.getState().updatePackages([
		{ package: pkg, targetVersion: "2.0.0" },
		{ package: other, targetVersion: "2.0.0" },
	]);
	expect(store.getState().packageUpdateStates[packageUpdateKey(other)]).toEqual(unknown);
});

it("continues a batch after a pre-install failure but stops after a verification failure", async () => {
	const other = { ...pkg, id: "other", source: "npm:other", name: "other", declarations: ["npm:other"] };
	const third = { ...pkg, id: "third", source: "npm:third", name: "third", declarations: ["npm:third"] };
	store.setState({ inventory: { packages: [pkg, other, third] } });
	api.updatePackage
		.mockResolvedValueOnce({ status: "failed", stage: "before-install", error: "not started" })
		.mockResolvedValueOnce({ status: "failed", stage: "verify", error: "uncertain" });
	await store
		.getState()
		.updatePackages([pkg, other, third].map((entry) => ({ package: entry, targetVersion: "2.0.0" })));
	expect(api.updatePackage).toHaveBeenCalledTimes(2);
	const { packageUpdateKey } = await import("../lib/package-updates");
	expect(store.getState().packageUpdateStates[packageUpdateKey(third)]).toEqual({
		status: "not-run",
		reason: "failed",
	});
});

it("does not replay an unknown remote update until the original receipt and actual installation are checked", async () => {
	const environment = { kind: "ssh" as const, connectionId: "server", environmentId: "agent" };
	const { registerEnvironment } = await import("../environment-registry");
	const release = registerEnvironment(environment);
	const { useRemoteConnectionStore } = await import("./remote-connection");
	const remote = (await import("./catalog")).getCatalogStore(environment);
	const operation = {
		id: "op",
		environment,
		operation: { instanceId: "runtime", epoch: 1, sequence: 1 },
		createdAt: 1,
	};
	useRemoteConnectionStore.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	remote.setState({ inventory: { packages: [pkg] } });
	api.updatePackage.mockImplementationOnce(async () => {
		useRemoteConnectionStore.setState({
			status: { revision: 2, state: "connected", environment, generation: 1, operations: [operation] },
		});
		throw new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] unknown (op)");
	});
	try {
		await remote.getState().updateConfiguredPackage(pkg, "2.0.0");
		await remote.getState().updateConfiguredPackage(pkg, "3.0.0");
		expect(api.updatePackage).toHaveBeenCalledOnce();
		useRemoteConnectionStore.setState({
			status: {
				revision: 3,
				state: "connected",
				environment,
				generation: 1,
				operations: [{ ...operation, receipt: { state: "succeeded" } }],
			},
		});
		api.getPackageInventory.mockResolvedValue({ packages: [{ ...pkg, installedVersion: "2.0.0" }] });
		await remote.getState().updateConfiguredPackage(pkg, "3.0.0");
		expect(api.updatePackage).toHaveBeenCalledOnce();
		const { packageUpdateKey } = await import("../lib/package-updates");
		expect(remote.getState().packageUpdateStates[packageUpdateKey(pkg)]).toMatchObject({
			status: "finished",
			result: { status: "skipped", to: "2.0.0" },
		});
	} finally {
		release();
	}
});

it("keeps an unknown installation blocked until its receipt and healthy user installation agree", async () => {
	const environment = { kind: "ssh" as const, connectionId: "server", environmentId: "agent" };
	const release = (await import("../environment-registry")).registerEnvironment(environment);
	const connection = (await import("./remote-connection")).useRemoteConnectionStore;
	const operation = {
		id: "runtime:1:1",
		environment,
		operation: { instanceId: "runtime", epoch: 1, sequence: 1 },
		createdAt: 1,
	};
	connection.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [operation] },
	});
	const remote = (await import("./catalog")).getCatalogStore(environment);
	remote.setState({ inventory: { packages: [] } });
	api.installPackage.mockRejectedValueOnce(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] lost (runtime:1:1)"));
	try {
		await remote.getState().installCatalogPackage("demo");
		await remote.getState().installCatalogPackage("demo");
		expect(api.installPackage).toHaveBeenCalledOnce();
		expect(api.getPackageInventory).not.toHaveBeenCalled();
		connection.setState({
			status: {
				revision: 2,
				state: "connected",
				environment,
				generation: 1,
				operations: [{ ...operation, receipt: { state: "succeeded" } }],
			},
		});
		api.getPackageInventory.mockResolvedValueOnce({ packages: [{ ...pkg, status: "missing" }] });
		await remote.getState().reconcileInstall("demo");
		expect(remote.getState().installUnknown.demo).toBeDefined();
		api.getPackageInventory.mockResolvedValue({ packages: [pkg] });
		await remote.getState().reconcileInstall("demo");
		expect(remote.getState().installUnknown.demo).toBeUndefined();
		expect(api.installPackage).toHaveBeenCalledOnce();
	} finally {
		release();
	}
});

it("associates concurrent unknown writes with their own receipts without replaying either", async () => {
	const environment = { kind: "ssh" as const, connectionId: "server", environmentId: "agent" };
	const release = (await import("../environment-registry")).registerEnvironment(environment);
	const connection = (await import("./remote-connection")).useRemoteConnectionStore;
	connection.setState({
		status: { revision: 1, state: "connected", environment, generation: 1, operations: [] },
	});
	const remote = (await import("./catalog")).getCatalogStore(environment);
	const other = { ...pkg, id: "other", source: "npm:other", name: "other", declarations: ["npm:other"] };
	remote.setState({ inventory: { packages: [pkg, other] } });
	const ops = [1, 2].map((sequence) => ({
		id: `runtime:1:${sequence}`,
		environment,
		operation: { instanceId: "runtime", epoch: 1, sequence },
		createdAt: 1,
	}));
	let rejectOne!: (e: Error) => void;
	let rejectTwo!: (e: Error) => void;
	api.updatePackage
		.mockReturnValueOnce(
			new Promise((_resolve, reject) => {
				rejectOne = reject;
			}),
		)
		.mockReturnValueOnce(
			new Promise((_resolve, reject) => {
				rejectTwo = reject;
			}),
		);
	try {
		const first = remote.getState().updateConfiguredPackage(pkg, "2.0.0");
		const second = remote.getState().updateConfiguredPackage(other, "2.0.0");
		connection.setState({
			status: { revision: 2, state: "connected", environment, generation: 1, operations: ops },
		});
		rejectOne(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] unknown (runtime:1:1)"));
		rejectTwo(new Error("[PERCHO_REMOTE_OUTCOME_UNKNOWN] unknown (runtime:1:2)"));
		await Promise.all([first, second]);
		connection.setState({
			status: {
				revision: 3,
				state: "connected",
				environment,
				generation: 1,
				operations: ops.map((op) => ({ ...op, receipt: { state: "succeeded" as const } })),
			},
		});
		api.getPackageInventory.mockResolvedValue({
			packages: [
				{ ...pkg, installedVersion: "2.0.0" },
				{ ...other, installedVersion: "2.0.0" },
			],
		});
		await remote.getState().updateConfiguredPackage(pkg, "2.0.0");
		await remote.getState().updateConfiguredPackage(other, "2.0.0");
		const { packageUpdateKey } = await import("../lib/package-updates");
		expect(remote.getState().packageUpdateStates[packageUpdateKey(pkg)]?.status).toBe("finished");
		expect(remote.getState().packageUpdateStates[packageUpdateKey(other)]?.status).toBe("finished");
		expect(api.updatePackage).toHaveBeenCalledTimes(2);
	} finally {
		release();
	}
});

it("rejects old environment responses but accepts the desktop catalog after a connection generation changes", async () => {
	const environment = { kind: "ssh" as const, connectionId: "server", environmentId: "agent" };
	const release = (await import("../environment-registry")).registerEnvironment(environment);
	const connection = (await import("./remote-connection")).useRemoteConnectionStore;
	connection.setState({ status: { revision: 1, state: "connected", environment, generation: 1 } });
	const remote = (await import("./catalog")).getCatalogStore(environment);
	const inventory = deferred<PackageInventory>();
	const builtins = deferred<import("@percho/shared").BuiltinCapabilityInfo[]>();
	const catalog = (await import("./package-catalog")).usePackageCatalogStore;
	const refresh = deferred<import("@percho/shared").CatalogSnapshot>();
	const versions = deferred<import("@percho/shared").PackageUpdateInfo[]>();
	api.getPackageInventory.mockReturnValueOnce(inventory.promise);
	api.getBuiltinCapabilities.mockReturnValueOnce(builtins.promise);
	desktop.getPackageCatalog.mockResolvedValueOnce(null);
	desktop.refreshPackageCatalog.mockReturnValueOnce(refresh.promise);
	api.checkPackageUpdates.mockReturnValueOnce(versions.promise);
	remote.setState({ inventory: { packages: [pkg] } });
	try {
		const pending = [
			remote.getState().refreshInventory(),
			remote.getState().refreshBuiltins(),
			catalog.getState().load(),
			remote.getState().checkUpdates(),
		];
		await vi.waitFor(() => expect(desktop.refreshPackageCatalog).toHaveBeenCalledOnce());
		connection.setState({ status: { revision: 2, state: "connected", environment, generation: 2 } });
		inventory.resolve({ packages: [] });
		builtins.resolve([{ id: "old", name: "old", description: "", available: true }]);
		const snapshot = { generatedAt: "2026-06-02T00:00:00Z", packages: [] };
		refresh.resolve(snapshot);
		versions.resolve([{ name: "demo", latest: "9.0.0" }]);
		await Promise.all(pending);
		expect(remote.getState().inventory?.packages).toEqual([pkg]);
		expect(remote.getState().builtins).toBeNull();
		expect(catalog.getState().snapshot).toBe(snapshot);
		expect(remote.getState().packageUpdates.demo).toBeUndefined();
	} finally {
		release();
	}
});

it("reads the selected project independently and ignores a late previous inventory", async () => {
	const old = deferred<PackageInventory>();
	api.getPackageInventory
		.mockReturnValueOnce(old.promise)
		.mockResolvedValueOnce({ packages: [pkg], project: { path: "/b" } });
	store.getState().setSelectedProjectPath("/a");
	store.getState().setSelectedProjectPath("/b");
	await vi.waitFor(() => expect(store.getState().inventory?.project?.path).toBe("/b"));
	old.resolve({ packages: [], project: { path: "/a" } });
	await old.promise;
	expect(store.getState().inventory?.packages).toEqual([pkg]);
	expect(api.getPackageInventory.mock.calls).toEqual([[{ projectPath: "/a" }], [{ projectPath: "/b" }]]);
});
