import {
	type EnvironmentRef,
	type ExtensionDialogRequest,
	type ExtensionDialogRespond,
	environmentEntityRef,
	environmentKey,
	type PermissionRequest,
	type ScheduledPlan,
	type ScheduleRun,
	type ScheduleSession,
	type ScheduleSnapshot,
	type SessionMeta,
	scheduledSessionOwners,
} from "@percho/shared";
import type { Language, Translate } from "../i18n";
import { scheduledPlanName } from "./scheduled-display";

export type PendingGlyph = "approval" | "question" | "failure" | "memory" | "generic";
export type PendingTone = "warning" | "accent" | "danger" | "neutral";

export interface PendingAction {
	id: string;
	label: string;
	tone: "neutral" | "primary";
	run(): Promise<void>;
}

export interface PendingItem {
	id: string;
	glyph: PendingGlyph;
	tone: PendingTone;
	source: string;
	title: string;
	detail?: { kind: "text" | "code"; text: string };
	createdAt: number;
	openLabel?: string;
	scheduledFailure?: { planId: string; runId: string };
	actions: PendingAction[];
	unavailableReason?: string;
}

export interface PendingActionsStackProps {
	items: PendingItem[];
	onOpen(item: PendingItem): void;
}

export interface PendingSourceEntry {
	sessionId: string;
	kind: "permission" | "dialog";
	permission?: PermissionRequest;
	dialog?: ExtensionDialogRequest;
}

export function pendingItemId(environment: EnvironmentRef, requestId: string): string {
	return `${environmentKey(environment)}:${requestId}`;
}

export interface PendingInteractionSession {
	pendingPermissions?: readonly PermissionRequest[];
	pendingDialogs?: readonly ExtensionDialogRequest[];
}

export type PendingSessionHead =
	| { kind: "permission"; permission: PermissionRequest }
	| { kind: "dialog"; dialog: ExtensionDialogRequest };

/** The single actionable request a session can show right now (permission wins over dialogs). */
export function pendingSessionHead(session: PendingInteractionSession): PendingSessionHead | undefined {
	const permission = session.pendingPermissions?.[0];
	if (permission) return { kind: "permission", permission };
	const dialog = session.pendingDialogs?.[0];
	if (dialog) return { kind: "dialog", dialog };
	return undefined;
}

/** One actionable head per session, matching the DockSlot arbitration order. */
export function selectPendingEntries(
	bySession: Readonly<Record<string, PendingInteractionSession>>,
): PendingSourceEntry[] {
	const entries: PendingSourceEntry[] = [];
	for (const [sessionId, session] of Object.entries(bySession)) {
		const head = pendingSessionHead(session);
		if (!head) continue;
		entries.push(
			head.kind === "permission"
				? { sessionId, kind: "permission", permission: head.permission }
				: { sessionId, kind: "dialog", dialog: head.dialog },
		);
	}
	return entries;
}

export interface ScheduledPendingContext {
	plan: ScheduledPlan;
	session?: ScheduleSession;
	run?: ScheduleRun;
}

/** Map a local session to its scheduled plan for source labels; never creates independent cards. */
export function scheduledPendingContexts(snapshot: ScheduleSnapshot): Map<string, ScheduledPendingContext> {
	const contexts = new Map<string, ScheduledPendingContext>();
	const plans = new Map(snapshot.plans.map((plan) => [plan.id, plan]));
	const runs = [...snapshot.runs].sort(
		(left, right) => (right.startedAt ?? right.dueAt) - (left.startedAt ?? left.dueAt),
	);
	for (const [sessionId, plan] of scheduledSessionOwners(snapshot)) {
		const run = runs.find((entry) => entry.planId === plan.id && entry.session?.sessionId === sessionId);
		const session =
			plan.target?.sessionId === sessionId
				? plan.target
				: run?.session?.sessionId === sessionId
					? run.session
					: undefined;
		contexts.set(sessionId, { plan, session, run });
	}
	for (const run of runs) {
		if (!run.session) continue;
		const plan = plans.get(run.planId);
		if (plan?.mode !== "wake") continue;
		if (run.status !== "approval" && run.status !== "queued" && run.status !== "running") continue;
		if (!contexts.has(run.session.sessionId))
			contexts.set(run.session.sessionId, { plan, session: run.session, run });
	}
	return contexts;
}

export interface PendingProjectionHandlers {
	respondPermission: (
		sessionId: string,
		request: PermissionRequest,
		answer: "allow" | "deny",
	) => Promise<void>;
	respondDialog: (
		sessionId: string,
		dialog: ExtensionDialogRequest,
		answer: ExtensionDialogRespond,
	) => Promise<void>;
}

