import { create } from "zustand";

// The navigation persistence owner hydrates and records the project identities;
// this list affects position only, never project visibility.
export const useSidebarProjectOrderStore = create<{ order: string[] }>(() => ({ order: [] }));
