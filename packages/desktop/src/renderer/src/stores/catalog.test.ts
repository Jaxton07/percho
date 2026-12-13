import type { CatalogSnapshot } from "@percho/shared";
import { beforeEach, expect, it, vi } from "vitest";

const desktop = vi.hoisted(() => ({
	getPackageCatalog: vi.fn(),
	refreshPackageCatalog: vi.fn(),
}));
vi.mock("../api", () => ({ getPi: () => desktop }));

import { usePackageCatalogStore as store } from "./package-catalog";

const cached: CatalogSnapshot = { generatedAt: "2026-06-01T00:00:00Z", packages: [] };
const newer: CatalogSnapshot = { generatedAt: "2026-06-02T00:00:00Z", packages: [] };

beforeEach(() => {
	vi.resetAllMocks();
	store.setState({ snapshot: null, status: "idle" });
});

it("publishes the cached snapshot before refresh completes and coalesces overlapping entries", async () => {
	let finish!: (snapshot: CatalogSnapshot) => void;
	desktop.getPackageCatalog.mockResolvedValue(cached);
	const refresh = new Promise<CatalogSnapshot>((resolve) => {
		finish = resolve;
	});
	desktop.refreshPackageCatalog.mockReturnValue(refresh);
	const first = store.getState().load();
	expect(store.getState().load()).toBe(first);
	await vi.waitFor(() => expect(store.getState().snapshot).toBe(cached));
	expect(store.getState().status).toBe("refreshing");
	expect(store.getState().load()).toBe(first);
	expect(desktop.getPackageCatalog).toHaveBeenCalledOnce();
	expect(desktop.refreshPackageCatalog).toHaveBeenCalledOnce();
	finish(newer);
	await first;
	expect(store.getState()).toMatchObject({ snapshot: newer, status: "ready" });
});

it("retains the saved snapshot after a failed refresh, then retries on the next entry", async () => {
	desktop.getPackageCatalog.mockResolvedValueOnce(cached).mockResolvedValueOnce(null);
	desktop.refreshPackageCatalog.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(null);
	await store.getState().load();
	expect(store.getState()).toMatchObject({ snapshot: cached, status: "failed" });
	await store.getState().load();
	expect(store.getState()).toMatchObject({ snapshot: cached, status: "ready" });
	expect(desktop.getPackageCatalog).toHaveBeenCalledTimes(2);
	expect(desktop.refreshPackageCatalog).toHaveBeenCalledTimes(2);
});

it("can populate the catalog by refreshing when reading the saved copy fails", async () => {
	desktop.getPackageCatalog.mockRejectedValue(new Error("cache inaccessible"));
	desktop.refreshPackageCatalog.mockResolvedValue(newer);
	await store.getState().load();
	expect(store.getState()).toMatchObject({ snapshot: newer, status: "ready" });
});