export interface PendingProjectionInput {
	entries: readonly PendingSourceEntry[];
	sessions: readonly SessionMeta[];
	schedule: ScheduleSnapshot;
	remoteAlias: (environment: EnvironmentRef) => string | undefined;
	canAnswer: (sessionId: string, requestId: string) => boolean;
	observedAt: (request: object, key: string) => number;
	t: Translate;
	handlers: PendingProjectionHandlers;
}

function singleLine(value: string | undefined): string {
	return (value ?? "").replace(/\s+/g, " ").trim();
}

function requestCreatedAt(
	request: PermissionRequest | ExtensionDialogRequest,
	observedAt: (request: object, key: string) => number,
	key: string,
): number {
	return typeof request.requestedAt === "number" ? request.requestedAt : observedAt(request, key);
}

function projectNameOf(meta: SessionMeta | undefined): string | undefined {
	if (!meta?.cwd) return undefined;
	const raw = environmentEntityRef(meta.cwd).id.replace(/[\\/]+$/, "");
	return raw.split(/[\\/]/).filter(Boolean).pop() || undefined;
}

function sourceForSession(
	environment: EnvironmentRef,
	sessionId: string,
	sessionTitle: string,
	projectName: string | undefined,
	disambiguateProject: boolean,
	scheduled: Map<string, ScheduledPendingContext>,
	remoteAlias: (environment: EnvironmentRef) => string | undefined,
	t: Translate,
): string {
	if (environment.kind === "local") {
		const context = scheduled.get(environmentEntityRef(sessionId).id);
		if (context) {
			return t("pendingActions.sourceScheduled", { name: scheduledPlanName(t, context.plan) });
		}
		return disambiguateProject && projectName
			? t("pendingActions.sourceSessionProject", { project: projectName, name: sessionTitle })
			: t("pendingActions.sourceSession", { name: sessionTitle });
	}
	const alias = remoteAlias(environment)?.trim() || t("pendingActions.remoteFallback");
	return t("pendingActions.sourceRemote", { alias, name: sessionTitle });
}

function dialogCopy(dialog: ExtensionDialogRequest, t: Translate): { title: string; detail?: string } {
	switch (dialog.kind) {
		case "confirm":
			return {
				title: t("pendingActions.dialog.confirm"),
				detail: singleLine(dialog.message) || singleLine(dialog.title) || undefined,
			};
		case "select":
			return {
				title: t("pendingActions.dialog.select"),
				detail: singleLine(dialog.title) || singleLine(dialog.message) || undefined,
			};
		case "input":
			return {
				title: t("pendingActions.dialog.input"),
				detail: singleLine(dialog.placeholder) || singleLine(dialog.title) || undefined,
			};
		case "editor":
			return {
				title: t("pendingActions.dialog.editor"),
				detail: singleLine(dialog.title) || singleLine(dialog.message) || undefined,
			};
		case "questions": {
			const question = dialog.questions?.[0];
			return {
				title: t("pendingActions.dialog.questions"),
				detail: singleLine(question?.question) || singleLine(dialog.title) || undefined,
			};
		}
	}
}

function dialogActions(
	sessionId: string,
	dialog: ExtensionDialogRequest,
	handlers: PendingProjectionHandlers,
	t: Translate,
): PendingAction[] {
	const skip: PendingAction = {
		id: "skip",
		label: t("interaction.askUser.skip"),
		tone: "neutral",
		run: () => handlers.respondDialog(sessionId, dialog, { cancelled: true }),
	};
	if (dialog.kind !== "confirm") return [skip];
	return [
		{
			id: "cancel",
			label: t("interaction.cancel"),
			tone: "neutral",
			run: () => handlers.respondDialog(sessionId, dialog, { cancelled: true }),
		},
		{
			id: "confirm",
			label: t("pendingActions.confirm"),
			tone: "primary",
			run: () => handlers.respondDialog(sessionId, dialog, { confirmed: true }),
		},
	];
}

