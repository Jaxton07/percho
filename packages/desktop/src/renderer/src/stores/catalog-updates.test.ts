import type { InstalledPackageInfo, PackageInventory, PackageUpdateInfo } from "@percho/shared";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const api = vi.hoisted(() => ({
	checkPackageUpdates: vi.fn(),
	getPackageInventory: vi.fn(),
	installPackage: vi.fn(),
	removePackage: vi.fn(),
}));
vi.mock("../environment-api", () => ({ getExecutionApi: () => api }));
vi.mock("./settings", () => ({
	getSettingsStore: () => ({ getState: () => ({ refreshAfterMutation: vi.fn() }) }),
}));
function deferred<T>() {
	let resolve!: (value: T) => void;
	const promise = new Promise<T>((done) => {
		resolve = done;
	});
	return { promise, resolve };
}
function entry(
	name = "demo",
	installedVersion = "1.0.0",
	scope: "user" | "project" = "user",
): InstalledPackageInfo {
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
		installedVersion,
	};
}
const inventory = (installedVersion = "1.0.0"): PackageInventory => ({
	packages: [entry("demo", installedVersion)],
});
const result = (): PackageUpdateInfo[] => [{ name: "demo", latest: "3.0.0" }];
let store: ReturnType<typeof import("./catalog").getCatalogStore>;
beforeEach(async () => {
	vi.resetModules();
	vi.resetAllMocks();
	api.getPackageInventory.mockResolvedValue(inventory());
	api.checkPackageUpdates.mockResolvedValue(result());
	store = (await import("./catalog")).getCatalogStore();
});
afterEach(() => vi.useRealTimers());
describe("package update checks", () => {
	it.each(["constructor", "toString", "hasOwnProperty"])(
		"does not treat inherited property %s as cached package data",
		async (name) => {
			api.getPackageInventory.mockResolvedValue({ packages: [entry(name)] });
			api.checkPackageUpdates.mockResolvedValue([{ name, latest: "2.0.0" }]);
			await store.getState().refreshInventory();
			await store.getState().checkUpdates();
			expect(api.checkPackageUpdates).toHaveBeenCalledWith({ names: [name] });
			expect(Object.hasOwn(store.getState().packageUpdates, name)).toBe(true);
			await store.getState().checkUpdates();
			expect(api.checkPackageUpdates).toHaveBeenCalledOnce();
		},
	);
	it("does not discard a pending local read when an installation is not accepted", async () => {
		const local = deferred<PackageInventory>();
		api.getPackageInventory.mockReturnValueOnce(local.promise);
		const pending = store.getState().refreshInventory();
		await store.getState().installCatalogPackage("demo");
		local.resolve(inventory());
		await pending;
		expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("1.0.0");
		expect(api.installPackage).not.toHaveBeenCalled();
	});
	it("publishes current local versions without waiting for or copying them from the registry", async () => {
		await store.getState().refreshInventory();
		const network = deferred<PackageUpdateInfo[]>();
		api.checkPackageUpdates.mockReturnValue(network.promise);
		const pending = store.getState().checkUpdates();
		api.getPackageInventory.mockResolvedValue(inventory("2.0.0"));
		await store.getState().refreshInventory();
		expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("2.0.0");
		network.resolve(result());
		await pending;
		expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("2.0.0");
		expect(store.getState().packageUpdates.demo?.latest).toBe("3.0.0");
	});
	it("shares in-flight checks and caches successful versions for five minutes", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-11-01T00:00:00Z"));
		await store.getState().refreshInventory();
		const network = deferred<PackageUpdateInfo[]>();
		api.checkPackageUpdates.mockReturnValueOnce(network.promise);
		const first = store.getState().checkUpdates();
		const second = store.getState().checkUpdates();
		await Promise.resolve();
		expect(api.checkPackageUpdates).toHaveBeenCalledOnce();
		network.resolve(result());
		await Promise.all([first, second]);
		await store.getState().checkUpdates();
		expect(api.checkPackageUpdates).toHaveBeenCalledOnce();
		vi.setSystemTime(new Date("2026-11-01T00:05:01Z"));
		await store.getState().checkUpdates();
		expect(api.checkPackageUpdates).toHaveBeenCalledTimes(2);
	});
	it.each(["install", "remove"])("preserves valid hints when %s fails", async (kind) => {
		await store.getState().refreshInventory();
		await store.getState().checkUpdates();
		const previous = store.getState().packageUpdates;
		api.installPackage.mockRejectedValueOnce(new Error("disk failure"));
		api.removePackage.mockRejectedValueOnce(new Error("disk failure"));
		if (kind === "install") await store.getState().installCatalogPackage("other");
		else await store.getState().removeConfiguredPackage(entry());
		expect(store.getState().packageUpdates).toBe(previous);
		expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("1.0.0");
	});
	it("refreshes unchanged local records without discarding npm cache", async () => {
		await store.getState().refreshInventory();
		await store.getState().checkUpdates();
		const previous = store.getState().packageUpdates;
		await store.getState().refreshInventory();
		await store.getState().checkUpdates();
		expect(store.getState().packageUpdates).toBe(previous);
		expect(api.checkPackageUpdates).toHaveBeenCalledOnce();
	});
	it("rejects late reads after a project switch and does not restore another project's data on failure", async () => {
		const old = deferred<PackageInventory>();
		api.getPackageInventory.mockReturnValueOnce(old.promise).mockResolvedValue(inventory("2.0.0"));
		store.getState().setSelectedProjectPath("a");
		store.getState().setSelectedProjectPath("b");
		await vi.waitFor(() => expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("2.0.0"));
		old.resolve(inventory());
		await old.promise;
		expect(store.getState().selectedProjectPath).toBe("b");
		expect(store.getState().inventory?.packages[0]?.installedVersion).toBe("2.0.0");
		api.getPackageInventory.mockRejectedValueOnce(new Error("disconnected"));
		store.getState().setSelectedProjectPath("c");
		await vi.waitFor(() => expect(store.getState().inventoryError).toContain("disconnected"));
		expect(store.getState().inventory).toBeNull();
		expect(api.getPackageInventory).toHaveBeenLastCalledWith({ projectPath: "c" });
	});
	it("checks newly installed packages after the current registry request completes", async () => {
		await store.getState().refreshInventory();
		const old = deferred<PackageUpdateInfo[]>();
		api.checkPackageUpdates
			.mockReturnValueOnce(old.promise)
			.mockResolvedValueOnce([{ name: "other", latest: "4.0.0" }]);
		const first = store.getState().checkUpdates();
		await Promise.resolve();
		api.getPackageInventory.mockResolvedValue({ packages: [entry(), entry("other")] });
		await store.getState().refreshInventory();
		const second = store.getState().checkUpdates();
		old.resolve(result());
		await Promise.all([first, second]);
		expect(api.checkPackageUpdates.mock.calls).toEqual([[{ names: ["demo"] }], [{ names: ["other"] }]]);
		expect(store.getState().packageUpdates.other?.latest).toBe("4.0.0");
	});
	it("retries only failed package names, keeping successful results", async () => {
		api.getPackageInventory.mockResolvedValue({ packages: [entry(), entry("other", "1.0.0", "project")] });
		await store.getState().refreshInventory();
		api.checkPackageUpdates
			.mockResolvedValueOnce([...result(), { name: "other", latest: "" }])
			.mockResolvedValueOnce([{ name: "other", latest: "4.0.0" }]);
		await store.getState().checkUpdates();
		await store.getState().checkUpdates();
		await store.getState().checkUpdates();
		expect(api.checkPackageUpdates.mock.calls).toEqual([
			[{ names: ["demo", "other"] }],
			[{ names: ["other"] }],
		]);
		expect(store.getState().packageUpdates.demo?.latest).toBe("3.0.0");
	});
	it("keeps the removal target captured while another project becomes active", async () => {
		const pkg = entry("demo", "1.0.0", "project");
		store.setState({ selectedProjectPath: "a", inventory: { packages: [pkg], project: { path: "a" } } });
		const mutation = deferred<void>();
		api.removePackage.mockReturnValue(mutation.promise);
		const pending = store.getState().removeConfiguredPackage(pkg);
		store.setState({ selectedProjectPath: "b", inventory: { packages: [] } });
		mutation.resolve();
		await pending;
		expect(api.removePackage).toHaveBeenCalledWith({
			source: "npm:demo",
			scope: "project",
			projectPath: "a",
		});
		expect(store.getState().selectedProjectPath).toBe("b");
		expect(api.getPackageInventory).not.toHaveBeenCalled();
	});
});
