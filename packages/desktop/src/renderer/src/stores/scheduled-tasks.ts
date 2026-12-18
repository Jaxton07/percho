import {
	LOCAL_ENVIRONMENT,
	type ScheduleCommand,
	type ScheduledPlan,
	type ScheduleRun,
	type ScheduleSession,
	type ScheduleSettings,
	type ScheduleSnapshot,
	scheduledSessionOwners,
} from "@percho/shared";
import { create } from "zustand";
import { getExecutionApi } from "../environment-api";
import {
	claimActivation,
	currentNavigationToken,
	currentUserIntentToken,
	noteUserIntent,
	subscribeNavigation,
} from "./session-navigation";
import { useSessionsStore } from "./sessions";
import { pushToast } from "./toasts";

export const EMPTY_SCHEDULE: ScheduleSnapshot = { plans: [], runs: [], proposals: [] };
export type ScheduledDestination =
	| { page: "plans"; focusPlanId?: string }
	| { page: "history"; planId: string; returnFocus?: HTMLElement }
	| {
			page: "chat";
			sessionId: string;
			from: { page: "plans" } | { page: "history"; planId: string; returnFocus?: HTMLElement };
			returnFocus?: HTMLElement;
			runId?: string;
			fromNotification?: boolean;
			preparingRunId?: string;
	  };

interface ScheduledTasksState {
	snapshot: ScheduleSnapshot;
	ownedSessions: ReadonlySet<string>;
	destination: ScheduledDestination | null;
	failed: boolean;
	ready: boolean;
	checkingTrust: boolean;
	unavailable: { runId: string; reason: ScheduledUnavailable } | null;
}

export const useScheduledTasksStore = create<ScheduledTasksState>(() => ({
	snapshot: EMPTY_SCHEDULE,
	ownedSessions: new Set(),
	destination: null,
	failed: false,
	ready: false,
	checkingTrust: false,
	unavailable: null,
}));

const api = () => getExecutionApi(LOCAL_ENVIRONMENT);
const plansPage = { page: "plans" } as const;
let revision = 0;
let accepted = 0;

function settingsForSessions(snapshot: ScheduleSnapshot) {
	const owned = new Map<string, ScheduleSettings | undefined>();
	for (const [id, plan] of scheduledSessionOwners(snapshot)) {
		owned.set(id, plan.status === "deleted" ? undefined : plan.settings);
	}
	return owned;
}

function applySettings(
	owned: ReadonlyMap<string, ScheduleSettings | undefined>,
	previous?: ReadonlyMap<string, ScheduleSettings | undefined>,
) {
	const changed = (a: ScheduleSettings, b?: ScheduleSettings) =>
		!b ||
		a.provider !== b.provider ||
		a.modelId !== b.modelId ||
		a.permission !== b.permission ||
		a.thinkingLevel !== b.thinkingLevel;
	useSessionsStore.setState((state) => {
		let any = false;
		let permissionModes = state.permissionModes;
		const sessions = state.sessions.map((session) => {
			const settings = owned.get(session.sessionId);
			// Run updates alone must not replace optimistic settings currently being submitted by the composer.
			if (!settings || !changed(settings, previous?.get(session.sessionId))) return session;
			any = true;
			if (permissionModes === state.permissionModes) permissionModes = { ...permissionModes };
			if (settings.permission === "default") delete permissionModes[session.sessionId];
			else permissionModes[session.sessionId] = settings.permission;
			return {
				...session,
				model: { provider: settings.provider, modelId: settings.modelId },
				thinkingLevel: settings.thinkingLevel,
			};
		});
		return any ? { sessions, permissionModes } : state;
	});
}

function accept(snapshot: ScheduleSnapshot, request: number) {
	if (request < accepted) return;
	accepted = request;
	const previous = useScheduledTasksStore.getState();
	const owned = settingsForSessions(snapshot);
	const ids =
		previous.ownedSessions.size === owned.size && [...previous.ownedSessions].every((id) => owned.has(id))
			? previous.ownedSessions
			: new Set(owned.keys());
	applySettings(owned, settingsForSessions(previous.snapshot));
	useScheduledTasksStore.setState({ snapshot, ownedSessions: ids, ready: true, failed: false });
}

export async function refreshScheduledTasks() {
	const request = ++revision;
	try {
		accept(await api().getSchedule(), request);
	} catch (error) {
		if (request >= accepted) useScheduledTasksStore.setState({ failed: true });
		console.error("Could not read scheduled tasks", error);
	}
}