export function projectPendingItems(input: PendingProjectionInput): PendingItem[] {
	const { entries, sessions, schedule, remoteAlias, canAnswer, observedAt, t, handlers } = input;
	const scheduled = scheduledPendingContexts(schedule);
	const sessionById = new Map(sessions.map((session) => [session.sessionId, session]));
	const titleCounts = new Map<string, number>();
	for (const session of sessions) {
		const name = session.name?.trim();
		if (name) titleCounts.set(name, (titleCounts.get(name) ?? 0) + 1);
	}
	const items: PendingItem[] = [];
	for (const entry of entries) {
		const environment = environmentEntityRef(entry.sessionId).environment;
		const meta = sessionById.get(entry.sessionId);
		const sessionTitle = meta?.name?.trim() || t("pendingActions.untitledSession");
		const source = sourceForSession(
			environment,
			entry.sessionId,
			sessionTitle,
			projectNameOf(meta),
			(meta?.name?.trim() ? (titleCounts.get(meta.name.trim()) ?? 0) : 0) > 1,
			scheduled,
			remoteAlias,
			t,
		);
		const requestId = entry.permission?.id ?? entry.dialog?.id;
		if (!requestId) continue;
		const itemKey = pendingItemId(environment, requestId);
		const unavailableReason =
			environment.kind === "ssh" && !canAnswer(entry.sessionId, requestId)
				? t("pendingActions.waitingForConnection")
				: undefined;
		if (entry.permission) {
			const request = entry.permission;
			const detailText = singleLine(request.message);
			items.push({
				id: itemKey,
				glyph: "approval",
				tone: "warning",
				source,
				title: singleLine(request.title) || t("pendingActions.permission.title"),
				detail: detailText
					? { kind: request.kind === "command" ? "code" : "text", text: detailText }
					: undefined,
				createdAt: requestCreatedAt(request, observedAt, itemKey),
				actions: [
					{
						id: "deny",
						label: t("permission.deny"),
						tone: "neutral",
						run: () => handlers.respondPermission(entry.sessionId, request, "deny"),
					},
					{
						id: "allow-once",
						label: t("permission.allowOnce"),
						tone: "primary",
						run: () => handlers.respondPermission(entry.sessionId, request, "allow"),
					},
				],
				unavailableReason,
			});
			continue;
		}
		if (entry.dialog) {
			const dialog = entry.dialog;
			const copy = dialogCopy(dialog, t);
			items.push({
				id: itemKey,
				glyph: "question",
				tone: "accent",
				source,
				title: copy.title,
				detail: copy.detail ? { kind: "text", text: copy.detail } : undefined,
				createdAt: requestCreatedAt(dialog, observedAt, itemKey),
				actions: dialogActions(entry.sessionId, dialog, handlers, t),
				unavailableReason,
			});
		}
	}
	const plans = new Map(
		schedule.plans
			.filter((plan) => plan.mode !== "memory" && plan.status !== "deleted")
			.map((plan) => [plan.id, plan]),
	);
	for (const run of schedule.runs) {
		if (run.status !== "failed" || !run.needsReview) continue;
		const plan = plans.get(run.planId);
		if (!plan) continue;
		items.push({
			id: `schedule-failure:${run.id}`,
			glyph: "failure",
			tone: "danger",
			source: t("pendingActions.sourceScheduled", { name: scheduledPlanName(t, plan) }),
			title: t("pendingActions.failureTitle"),
			detail: { kind: "text", text: t("scheduledTasks.failureDetails") },
			createdAt: run.endedAt ?? run.startedAt ?? run.dueAt,
			openLabel: t("scheduledTasks.failureDetails"),
			scheduledFailure: { planId: plan.id, runId: run.id },
			actions: [],
		});
	}
	return sortPendingItems(items);
}

export function pendingPriority(item: PendingItem): number {
	if (item.glyph === "approval") return 0;
	if (item.glyph === "question") return 1;
	return 2;
}

/** Most urgent first; within a group, the request that has waited longest is first. */
export function sortPendingItems(items: readonly PendingItem[]): PendingItem[] {
	return [...items].sort((left, right) => {
		const priority = pendingPriority(left) - pendingPriority(right);
		if (priority !== 0) return priority;
		if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
		return left.id.localeCompare(right.id);
	});
}

export function formatPendingAge(createdAt: number, now: number, language: Language, t: Translate): string {
	const elapsed = Math.max(0, now - createdAt);
	if (elapsed < 60_000) return t("pendingActions.time.justNow");
	if (elapsed < 3_600_000) return t("pendingActions.time.minutes", { count: Math.floor(elapsed / 60_000) });
	if (elapsed < 86_400_000) return t("pendingActions.time.hours", { count: Math.floor(elapsed / 3_600_000) });
	return new Intl.DateTimeFormat(language, {
		month: "short",
		day: "numeric",
		hour: "2-digit",
		minute: "2-digit",
	}).format(createdAt);
}
