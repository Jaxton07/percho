import { create } from "zustand";

/** UI-only status; navigation data remains owned by the existing stores. */
export const useNavigationPersistenceStatus = create<{
	read: "ready" | "loading" | "error";
	saveError: boolean;
}>()(() => ({ read: "ready", saveError: false }));
