import {
	MEMORY_QUERY_TIMEOUT_MINUTES,
	type MemoryCommand,
	type MemorySnapshot,
	type MemoryTask,
} from "@percho/shared";
import { useEffect } from "react";
import { create } from "zustand";
import { getPi } from "../api";
import type { Translate } from "../i18n";

export function memoryResultText(task: MemoryTask, t: Translate) {
	if (task.kind === "query" && task.status === "done" && task.readHistory === false)
		return [t("memory.noHistoryRead"), task.summary].join("\n");
	return task.queryIssue
		? t(`memory.queryError.${task.queryIssue}`, { minutes: MEMORY_QUERY_TIMEOUT_MINUTES })
		: task.error || task.summary;
}

const store = create<{ snapshot?: MemorySnapshot; error?: string }>(() => ({}));
let version = 0;
let listeners = 0;
let unsubscribe: (() => void) | undefined;
async function refresh() {
	const request = ++version;
	try {
		const snapshot = await getPi().getMemory();
		if (version === request) store.setState({ snapshot, error: undefined });
	} catch (error) {
		if (version === request) store.setState({ error: String(error) });
	}
}
export async function changeMemory(command: MemoryCommand) {
	const request = ++version;
	const snapshot = await getPi().memoryCommand({ command });
	if (request !== version) return;
	store.setState({ snapshot, error: undefined });
}
export function useMemory(active = true) {
	useEffect(() => {
		if (!active) return;
		if (!listeners++) {
			unsubscribe = getPi().onMemoryChanged(() => void refresh());
			void refresh();
		}
		return () => {
			if (!--listeners) {
				unsubscribe?.();
				++version;
				store.setState({ snapshot: undefined, error: undefined });
			}
		};
	}, [active]);
	return store();
}
