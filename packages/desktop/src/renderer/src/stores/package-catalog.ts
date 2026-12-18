import type { CatalogSnapshot } from "@percho/shared";
import { create } from "zustand";
import { getPi } from "../api";

interface PackageCatalogStore {
	snapshot: CatalogSnapshot | null;
	status: "idle" | "refreshing" | "ready" | "failed";
	load: () => Promise<void>;
}

// The public catalog belongs to the desktop, not to the selected execution environment.
export const usePackageCatalogStore = create<PackageCatalogStore>((set) => {
	let pending: Promise<void> | undefined;
	return {
		snapshot: null,
		status: "idle",
		load: () => {
			pending ??= Promise.resolve()
				.then(async () => {
					set({ status: "refreshing" });
					try {
						const cached = await getPi().getPackageCatalog();
						if (cached) set({ snapshot: cached });
					} catch {
						// A failed cache read need not prevent recovery through refresh.
					}
					try {
						const newer = await getPi().refreshPackageCatalog();
						set(newer ? { snapshot: newer, status: "ready" } : { status: "ready" });
					} catch {
						set({ status: "failed" });
					}
				})
				.finally(() => {
					pending = undefined;
				});
			return pending;
		},
	};
});
