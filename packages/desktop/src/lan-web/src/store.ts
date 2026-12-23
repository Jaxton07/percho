import type { LanGoalBody, LanSseFrame, LanSubmissionReceipt, LanTranscriptHistory } from "@percho/shared";
import { create } from "zustand";
import { clearLanDrafts } from "./drafts";
import { applyFrame, initialLanState, type LanAppState, seedSessions, seedTranscript } from "./store-pure";

export type { LanAppState } from "./store-pure";

const TOKEN_KEY = "percho-lan-token";
const SELECTION_KEY = "percho-lan-selection";

type HistoryStatus = "loading" | "missing" | "unavailable";
type ProgressPanel = "todo" | "goal";
type GoalWrite = LanGoalBody &
	({ state: "sending" | "failed" | "unknown" } | { state: "refreshing"; uncertain: boolean });
let selectionVersion = 0;
let connectionVersion = 0;
const historyRequests = new Map<string, Promise<boolean>>();

interface LanStore extends LanAppState {
	/** 401 → 清 token 回输入页，并置 authFailed（TokenGate 展示「令牌无效」）。 */
	logout: () => void;
	setToken: (token: string) => void;
	select: (sessionId: string | null) => void;
	/** 历史会话按需拉 transcript（无种子时由 ChatView 触发）。 */
	historyStatus: Record<string, HistoryStatus>;
	historyAccess: Record<string, "read-only" | "continue" | "view-only">;
	progressOpen: Record<string, Partial<Record<ProgressPanel, boolean>>>;
	toggleProgress: (sessionId: string, panel: ProgressPanel) => void;
	goalWrites: Record<string, GoalWrite>;
	serverClockOffset: number;
	changeGoal: (sessionId: string, body: LanGoalBody) => Promise<void>;
	loadTranscript: (sessionId: string) => Promise<boolean>;
	sendPrompt: (
		sessionId: string,
		text: string,
		submissionId: string,
	) => Promise<LanSubmissionReceipt | undefined>;
	sendProjectPrompt: (
		projectId: string,
		text: string,
		submissionId: string,
		draftId: string,
	) => Promise<LanSubmissionReceipt | undefined>;
	readSubmission: (submissionId: string) => Promise<LanSubmissionReceipt | undefined>;
	abortSession: (sessionId: string) => Promise<string | null>;
	respondPermission: (requestId: string, answer: "allowOnce" | "deny") => Promise<string | null>;
}

export const useLanStore = create<LanStore>((set) => ({
	...initialLanState,
	token: new URLSearchParams(location.search).get("t") ?? localStorage.getItem(TOKEN_KEY) ?? "",
	historyStatus: {},
	historyAccess: {},
	progressOpen: {},
	goalWrites: {},
	serverClockOffset: 0,
	changeGoal,
	toggleProgress: (id, panel) =>
		set(({ progressOpen }) => ({
			progressOpen: { ...progressOpen, [id]: { ...progressOpen[id], [panel]: !progressOpen[id]?.[panel] } },
		})),
	logout: () => {
		disconnect();
		selectionVersion++;
		localStorage.removeItem(TOKEN_KEY);
		sessionStorage.removeItem(SELECTION_KEY);
		clearLanDrafts();
		historyRequests.clear();
		set({
			...initialLanState,
			historyStatus: {},
			historyAccess: {},
			progressOpen: {},
			goalWrites: {},
			serverClockOffset: 0,
			authFailed: true,
		});
	},
	setToken: (token) => {
		localStorage.setItem(TOKEN_KEY, token);
		set({ token, authFailed: false });
		connect();
	},
	select: (selected) => {
		selectionVersion++;
		if (selected) sessionStorage.setItem(SELECTION_KEY, selected);
		else sessionStorage.removeItem(SELECTION_KEY);
		set({ selected });
	},
	loadTranscript: (sessionId) => {
		const pending = historyRequests.get(sessionId);
		if (pending) return pending;
		const flight = load();
		historyRequests.set(sessionId, flight);
		void flight.finally(() => {
			if (historyRequests.get(sessionId) === flight) historyRequests.delete(sessionId);
		});
		return flight;

		async function load() {
			const token = useLanStore.getState().token;
			const current = () => useLanStore.getState().token === token;
			const status = (value: HistoryStatus) =>
				set((s) => ({ historyStatus: { ...s.historyStatus, [sessionId]: value } }));
			status("loading");
			try {
				const res = await fetch(
					`/api/sessions/${encodeURIComponent(sessionId)}/transcript?t=${encodeURIComponent(token)}`,
					{ cache: "no-store" },
				);
				if (!current()) return false;
				if (res.status === 401) {
					useLanStore.getState().logout();
					return false;
				}
				if (!res.ok) {
					const missing = res.status === 404 || res.status === 403;
					status(missing ? "missing" : "unavailable");
					if (missing) set((state) => ({ historyGoals: { ...state.historyGoals, [sessionId]: null } }));
					return false;
				}
				const entry = (await res.json()) as LanTranscriptHistory;
				if (!current() || entry.sessionId !== sessionId) return false;
				set((state) => ({
					...seedTranscript(state, entry),
					historyAccess: {
						...state.historyAccess,
						[sessionId]: entry.readOnly ? "read-only" : entry.canContinue ? "continue" : "view-only",
					},
				}));
				return true;
			} catch {
				if (current()) status("unavailable");
				return false;
			}
		}
	},
	sendPrompt: (sessionId, text, submissionId) =>
		submit(`/api/sessions/${encodeURIComponent(sessionId)}/prompt`, { text, submissionId }),
	sendProjectPrompt: (projectId, text, submissionId, draftId) =>
		submit(`/api/projects/${encodeURIComponent(projectId)}/prompt`, { text, submissionId, draftId }),
	readSubmission: (id) => readSubmission(id),
	abortSession: async (sessionId) => {
		const res = await postApi(`/api/sessions/${encodeURIComponent(sessionId)}/abort`, {});
		return res;
	},
	respondPermission: async (requestId, answer) => {
		const res = await postApi(`/api/permissions/${encodeURIComponent(requestId)}/respond`, { answer });
		return res;
	},
}));

