import {
	type EnvironmentRef,
	environmentEntityRef,
	environmentKey,
	LOCAL_ENVIRONMENT,
	type PendingInteractions,
	type TrustRequest,
} from "@percho/shared";
import { create } from "zustand";
import { getExecutionApi } from "../environment-api";
import { createEventBoundary } from "./session-event-boundary";
import { type SessionEntry, selectTranscript, useTranscriptStore } from "./transcript";

type SessionRequests = Pick<SessionEntry, "pendingPermissions" | "pendingDialogs">;

interface ProjectTrustTarget {
	cwd: string;
}

interface InteractionState {
	trustRequests: TrustRequest[];
	selectedTrustId: string | null;
	foregroundTrustTarget: ProjectTrustTarget | null;
	projectTrustRequestIds: ReadonlySet<string>;
	setTrustTarget(target: ProjectTrustTarget | null): void;
	ready: Record<string, boolean>;
	selectTrust(id: string): void;
	addTrust(request: TrustRequest): void;
	removeTrust(id: string): void;
}
const EMPTY_TRUST_IDS: ReadonlySet<string> = new Set();
export const useInteractionStore = create<InteractionState>((set) => ({
	trustRequests: [],
	selectedTrustId: null,
	foregroundTrustTarget: null,
	projectTrustRequestIds: EMPTY_TRUST_IDS,
	setTrustTarget: (foregroundTrustTarget) => set({ foregroundTrustTarget }),
	ready: {},
	selectTrust: (selectedTrustId) => set({ selectedTrustId }),
	addTrust: (request) =>
		set((state) => ({
			trustRequests: [...state.trustRequests.filter((item) => item.id !== request.id), request],
			projectTrustRequestIds: associateProjectTrustRequests(state.projectTrustRequestIds, [request]),
		})),
	removeTrust: (id) =>
		set((state) => ({
			trustRequests: state.trustRequests.filter((item) => item.id !== id),
			selectedTrustId: state.selectedTrustId === id ? null : state.selectedTrustId,
			projectTrustRequestIds: keepProjectTrustIds(
				state.projectTrustRequestIds,
				(requestId) => requestId !== id,
			),
		})),
}));

const pendingProjectTrust = new Map<ProjectTrustTarget, ReadonlySet<string>>();

/** The runtime deduplicates trust by cwd; requests already present keep their original ownership. */
export function trackProjectTrustRequest(target: ProjectTrustTarget): () => void {
	const { trustRequests } = useInteractionStore.getState();
	const existing = trustRequests.filter((request) => request.cwd === target.cwd).map((request) => request.id);
	pendingProjectTrust.set(target, new Set(existing));
	// Keep tracking after navigation until ensureProjectTrust settles: the request can arrive late.
	return () => pendingProjectTrust.delete(target);
}

function associateProjectTrustRequests(
	previous: ReadonlySet<string>,
	requests: readonly TrustRequest[],
): ReadonlySet<string> {
	let next: Set<string> | undefined;
	for (const [target, existing] of pendingProjectTrust) {
		const request = requests.find((item) => item.cwd === target.cwd && !existing.has(item.id));
		if (!request) continue;
		pendingProjectTrust.delete(target);
		if (previous.has(request.id)) continue;
		next ??= new Set(previous);
		next.add(request.id);
	}
	return next ?? previous;
}

