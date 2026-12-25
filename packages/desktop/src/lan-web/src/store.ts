import type {
	LanGoalBody,
	LanSnapshot,
	LanSseFrame,
	LanSubmissionReceipt,
	LanTranscriptHistory,
} from "@percho/shared";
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
type HistoryRequest = {
	id: string;
	controller: AbortController;
	recheck: boolean;
	result: Promise<boolean>;
};
let historyRequest: HistoryRequest | undefined;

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
		if (useLanStore.getState().token !== token) {
			selectionVersion++;
			clearLanDrafts();
			set({ ...initialLanState, historyStatus: {}, historyAccess: {}, progressOpen: {}, goalWrites: {} });
		}
		localStorage.setItem(TOKEN_KEY, token);
		set({ token, authFailed: false });
		connect();
	},
	select: (selected) => {
		if (useLanStore.getState().selected !== selected) cancelHistory();
		selectionVersion++;
		if (selected) sessionStorage.setItem(SELECTION_KEY, selected);
		else sessionStorage.removeItem(SELECTION_KEY);
		set((s) => ({
			selected,
			...(selected && s.views[selected]
				? { historyStatus: omit(s.historyStatus, selected), historyAccess: omit(s.historyAccess, selected) }
				: {}),
		}));
	},
	loadTranscript,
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

function cancelHistory() {
	const pending = historyRequest;
	historyRequest = undefined;
	pending?.controller.abort();
}

function omit<T>(record: Record<string, T>, id: string) {
	if (!Object.hasOwn(record, id)) return record;
	const { [id]: _old, ...remaining } = record;
	return remaining;
}

function loadTranscript(id: string, recheck = false): Promise<boolean> {
	const { token, selected, views, transcripts } = useLanStore.getState();
	if (!token || (selected !== null && selected !== id) || views[id])
		return Promise.resolve(Boolean(transcripts[id]));
	if (historyRequest?.id === id) {
		historyRequest.recheck ||= recheck;
		return historyRequest.result;
	}
	cancelHistory();
	const controller = new AbortController();
	const signal = controller.signal;
	const timeout = setTimeout(() => controller.abort(), 10_000);
	const result: Promise<boolean> = Promise.race([
		Promise.resolve().then(read),
		new Promise<false>((resolve) => signal.addEventListener("abort", () => resolve(false), { once: true })),
	]).then((found) => {
		clearTimeout(timeout);
		if (!own()) return false;
		if (signal.aborted && current()) status("unavailable");
		historyRequest = undefined;
		return pending.recheck && !useLanStore.getState().views[id] ? loadTranscript(id) : found;
	});
	const pending: HistoryRequest = { id, controller, recheck: false, result };
	historyRequest = pending;
	const own = () => historyRequest === pending;
	const current = () => own() && !pending.recheck && !useLanStore.getState().views[id];
	const status = (value: Exclude<HistoryStatus, "missing">) =>
		useLanStore.setState((s) =>
			s.historyStatus[id] === "missing"
				? s
				: {
						historyStatus: { ...s.historyStatus, [id]: value },
					},
		);
	return result;

	async function read(): Promise<boolean> {
		if (!own()) return false;
		status("loading");
		try {
			const res = await fetch(
				`/api/sessions/${encodeURIComponent(id)}/transcript?t=${encodeURIComponent(token)}`,
				{ cache: "no-store", signal },
			);
			if (!own() || signal.aborted) return false;
			if (res.status === 401) {
				useLanStore.getState().logout();
				return false;
			}
			if (!current()) return false;
			if (res.status === 404 || res.status === 403) {
				useLanStore.setState((state) => ({
					historyStatus: { ...state.historyStatus, [id]: "missing" },
					transcripts: omit(state.transcripts, id),
					truncated: omit(state.truncated, id),
					historyGoals: omit(state.historyGoals, id),
					historyAccess: omit(state.historyAccess, id),
					goalWrites: omit(state.goalWrites, id),
					pendingPerms: omit(state.pendingPerms, id),
					progressOpen: omit(state.progressOpen, id),
				}));
				return false;
			}
			if (!res.ok) throw new Error(`history ${res.status}`);
			const entry = (await res.json()) as LanTranscriptHistory;
			if (entry.sessionId !== id) throw new Error("history identity mismatch");
			if (!current() || signal.aborted) return false;
			useLanStore.setState((state) => ({
				...seedTranscript(state, entry),
				historyStatus: omit(state.historyStatus, id),
				historyAccess: {
					...state.historyAccess,
					[id]: entry.readOnly ? "read-only" : entry.canContinue ? "continue" : "view-only",
				},
			}));
			return true;
		} catch {
			if (!signal.aborted && current()) status("unavailable");
			return false;
		}
	}
}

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
type SnapshotFlight = {
	controller: AbortController;
	deadline: ReturnType<typeof setTimeout>;
	frames: LanSseFrame[];
	bytes: number;
};
let snapshotFlight: SnapshotFlight | undefined;
let snapshotRequired = true;
let refetchTimer: ReturnType<typeof setTimeout> | undefined;
let lastRefetchAt = -Infinity;
const REFETCH_MIN_INTERVAL_MS = 2500;
const SNAPSHOT_TIMEOUT_MS = 10_000;
const MAX_SEED_FRAMES = 256;
const MAX_SEED_BYTES = 1024 * 1024;
const frameEncoder = new TextEncoder();
/** 最近一次收到任意帧（含 ping 心跳）的时刻；watchdog 判活数据源。 */
let lastFrameAt = 0;
/** 心跳静默超时：超过则判定半开连接，主动断开重连（服务端 PING_MS = 20s） */
const STALE_MS = 50_000;
let watchdogTimer: ReturnType<typeof setInterval> | null = null;

