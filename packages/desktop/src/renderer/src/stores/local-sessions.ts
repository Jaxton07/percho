import type { SessionMeta } from "@percho/shared";
import { create } from "zustand";

const EMPTY_LOCAL_SESSIONS: Record<string, SessionMeta> = {};
/** Bridges a successful create/fork to the first indexed page; never infers origin from a planned file path. */
export const useLocalSessionsStore = create<{
	pending: Record<string, SessionMeta>;
	record: (meta: SessionMeta) => void;
	forget: (sessionId: string, expected?: SessionMeta) => void;
}>((set) => ({
	pending: EMPTY_LOCAL_SESSIONS,
	// Each admission is a distinct snapshot, even if a caller record()s the same object again.
	record: (meta) => set((state) => ({ pending: { ...state.pending, [meta.sessionId]: { ...meta } } })),
	forget: (sessionId, expected) =>
		set((state) => {
			if (!state.pending[sessionId] || (expected && state.pending[sessionId] !== expected)) return state;
			const pending = { ...state.pending };
			delete pending[sessionId];
			return { pending };
		}),
}));