async function request(path: string, body?: unknown) {
	const { token, status, remoteControl } = useLanStore.getState();
	if (body !== undefined && (status !== "connected" || !remoteControl))
		return new Response(JSON.stringify({ error: "remote control disabled" }), { status: 403 });
	const response = await fetch(path, {
		method: body === undefined ? "GET" : "POST",
		headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
		body: body === undefined ? undefined : JSON.stringify(body),
		cache: "no-store",
		signal: AbortSignal.timeout?.(30_000),
	});
	if (useLanStore.getState().token !== token) throw new Error("access changed");
	if (response.status === 401) useLanStore.getState().logout();
	return response;
}

async function readSubmission(id: string): Promise<LanSubmissionReceipt | undefined> {
	try {
		const res = await request(`/api/submissions/${id}`);
		return res.ok ? reconcileReceipt(await res.json()) : undefined;
	} catch {
		return undefined;
	}
}

async function submit(
	path: string,
	body: { text: string; submissionId: string; draftId?: string },
): Promise<LanSubmissionReceipt | undefined> {
	try {
		const res = await request(path, body);
		const data = await res.json();
		if (data.state === "accepted" || data.state === "rejected") return reconcileReceipt(data);
		if (res.status >= 400 && res.status < 500)
			return { state: "rejected", error: data.error ?? "prompt failed" };
	} catch {
		// A failed HTTP exchange does not prove that the backend did not accept the message.
	}
	return readSubmission(body.submissionId);
}

function reconcileReceipt(receipt: LanSubmissionReceipt): LanSubmissionReceipt {
	if (receipt.state === "accepted" && !useLanStore.getState().views[receipt.sessionId]) {
		// A quick first reply can arrive while the new view is still being seeded.
		snapshotRequired = true;
		scheduleSnapshotRefetch({ immediate: true });
	}
	return receipt;
}

async function postApi(path: string, body: unknown): Promise<string | null> {
	try {
		const res = await request(path, body);
		if (res.ok) return null;
		const data = (await res.json().catch(() => null)) as { error?: string } | null;
		return data?.error ?? `error ${res.status}`;
	} catch {
		return "network error";
	}
}

async function changeGoal(sessionId: string, body: LanGoalBody): Promise<void> {
	const initial = useLanStore.getState();
	const goal = initial.views[sessionId]?.goal;
	const previous = initial.goalWrites[sessionId];
	if (
		initial.selected !== sessionId ||
		initial.status !== "connected" ||
		!initial.remoteControl ||
		!goal?.canControl ||
		goal.id !== body.goalId ||
		body.action !== (goal.status === "active" ? "pause" : "resume") ||
		previous?.state === "sending" ||
		previous?.state === "refreshing"
	)
		return;
	const sending: GoalWrite = { ...body, state: "sending" };
	useLanStore.setState({ goalWrites: { ...initial.goalWrites, [sessionId]: sending } });
	let result: { ok: true } | { ok: false; uncertain: boolean };
	try {
		const response = await request(`/api/sessions/${encodeURIComponent(sessionId)}/goal`, body);
		result = response.ok ? { ok: true } : { ok: false, uncertain: response.status >= 500 };
	} catch {
		result = { ok: false, uncertain: true };
	}
	const current = useLanStore.getState();
	if (current.goalWrites[sessionId] !== sending) return;
	const next: GoalWrite =
		!result.ok && !result.uncertain
			? { ...body, state: "failed" }
			: { ...body, state: "refreshing", uncertain: !result.ok };
	useLanStore.setState({ goalWrites: { ...current.goalWrites, [sessionId]: next } });
	if (next.state === "refreshing") {
		// Reconcile from a snapshot started after the response, even when one is already in flight.
		snapshotRequired = true;
		scheduleSnapshotRefetch({ immediate: true });
	}
}