function cancelSnapshot(): void {
	const flight = snapshotFlight;
	snapshotFlight = undefined;
	if (!flight) return;
	clearTimeout(flight.deadline);
	flight.frames.length = 0;
	flight.controller.abort();
}

function retrySnapshot(): void {
	cancelSnapshot();
	snapshotRequired = true;
	useLanStore.setState({ status: "reconnecting" });
	scheduleSnapshotRefetch();
}

async function fetchSnapshot(): Promise<void> {
	const { token, goalWrites: checkingAtStart } = useLanStore.getState();
	const controller = new AbortController();
	const flight: SnapshotFlight = {
		controller,
		deadline: setTimeout(retrySnapshot, SNAPSHOT_TIMEOUT_MS),
		frames: [],
		bytes: 0,
	};
	snapshotFlight = flight;
	lastRefetchAt = Date.now();
	snapshotRequired = false;
	try {
		const res = await fetch(`/api/snapshot?t=${encodeURIComponent(token)}`, {
			cache: "no-store",
			signal: controller.signal,
		});
		if (snapshotFlight !== flight) return;
		if (res.status === 401) {
			useLanStore.getState().logout();
			return;
		}
		if (!res.ok) throw new Error(`snapshot ${res.status}`);
		const snap = (await res.json()) as LanSnapshot;
		if (snapshotFlight !== flight) return;
		const state = useLanStore.getState();
		let next = { ...state, ...seedSessions(state, snap) };
		for (const frame of flight.frames) {
			if (needsBaseline(next, frame)) {
				retrySnapshot();
				return;
			}
			next = { ...next, ...applyFrame(next, frame) };
		}
		// A pre-handshake baseline or a baseline started before a later write cannot confirm it.
		let goalWrites = next.goalWrites;
		if (streamOpen && !snapshotRequired) {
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
		}
		useLanStore.setState({
			...next,
			goalWrites,
			serverClockOffset: snap.serverTime - Date.now(),
			...(streamOpen && !snapshotRequired ? { status: "connected" as const } : {}),
			...retireLiveHistory(next),
		});
		if (next.selected && !next.views[next.selected]) void loadTranscript(next.selected, true);
		void restoreSelection();
	} catch {
		if (snapshotFlight === flight) retrySnapshot();
	} finally {
		if (snapshotFlight === flight) {
			snapshotFlight = undefined;
			clearTimeout(flight.deadline);
			if (snapshotRequired) scheduleSnapshotRefetch({ immediate: true });
		}
	}
}