export async function ensureScheduledProjectTrust(cwd: string) {
	useScheduledTasksStore.setState({ checkingTrust: true });
	try {
		return await api().ensureProjectTrust({ cwd });
	} finally {
		useScheduledTasksStore.setState({ checkingTrust: false });
	}
}

export async function commandScheduledTask(command: ScheduleCommand) {
	const request = ++revision;
	const { applied, ...snapshot } = await api().scheduleCommand({ command });
	accept(snapshot, request);
	// Return the command receipt even if a newer refresh already supplied the rendered snapshot.
	return { ...snapshot, applied };
}

let ownNavigation = { activation: -1, intent: -1 };
const takeOwnership = () => {
	ownNavigation = { activation: currentNavigationToken(), intent: currentUserIntentToken() };
	return ownNavigation;
};
const isCurrent = (owner = ownNavigation) =>
	owner === ownNavigation &&
	owner.activation === currentNavigationToken() &&
	owner.intent === currentUserIntentToken();

function startNavigation() {
	noteUserIntent();
	claimActivation();
	return takeOwnership();
}

export function initScheduledTasks() {
	const off = api().onScheduleChanged(() => void refreshScheduledTasks());
	const offNavigation = subscribeNavigation(() => {
		queueMicrotask(() => {
			if (!isCurrent() && useScheduledTasksStore.getState().destination)
				useScheduledTasksStore.setState({ destination: null, unavailable: null });
		});
	});
	void refreshScheduledTasks();
	return () => {
		off();
		offNavigation();
	};
}

export function openScheduledPlans() {
	startNavigation();
	useScheduledTasksStore.setState({ destination: plansPage, unavailable: null });
}

export async function openScheduledPlan(planId: string) {
	const owner = startNavigation();
	const findPlan = () => useScheduledTasksStore.getState().snapshot.plans.find((item) => item.id === planId);
	let plan = findPlan();
	if (!plan) {
		// A refresh begun before the save finished can temporarily win over its command snapshot.
		await refreshScheduledTasks();
		if (!isCurrent(owner)) return;
		plan = findPlan();
	}
	if (!plan || plan.status === "deleted") {
		pushToast("warning", "scheduledTasks.notFound");
		return;
	}
	useScheduledTasksStore.setState({ destination: { page: "plans", focusPlanId: planId }, unavailable: null });
}

export function openScheduledHistory(planId: string, returnFocus?: HTMLElement) {
	startNavigation();
	useScheduledTasksStore.setState({
		destination: { page: "history", planId, returnFocus },
		unavailable: null,
	});
}

export function returnFromScheduledPage() {
	const destination = useScheduledTasksStore.getState().destination;
	if (!destination || destination.page === "plans") return;
	startNavigation();
	useScheduledTasksStore.setState({
		destination: destination.page === "chat" ? destination.from : plansPage,
		unavailable: null,
	});
	const focus = destination.returnFocus;
	requestAnimationFrame(() => {
		if (focus?.isConnected && !focus.closest("[inert]")) focus.focus({ preventScroll: true });
	});
}

export type ScheduledUnavailable = "noSession" | "noTurn" | "archived" | "missing" | "unavailable";

export function scheduledRunUnavailable(run: ScheduleRun): ScheduledUnavailable | undefined {
	if (!run.session) return "noSession";
	const live = run.status === "queued" || run.status === "running" || run.status === "approval";
	if (!live && !run.entryId && run.messageTimestamp === undefined) return "noTurn";
}

export async function verifyScheduledSessions(sessions: ScheduleSession[]) {
	const result = new Map<string, ScheduledUnavailable | null>();
	const stored = new Map<string, ScheduleSession>();
	for (const session of sessions) {
		if (session.preparingRunId) result.set(session.sessionId, null);
		else stored.set(session.sessionId, session);
	}
	const unique = [...stored.values()];
	for (let offset = 0; offset < unique.length; offset += 100) {
		const references = unique.slice(offset, offset + 100);
		const checks = await api().verifySessionCatalog({ references });
		for (const session of references) {
			const check = checks.find(({ reference }) => reference.sessionId === session.sessionId);
			const verdict = check?.status;
			result.set(
				session.sessionId,
				check?.status === "present" &&
					check.meta?.sessionId === session.sessionId &&
					check.meta.sessionFile === session.sessionFile
					? null
					: verdict === "archived" || verdict === "missing"
						? verdict
						: "unavailable",
			);
		}
	}
	return result;
}