let stream: EventSource | null = null;
let streamOpen = false;
let snapshotInFlight = false;
let snapshotRequired = true;
/** 快照种子完成前到达的帧缓冲（seed 后按 seq 过滤回放）。 */
let preSeedFrames: LanSseFrame[] = [];
/** 未知会话活动触发的快照重拉防抖（服务端种子竞态自愈，见 IMPL-NOTES 阶段 4）。 */
let refetchTimer: ReturnType<typeof setTimeout> | undefined;
/** 快照重拉最小间隔（unknown 会话自愈风暴防护；immediate 边界帧不受限） */
let lastRefetchAt = 0;
const REFETCH_MIN_INTERVAL_MS = 2500;
/** 最近一次收到任意帧（含 ping 心跳）的时刻；watchdog 判活数据源。 */
let lastFrameAt = 0;
/** 心跳静默超时：超过则判定半开连接，主动断开重连（服务端 PING_MS = 20s） */
const STALE_MS = 50_000;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

async function fetchSnapshot(): Promise<void> {
	const { token, goalWrites: checkingAtStart } = useLanStore.getState();
	const generation = connectionVersion;
	snapshotRequired = false;
	try {
		const res = await fetch(`/api/snapshot?t=${encodeURIComponent(token)}`, { cache: "no-store" });
		if (generation !== connectionVersion) return;
		if (res.status === 401) {
			useLanStore.getState().logout();
			return;
		}
		if (!res.ok) throw new Error(`snapshot ${res.status}`);
		const snap = await res.json();
		if (generation !== connectionVersion) return;
		const buffered = preSeedFrames;
		preSeedFrames = [];
		useLanStore.setState((state) => {
			let next = { ...state, ...seedSessions(state, snap) };
			for (const frame of buffered) {
				if (needsBaseline(next, frame)) snapshotRequired = true;
				else next = { ...next, ...applyFrame(next, frame) };
			}
			let goalWrites = next.goalWrites;
			for (const [id, write] of Object.entries(checkingAtStart)) {
				if (write.state !== "refreshing" || goalWrites[id] !== write) continue;
				if (goalWrites === next.goalWrites) goalWrites = { ...goalWrites };
				const goal = next.views[id]?.goal;
				const confirmed =
					goal?.id === write.goalId &&
					(write.action === "pause" ? goal.status === "paused" : goal.status === "active");
				if (write.uncertain && !confirmed && goal?.id === write.goalId)
					goalWrites[id] = { goalId: write.goalId, action: write.action, state: "unknown" };
				else delete goalWrites[id];
			}
			return {
				...next,
				goalWrites,
				serverClockOffset: snap.serverTime - Date.now(),
				...(streamOpen && !snapshotRequired ? { status: "connected" as const } : {}),
			};
		});
		const current = useLanStore.getState();
		if (current.selected && !current.views[current.selected]) void current.loadTranscript(current.selected);
		void restoreSelection();
	} catch {
		if (generation === connectionVersion) {
			snapshotRequired = true;
			useLanStore.setState({ status: "reconnecting" });
		}
	} finally {
		if (generation === connectionVersion) {
			snapshotInFlight = false;
			if (streamOpen && snapshotRequired) scheduleSnapshotRefetch();
		}
	}
}

async function restoreSelection() {
	const id = sessionStorage.getItem(SELECTION_KEY);
	const state = useLanStore.getState();
	if (!id || state.selected) return;
	const version = selectionVersion;
	const found = Boolean(state.transcripts[id]) || (await state.loadTranscript(id));
	if (version !== selectionVersion) return;
	if (found) state.select(id);
	else if (useLanStore.getState().historyStatus[id] === "missing") state.select(null);
}