async function restoreSelection() {
	const id = sessionStorage.getItem(SELECTION_KEY);
	const state = useLanStore.getState();
	if (!id || state.selected) return;
	const version = selectionVersion;
	const connection = connectionVersion;
	const found = Boolean(state.transcripts[id]) || (await state.loadTranscript(id));
	if (version !== selectionVersion || connection !== connectionVersion) return;
	if (found) state.select(id);
	else if (useLanStore.getState().historyStatus[id] === "missing") state.select(null);
}

function onFrame(name: string, data: string): void {
	const flight = snapshotFlight;
	// The next snapshot includes prior changes, but a revocation must hide composer immediately.
	if (!flight && snapshotRequired && name !== "control") return;
	if (flight) {
		if (flight.frames.length >= MAX_SEED_FRAMES || data.length > MAX_SEED_BYTES - flight.bytes) {
			retrySnapshot();
			return;
		}
		flight.bytes += frameEncoder.encode(data).byteLength;
		if (flight.bytes > MAX_SEED_BYTES) {
			retrySnapshot();
			return;
		}
	}
	const frame = { event: name, data: JSON.parse(data) } as LanSseFrame;
	if ((flight || snapshotRequired) && frame.event === "control" && !frame.data.remoteControl) {
		useLanStore.setState({ remoteControl: false });
	}
	if (flight) {
		flight.frames.push(frame);
		return;
	}
	if (snapshotRequired) return;
	// A historical message list is not a live baseline. Use the server's projection
	// when the first live frame for a newly opened session arrives.
	if (needsBaseline(useLanStore.getState(), frame)) {
		retrySnapshot();
		return;
	}
	const previous = useLanStore.getState();
	const delta = applyFrame(previous, frame);
	const next = { ...previous, ...delta };
	useLanStore.setState({ ...delta, ...retireLiveHistory(next) });
	const id = previous.selected;
	if (
		id &&
		!next.views[id] &&
		(delta.list || (delta.views && frame.event === "view" && frame.data.sessionId === id))
	) {
		// The list may be paginated; only the single-session endpoint can confirm missing history.
		void loadTranscript(id, true);
	}
}

function retireLiveHistory(state: LanStore): Partial<LanStore> {
	const id = state.selected;
	if (!id || !state.views[id]) return {};
	if (historyRequest?.id === id) cancelHistory();
	return {
		historyStatus: omit(state.historyStatus, id),
		historyAccess: omit(state.historyAccess, id),
	};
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
	if (!stream || refetchTimer || snapshotFlight) return;
	const wait = opts?.immediate ? 0 : Math.max(300, REFETCH_MIN_INTERVAL_MS - (Date.now() - lastRefetchAt));
	refetchTimer = setTimeout(() => {
		refetchTimer = undefined;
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
	cancelSnapshot();
	cancelHistory();
	lastRefetchAt = -Infinity;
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
	lastFrameAt = Date.now();
	stream = new EventSource(`/api/stream?t=${encodeURIComponent(token)}`);
	void fetchSnapshot();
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
		// Let the initial HTTP request report a rejected token even if SSE errors first.
		if (!useLanStore.getState().seeded && snapshotFlight) {
			snapshotRequired = true;
			return;
		}
		retrySnapshot();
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
				onFrame(name, (e as MessageEvent<string>).data);
			} catch {
				retrySnapshot();
			}
		});
	}
	startWatchdog();
}

/** 心跳 watchdog：连接打开但超时无任何帧（含 ping）→ 判定半开连接，主动断开重建。 */
function startWatchdog(): void {
	stopWatchdog();
	watchdogTimer = setInterval(() => {
		if (!stream) return;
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
