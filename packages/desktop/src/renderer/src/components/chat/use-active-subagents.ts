import { environmentEntityRef, isActiveSubagent, type SubagentRunData } from "@percho/shared";
import { useMemo } from "react";
import { useSessionReadOnly } from "../../hooks/use-session-state";
import { useTranscriptStore } from "../../stores/transcript";

const EMPTY: readonly SubagentRunData[] = [];

/** Select a stable source reference; only derive the current complete environment/parent's activity. */
export function useActiveSubagents(sessionId: string | null): readonly SubagentRunData[] {
	const readOnly = useSessionReadOnly();
	const records =
		useTranscriptStore((state) => (sessionId ? state.bySession[sessionId]?.subagents : undefined)) ?? EMPTY;
	return useMemo(() => {
		if (!sessionId || readOnly) return EMPTY;
		const parent = environmentEntityRef(sessionId).id;
		const current = new Map<string, SubagentRunData>();
		for (const run of records)
			if (run.shortId && run.parentSessionId === parent) current.set(run.shortId, run);
		const active = [...current.values()].filter((run) => isActiveSubagent(run.status));
		return active.length ? active : EMPTY;
	}, [sessionId, readOnly, records]);
}
