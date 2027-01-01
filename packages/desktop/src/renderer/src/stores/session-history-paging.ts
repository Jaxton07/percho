import type { SessionHistoryPage, SessionHistoryWindow, SessionNavigation, UIMessage } from "@percho/shared";
import { getExecutionApi } from "../environment-api";
import { errText } from "../lib/error-text";
import { isSessionSynchronizing } from "./session-event-boundary";
import { historyOpenEpoch } from "./session-history";
import { useTranscriptStore } from "./transcript";

type PageInterest = { isCurrent: () => boolean; beforePrepend?: () => void };

const inFlight = new Map<
	string,
	{
		history: SessionHistoryWindow;
		cursor: string;
		opening: number;
		interests: PageInterest[];
		promise: Promise<void>;
	}
>();

function sameSource(a: SessionHistoryWindow | undefined, b: SessionHistoryWindow): boolean {
	return (
		a?.generation === b.generation &&
		a.sourceVersion === b.sourceVersion &&
		a.hydrationToken === b.hydrationToken
	);
}

export function isInvalidHistoryCursor(error: string | undefined): boolean {
	return errText(error)?.startsWith("HISTORY_CURSOR_INVALID:") ?? false;
}

function isCurrent(
	sessionId: string,
	opening: number,
	history: SessionHistoryWindow,
	cursor?: string,
): boolean {
	const current = useTranscriptStore.getState().bySession[sessionId]?.history;
	return (
		!isSessionSynchronizing(sessionId) &&
		historyOpenEpoch(sessionId) === opening &&
		sameSource(current, history) &&
		(cursor === undefined || current?.cursor === cursor)
	);
}

/** 旧页只推进同一安装代的历史边界；绝不安装活动态、队列、权限或发送ACK。 */
export function installOlderHistory(
	sessionId: string,
	generation: string,
	cursor: string,
	page: SessionHistoryPage,
	beforePrepend?: () => void,
): boolean {
	if (isSessionSynchronizing(sessionId)) return false;
	let installed = false;
	useTranscriptStore.setState((state) => {
		const current = state.bySession[sessionId],
			history = current?.history;
		if (
			!history ||
			history.generation !== generation ||
			history.cursor !== cursor ||
			page.history.generation !== generation ||
			page.history.sourceVersion !== history.sourceVersion ||
			page.history.hydrationToken !== history.hydrationToken
		)
			return state;
		const ids = new Set(current.messages.map((message) => message.id));
		const older = page.messages.filter((message) => {
			if (ids.has(message.id)) return false;
			ids.add(message.id);
			return true;
		});
		beforePrepend?.();
		installed = true;
		return {
			bySession: {
				...state.bySession,
				[sessionId]: {
					...current,
					messages: [...older, ...current.messages],
					retryReservation: current.retryReservation && {
						...current.retryReservation,
						index: current.retryReservation.index + older.length,
					},
					history: page.history,
					historyFetch: undefined,
					olderHistoryPages: (current.olderHistoryPages ?? 0) + 1,
				},
			},
		};
	});
	return installed;
}

/** 同一页单飞；同SID被replace后可读取新代，旧回应/失败/finally都不能碰新请求。 */
export function loadSessionNavigation(sessionId: string): Promise<SessionNavigation | null> {
	const opening = historyOpenEpoch(sessionId),
		generation = useTranscriptStore.getState().bySession[sessionId]?.history?.generation;
	return Promise.resolve()
		.then(() => getExecutionApi(sessionId).getSessionNavigation({ sessionId }))
		.then((navigation) => {
			const current = useTranscriptStore.getState().bySession[sessionId]?.history;
			if (historyOpenEpoch(sessionId) !== opening || current?.generation !== generation) return null;
			return navigation;
		})
		.catch((error: unknown) => {
			if (import.meta.env.DEV) console.debug("Session navigation unavailable", error);
			return null;
		});
}