async function openChat(
	plan: ScheduledPlan,
	session: ScheduleSession | undefined,
	from: Extract<ScheduledDestination, { page: "plans" | "history" }>,
	returnFocus?: HTMLElement,
	run?: ScheduleRun,
	owner = startNavigation(),
) {
	const fail = (reason: ScheduledUnavailable) => {
		useScheduledTasksStore.setState({
			destination: from,
			unavailable: run && from.page === "history" ? { runId: run.id, reason } : null,
		});
		pushToast("warning", `scheduledTasks.${reason}`);
	};
	const unavailable = run ? scheduledRunUnavailable(run) : undefined;
	if (unavailable || !session) {
		fail(unavailable ?? "noSession");
		return;
	}
	if (session.preparingRunId) {
		// Do not ask the catalog to verify a planned path, or join an open
		// flight blocked on the very dialog the user is trying to answer.
		const destination: ScheduledDestination = {
			page: "chat",
			from,
			returnFocus,
			sessionId: session.sessionId,
			preparingRunId: session.preparingRunId,
			runId: run?.id,
		};
		useScheduledTasksStore.setState({ destination, unavailable: null });
		const follow = (state: ScheduledTasksState) => {
			if (state.destination !== destination || !isCurrent(owner)) return off();
			const next = state.snapshot.runs.find(
				(item) => item.id === destination.preparingRunId && item.planId === plan.id,
			);
			if (
				!next?.session ||
				next.session.sessionId !== session.sessionId ||
				next.session.sessionFile !== session.sessionFile
			) {
				off();
				return fail("noSession");
			}
			if (next.session.preparingRunId) return;
			off();
			const reason = scheduledRunUnavailable(next);
			if (reason) return fail(reason);
			void openChat(plan, next.session, from, returnFocus, run ? next : undefined, owner);
		};
		const off = useScheduledTasksStore.subscribe(follow);
		follow(useScheduledTasksStore.getState());
		return;
	}
	try {
		const verified = await verifyScheduledSessions([session]);
		if (!isCurrent(owner)) return;
		const reason = verified.get(session.sessionId);
		if (reason) {
			fail(reason);
			return;
		}
		const opening = useSessionsStore
			.getState()
			.openFromHistory(session.sessionFile, (meta) => meta.sessionId === session.sessionId);
		owner = takeOwnership();
		const result = await opening;
		if (!isCurrent(owner)) return;
		if (!result.ok || !result.latest) {
			fail("unavailable");
			return;
		}
		// The session loader can install SDK metadata asynchronously. Use the latest plan, not the historical run's settings.
		const latest = useScheduledTasksStore.getState().snapshot.plans.find((entry) => entry.id === plan.id);
		if (latest?.status !== "deleted" && latest?.mode !== "wake" && latest?.settings)
			applySettings(new Map([[session.sessionId, latest.settings]]));
		useScheduledTasksStore.setState({
			destination: {
				page: "chat",
				sessionId: session.sessionId,
				from,
				runId: run?.id,
				returnFocus,
				fromNotification: Boolean(run && !returnFocus),
			},
			unavailable: null,
		});
	} catch {
		if (isCurrent(owner)) fail("unavailable");
	}
}

export async function openScheduledPlanChat(planId: string, session: ScheduleSession, trigger: HTMLElement) {
	const plan = useScheduledTasksStore.getState().snapshot.plans.find((entry) => entry.id === planId);
	if (plan) await openChat(plan, session, plansPage, trigger);
}

export async function openScheduledRun(planId: string, runId: string, trigger?: HTMLElement) {
	let { snapshot, destination } = useScheduledTasksStore.getState();
	const owner = startNavigation();
	// Native notices can arrive before the first snapshot or before its change notification.
	if (!snapshot.runs.some((run) => run.id === runId && run.planId === planId)) {
		await refreshScheduledTasks();
		if (!isCurrent(owner)) return;
		({ snapshot, destination } = useScheduledTasksStore.getState());
	}
	const plan = snapshot.plans.find((entry) => entry.id === planId);
	const run = snapshot.runs.find((entry) => entry.id === runId && entry.planId === planId);
	if (!plan || !run) {
		pushToast("warning", "scheduledTasks.unavailable");
		return;
	}
	const from =
		destination?.page === "history" && destination.planId === planId
			? destination
			: { page: "history" as const, planId };
	await openChat(plan, run.session, from, trigger, run, owner);
}