function onFrame(frame: LanSseFrame): void {
	if (snapshotInFlight || !useLanStore.getState().seeded) {
		if (frame.event === "control") useLanStore.setState((state) => applyFrame(state, frame));
		preSeedFrames.push(frame);
		return;
	}
	// A historical message list is not a live baseline. Use the server's projection
	// when the first live frame for a newly opened session arrives.
	if (needsBaseline(useLanStore.getState(), frame)) {
		scheduleSnapshotRefetch();
		return;
	}
	const previous = useLanStore.getState();
	const delta = applyFrame(previous, frame);
	useLanStore.setState(delta);
	const id = previous.selected;
	if (!id) return;
	const unloaded =
		frame.event === "view" && frame.data.unloaded && frame.data.sessionId === id && delta.views;
	const changedDirectory =
		frame.event === "list" && delta.list && !previous.views[id] && previous.historyGoals[id];
	// The list may be paginated. An omitted row alone cannot authorize hiding or keeping its Goal:
	// let the single-session endpoint confirm access and supply a current historical projection.
	if (unloaded || changedDirectory) void previous.loadTranscript(id);
}

function needsBaseline(state: LanAppState, frame: LanSseFrame) {
	if (frame.event !== "event" && frame.event !== "view" && frame.event !== "perm") return false;
	if (
		frame.event === "view" &&
		(frame.data.unloaded || frame.data.seq <= (state.viewSeq[frame.data.sessionId] ?? 0))
	)
		return false;
	return frame.data.seq > state.snapshotSeq && !state.views[frame.data.sessionId];
}

function scheduleSnapshotRefetch(opts?: { immediate?: boolean }): void {
	if (refetchTimer || snapshotInFlight) return;
	const wait = opts?.immediate ? 0 : Math.max(300, REFETCH_MIN_INTERVAL_MS - (Date.now() - lastRefetchAt));
	refetchTimer = setTimeout(() => {
		refetchTimer = undefined;
		if (snapshotInFlight) return;
		snapshotInFlight = true;
		preSeedFrames = [];
		lastRefetchAt = Date.now();
		void fetchSnapshot();
	}, wait);
}

/** 建立/重建 SSE 连接（token 变化、logout、watchdog 判死时调用）。无 token 时停在输入页。 */
export function disconnect(): void {
	connectionVersion++;
	stream?.close();
	stream = null;
	clearTimeout(refetchTimer);
	refetchTimer = undefined;
	streamOpen = false;
	snapshotRequired = true;
	snapshotInFlight = false;
	preSeedFrames = [];
	stopWatchdog();
}

export function connect(): void {
	disconnect();
	const generation = connectionVersion;
	const token = useLanStore.getState().token;
	if (!token) {
		useLanStore.setState({ status: "token" });
		stopWatchdog();
		return;
	}
	useLanStore.setState({ status: "connecting" });
	snapshotInFlight = true;
	preSeedFrames = [];
	lastFrameAt = Date.now();
	void fetchSnapshot();
	stream = new EventSource(`/api/stream?t=${encodeURIComponent(token)}`);
	stream.onopen = () => {
		if (generation !== connectionVersion) return;
		lastFrameAt = Date.now();
		streamOpen = true;
		// The optimistic HTTP snapshot validates access early. A baseline fetched after
		// this handshake covers anything emitted before SSE was listening.
		snapshotRequired = true;
		scheduleSnapshotRefetch({ immediate: true });
	};
	stream.onerror = () => {
		if (generation !== connectionVersion) return;
		streamOpen = false;
		snapshotRequired = true;
		useLanStore.setState({ status: "reconnecting" });
		scheduleSnapshotRefetch({ immediate: true });
	};
	stream.addEventListener("access_revoked", () => {
		if (generation === connectionVersion) useLanStore.getState().logout();
	});
	for (const name of ["view", "list", "control", "event", "perm", "perm_resolved", "ping"] as const) {
		stream.addEventListener(name, (e) => {
			if (generation !== connectionVersion) return;
			lastFrameAt = Date.now();
			if (name === "ping") return;
			try {
				onFrame({ event: name, data: JSON.parse((e as MessageEvent).data) } as LanSseFrame);
			} catch {
				// 坏帧忽略，重连快照兜底
			}
		});
	}
	startWatchdog();
}

/** 心跳 watchdog：连接打开但超时无任何帧（含 ping）→ 判定半开连接，主动断开重建。 */
function startWatchdog(): void {
	stopWatchdog();
	watchdogTimer = setInterval(() => {
		if (!stream || useLanStore.getState().status !== "connected") return;
		if (Date.now() - lastFrameAt > STALE_MS) {
			// 状态切 connecting + 主动重连（服务端 20s 心跳不可达即已死，不必等 TCP 超时）
			useLanStore.setState({ status: "connecting" });
			connect();
		}
	}, 5000);
}

function stopWatchdog(): void {
	if (watchdogTimer) clearInterval(watchdogTimer);
	watchdogTimer = null;
}