export function loadOlderHistory(
	sessionId: string,
	beforePrepend?: () => void,
	intentIsCurrent: () => boolean = () => true,
): Promise<void> {
	if (isSessionSynchronizing(sessionId)) return Promise.resolve();
	const history = useTranscriptStore.getState().bySession[sessionId]?.history,
		cursor = history?.cursor;
	if (!history?.hasOlder || !cursor || !intentIsCurrent()) return Promise.resolve();
	const interest = { isCurrent: intentIsCurrent, beforePrepend };
	const opening = historyOpenEpoch(sessionId),
		previous = inFlight.get(sessionId);
	if (
		previous &&
		sameSource(previous.history, history) &&
		previous.cursor === cursor &&
		previous.opening === opening
	) {
		previous.interests.push(interest);
		return previous.promise;
	}
	const interests = [interest];
	// A page may be shared by a newer jump or an ordinary load; discard it only if nobody still wants it.
	const wanted = () => interests.some((entry) => entry.isCurrent());
	const generation = history.generation;
	useTranscriptStore.setState((state) => {
		const current = state.bySession[sessionId];
		if (current?.history !== history) return state;
		return {
			bySession: {
				...state.bySession,
				[sessionId]: { ...current, historyFetch: { generation, cursor, loading: true } },
			},
		};
	});
	const promise = Promise.resolve()
		.then(() => {
			if (!isCurrent(sessionId, opening, history, cursor)) return;
			return getExecutionApi(sessionId).getSessionHistoryPage({ sessionId, cursor });
		})
		.then((page) => {
			if (!page || !isCurrent(sessionId, opening, history, cursor) || !wanted()) return;
			const anchor = interests.findLast((entry) => entry.beforePrepend && entry.isCurrent());
			const installed = installOlderHistory(sessionId, generation, cursor, page, anchor?.beforePrepend);
			const current = useTranscriptStore.getState().bySession[sessionId]?.history;
			if (
				!installed &&
				!isSessionSynchronizing(sessionId) &&
				current?.generation === generation &&
				current.cursor === cursor
			)
				throw new Error("HISTORY_PAGE_STALE: reload the current history baseline");
		})
		.catch((error: unknown) => {
			if (!isCurrent(sessionId, opening, history, cursor) || !wanted()) return;
			useTranscriptStore.setState((state) => {
				const current = state.bySession[sessionId];
				if (current?.history?.generation !== generation || current.history.cursor !== cursor) return state;
				return {
					bySession: {
						...state.bySession,
						[sessionId]: {
							...current,
							historyFetch: {
								generation,
								cursor,
								loading: false,
								error: error instanceof Error ? error.message : String(error),
							},
						},
					},
				};
			});
		})
		.finally(() => {
			if (inFlight.get(sessionId)?.promise !== promise) return;
			inFlight.delete(sessionId);
			if (!isCurrent(sessionId, opening, history, cursor)) return;
			// An abandoned request leaves the original history and cursor ready for manual paging.
			useTranscriptStore.setState((state) => {
				const current = state.bySession[sessionId];
				if (!current?.historyFetch?.loading) return state;
				return { bySession: { ...state.bySession, [sessionId]: { ...current, historyFetch: undefined } } };
			});
		});
	inFlight.set(sessionId, { history, cursor, opening, interests, promise });
	return promise;
}

export async function loadHistoryThrough(
	sessionId: string,
	target: string | ((message: UIMessage) => boolean),
	beforePrepend?: () => void,
	intentIsCurrent: () => boolean = () => true,
): Promise<boolean> {
	const matches =
		typeof target === "string"
			? (message: UIMessage) => "entryId" in message && message.entryId === target
			: target;
	const history = useTranscriptStore.getState().bySession[sessionId]?.history;
	if (!history || !intentIsCurrent() || isSessionSynchronizing(sessionId)) return false;
	const opening = historyOpenEpoch(sessionId);
	const seen = new Set<string>();
	while (isCurrent(sessionId, opening, history) && intentIsCurrent()) {
		const current = useTranscriptStore.getState().bySession[sessionId];
		if (current?.messages.some(matches)) return true;
		if (isInvalidHistoryCursor(current?.historyFetch?.error)) return false;
		const cursor = current?.history?.cursor;
		if (!current?.history?.hasOlder || !cursor || seen.has(cursor)) return false;
		seen.add(cursor);
		const count = current.messages.length;
		await loadOlderHistory(sessionId, beforePrepend, intentIsCurrent);
		if (!isCurrent(sessionId, opening, history) || !intentIsCurrent()) return false;
		const next = useTranscriptStore.getState().bySession[sessionId];
		if (next?.messages.some(matches)) return true;
		if (next?.historyFetch?.error || next?.history?.cursor === cursor || next?.messages.length === count)
			return false;
		await new Promise<void>((resolve) => setTimeout(resolve, 0));
		if (!isCurrent(sessionId, opening, history) || !intentIsCurrent()) return false;
	}
	return false;
}

/** Rebuild the previous page boundary before resuming the original request for an earlier page. */
export async function continueOlderHistory(
	sessionId: string,
	previous: { firstEntryId?: string; pages: number },
	fresh: SessionHistoryWindow,
	intentIsCurrent: () => boolean,
): Promise<void> {
	const opening = historyOpenEpoch(sessionId);
	const wanted = () => isCurrent(sessionId, opening, fresh) && intentIsCurrent();
	while (wanted()) {
		const current = useTranscriptStore.getState().bySession[sessionId];
		const cursor = current?.history?.cursor;
		// A replaced branch can lose the old boundary. Rebuild only the depth the user had loaded, plus one page.
		if (!cursor || current.historyFetch?.error || (current.olderHistoryPages ?? 0) > previous.pages) return;
		const reachedBoundary = current.history?.firstEntryId === previous.firstEntryId;
		await loadOlderHistory(sessionId, undefined, wanted);
		if (reachedBoundary || useTranscriptStore.getState().bySession[sessionId]?.history?.cursor === cursor)
			return;
	}
}