function keepProjectTrustIds(ids: ReadonlySet<string>, keep: (id: string) => boolean): ReadonlySet<string> {
	const retained = [...ids].filter(keep);
	return retained.length === ids.size ? ids : retained.length ? new Set(retained) : EMPTY_TRUST_IDS;
}
const boundary = createEventBoundary();
/** 本机重载恢复期间：本机交互事件也走修订号缓冲（平时直接应用） */
let localRestoring = false;
export function canAnswerInteraction(id: string | null | undefined): boolean {
	if (!id) return false;
	const env = environmentEntityRef(id).environment;
	return env.kind === "local" || useInteractionStore.getState().ready[environmentKey(env)] === true;
}
export function useCanAnswerInteraction(id: string | null | undefined): boolean {
	return useInteractionStore((state) => {
		if (!id) return false;
		const env = environmentEntityRef(id).environment;
		return env.kind === "local" || state.ready[environmentKey(env)] === true;
	});
}
export function invalidateInteractions(environment: EnvironmentRef): void {
	const key = environmentKey(environment);
	useInteractionStore.setState((state) => ({ ready: { ...state.ready, [key]: false } }));
	boundary.beginSessionBaseline(key);
}
export function acceptInteractionEvent(
	environment: EnvironmentRef,
	revision: number | undefined,
	payload: unknown,
	apply: () => void,
): void {
	if (environment.kind === "local" && !localRestoring) {
		apply();
		return;
	}
	if (revision === undefined) return;
	boundary.acceptSessionEvent(environmentKey(environment), revision, payload, apply);
}
export async function synchronizeInteractions(environment: EnvironmentRef): Promise<void> {
	const key = environmentKey(environment);
	const token = boundary.pendingSessionBaselineToken(key) ?? boundary.beginSessionBaseline(key);
	try {
		const snapshot = await getExecutionApi(environment).getPendingInteractions();
		boundary.finishSessionBaseline(key, token, snapshot.revision, () => install(environment, snapshot));
	} catch (error) {
		boundary.failSessionBaseline(key, token);
		throw error;
	}
}
/**
 * 本机页面重载后补回仍在等待的权限审批、提问卡片与信任请求：这些请求只推送一次事件，
 * 重载前到达的会丢，而后端仍在阻塞等待（ask_user 不设超时）。读快照期间本机事件按修订号缓冲，
 * 快照之后的事件（含撤卡）在安装快照后重放，与远程恢复同一套衔接规则。
 */
export async function restoreLocalInteractions(): Promise<void> {
	localRestoring = true;
	try {
		await synchronizeInteractions(LOCAL_ENVIRONMENT);
	} finally {
		localRestoring = false;
	}
}
function install(environment: EnvironmentRef, snapshot: PendingInteractions): void {
	const key = environmentKey(environment),
		belongs = (id: string) => environmentKey(environmentEntityRef(id).environment) === key;
	// Install one authoritative snapshot; clearing and re-adding live requests would replay their arrival to subscribers.
	useTranscriptStore.setState((state) => {
		const pendingBySession = new Map<string, SessionRequests>();
		const requestsFor = (id: string) => {
			const existing = pendingBySession.get(id);
			if (existing) return existing;
			const pending: SessionRequests = { pendingPermissions: [], pendingDialogs: [] };
			pendingBySession.set(id, pending);
			return pending;
		};
		for (const [id, entry] of Object.entries(state.bySession)) {
			if (belongs(id) && (entry.pendingPermissions.length || entry.pendingDialogs.length)) requestsFor(id);
		}
		for (const request of snapshot.permissions)
			requestsFor(request.sessionId).pendingPermissions.push(request);
		for (const request of snapshot.dialogs) requestsFor(request.sessionId).pendingDialogs.push(request);
		if (!pendingBySession.size) return state;
		const bySession = { ...state.bySession };
		for (const [id, pending] of pendingBySession) {
			const current = selectTranscript(state, id);
			bySession[id] = {
				...current,
				...pending,
				phase: pending.pendingPermissions.length ? "awaiting_permission" : current.phase,
			};
		}
		return { bySession };
	});
	useInteractionStore.setState((state) => ({
		trustRequests: [...state.trustRequests.filter((request) => !belongs(request.id)), ...snapshot.trust],
		projectTrustRequestIds: associateProjectTrustRequests(
			keepProjectTrustIds(
				state.projectTrustRequestIds,
				(id) => !belongs(id) || snapshot.trust.some((request) => request.id === id),
			),
			snapshot.trust,
		),
		ready: { ...state.ready, [key]: true },
	}));
}
