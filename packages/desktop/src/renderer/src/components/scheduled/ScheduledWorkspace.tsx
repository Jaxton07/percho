import {
	environmentEntityRef,
	environmentKey,
	LOCAL_ENVIRONMENT,
	type ScheduleCommand,
	type ScheduleDraft,
	type ScheduledPlan,
	type ScheduleProposal,
	type ScheduleSession,
} from "@percho/shared";
import { type ReactNode, useEffect, useMemo, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { scheduleDiagnostic } from "../../lib/scheduled-display";
import { useChannelNavigation } from "../../stores/channel-navigation";
import { isProjectHidden, useProjectVisibilityStore } from "../../stores/project-visibility";
import { useProjectsStore } from "../../stores/projects";
import {
	commandScheduledTask,
	ensureScheduledProjectTrust,
	openScheduledHistory,
	openScheduledPlanChat,
	openScheduledRun,
	refreshScheduledTasks,
	returnFromScheduledPage,
	type ScheduledUnavailable,
	useScheduledTasksStore,
	verifyScheduledSessions,
} from "../../stores/scheduled-tasks";
import { useSessionCatalogStore } from "../../stores/session-catalog";
import { selectEnvironmentModels, useSessionsStore } from "../../stores/sessions";
import { pushToast } from "../../stores/toasts";
import { ChatBackButton } from "../chat/SubagentBackButton";
import { ClockIcon } from "../icons";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { historyCalendar, RunHistory } from "./RunHistory";
import { PlanCards, targetForPlan } from "./ScheduledPages";
import { ScheduleForm } from "./ScheduleForm";

const localKey = environmentKey(LOCAL_ENVIRONMENT);
const localDirectory = (cwd: string | null | undefined) => {
	if (!cwd) return undefined;
	const ref = environmentEntityRef(cwd);
	return ref.environment.kind === "local" ? ref.id : undefined;
};
const EMPTY_AVAILABILITY: ReadonlyMap<string, ScheduledUnavailable | null> = new Map();

type Editor = { kind: "add" } | { kind: "edit"; planId: string } | { kind: "proposal"; proposalId: string };

export function ScheduledBackButton() {
	const t = useT();
	return <ChatBackButton label={t("scheduledTasks.back")} onClick={returnFromScheduledPage} />;
}

export function ScheduledWorkspace({ children }: { children: (proposalBar: ReactNode) => ReactNode }) {
	const t = useT();
	const destination = useScheduledTasksStore((s) => s.destination);
	const snapshot = useScheduledTasksStore((s) => s.snapshot);
	const ready = useScheduledTasksStore((s) => s.ready);
	const failed = useScheduledTasksStore((s) => s.failed);
	const unavailable = useScheduledTasksStore((s) => s.unavailable);
	const [editor, setEditor] = useState<Editor>();
	const [listVersion, updateListVersion] = useState(0);
	const [confirmation, setConfirmation] = useState<{ action: "end" | "delete"; planId: string }>();
	const [lastHistory, keepHistory] = useState<string>();
	const [lastChatFromHistory, keepChatFromHistory] = useState(false);
	const activeHistory =
		destination?.page === "history"
			? destination
			: destination?.page === "chat" && destination.from.page === "history"
				? destination.from
				: null;
	if (activeHistory && activeHistory.planId !== lastHistory) keepHistory(activeHistory.planId);
	const historyPlan = snapshot.plans.find((plan) => plan.id === (activeHistory?.planId ?? lastHistory));
	const chatFromHistory =
		destination?.page === "chat"
			? destination.from.page === "history"
			: destination?.page === "history" || lastChatFromHistory;
	if (destination?.page !== "plans" && destination && lastChatFromHistory !== chatFromHistory)
		keepChatFromHistory(chatFromHistory);
	const chatVisible = !destination || destination.page === "chat";
	const activeSession = useSessionsStore((s) => s.activeSessionId);
	// biome-ignore lint/correctness/useExhaustiveDependencies: navigation discards in-progress overlays
	useEffect(() => {
		setEditor(undefined);
		setConfirmation(undefined);
	}, [destination, activeSession]);
	const cwd = useSessionsStore(selectActiveCwd);
	const selectedProject = useProjectsStore((s) => s.selectedCwd);
	const remoteChannel = useChannelNavigation(
		(s) => s.content === "channel" && s.target?.environment.kind === "ssh",
	);
	const activeProject = cwd ?? selectedProject;
	const project = localDirectory(activeProject);
	const hiddenProjects = useProjectVisibilityStore((s) => s.hiddenProjects);
	const defaultCwd = project && !isProjectHidden(project, hiddenProjects) ? project : undefined;
	const allowCreate = !remoteChannel && (!activeProject || Boolean(project));
	const availableProposals =
		chatVisible && !remoteChannel
			? snapshot.proposals.filter((item) => item.source.sessionId === activeSession)
			: [];
	const plan = editor?.kind === "edit" ? snapshot.plans.find((item) => item.id === editor.planId) : undefined;
	const proposal =
		editor?.kind === "proposal"
			? snapshot.proposals.find((item) => item.id === editor.proposalId)
			: undefined;

	const localModels = useSessionsStore((s) => s.modelsByEnvironment[localKey]);
	const unavailableModels = useMemo(
		() =>
			localModels &&
			new Set(
				snapshot.plans.flatMap((plan) => {
					const settings = plan.settings;
					return settings &&
						!localModels.some(
							(model) =>
								model.authed && model.provider === settings.provider && model.id === settings.modelId,
						)
						? [plan.id]
						: [];
				}),
			),
		[snapshot.plans, localModels],
	);
	const catalogRevision = useSessionCatalogStore((s) => s.byEnvironment[localKey]?.referenceRevision);
	const targets = useMemo(() => {
		const refs = new Map<string, ScheduleSession>();
		if (activeHistory && historyPlan) {
			for (const runs of historyCalendar(historyPlan, snapshot.runs).grouped.values()) {
				for (const run of runs) if (run.session) refs.set(run.session.sessionId, run.session);
			}
		} else if (destination?.page === "plans") {
			for (const plan of snapshot.plans) {
				const target = targetForPlan(plan, snapshot.runs);
				if (target) refs.set(target.sessionId, target);
			}
		}
		// Stable across summary/status-only updates, which don't change session availability.
		return refs.size ? JSON.stringify([...refs.values()]) : "";
	}, [activeHistory, destination?.page, historyPlan, snapshot]);
	const [verification, setVerification] = useState<{
		targets: string;
		results: ReadonlyMap<string, ScheduledUnavailable | null>;
	}>();
	// biome-ignore lint/correctness/useExhaustiveDependencies: catalog changes can archive or delete a referenced result
	useEffect(() => {
		if (!targets) return;
		let current = true;
		void verifyScheduledSessions(JSON.parse(targets) as ScheduleSession[]).then(
			(results) => {
				if (current) setVerification({ targets, results });
			},
			() => {},
		);
		return () => {
			current = false;
		};
	}, [targets, catalogRevision]);
	const availability =
		verification && verification.targets === targets ? verification.results : EMPTY_AVAILABILITY;

	const showPlanList = destination?.page === "plans";
	const showHistory = destination?.page === "history";
	const issue = (command: ScheduleCommand) =>
		void commandScheduledTask(command).catch((error) =>
			pushToast("error", "scheduledTasks.commandFailed", scheduleDiagnostic(t, String(error))),
		);
	const proposalBar = availableProposals.length > 0 && (
		<div className="mx-auto mb-2 flex w-full max-w-[760px] shrink-0 flex-wrap gap-2 px-6">
			{availableProposals.map((item) => (
				<button
					key={item.id}
					type="button"
					className="flex items-center gap-2 rounded-lg border border-border px-3 py-2 text-ui-13 text-ink-2 hover:bg-hover hover:text-ink"
					onClick={() => setEditor({ kind: "proposal", proposalId: item.id })}
				>
					<ClockIcon size={15} />
					<span>
						{t("scheduledTasks.proposal")} · {item.draft.name || item.draft.prompt.slice(0, 64)}
					</span>
				</button>
			))}
		</div>
	);
	return (
		<div
			className="scheduled-viewport relative min-w-0 flex-1 overflow-hidden"
			data-ordinary={!destination || undefined}
			data-no-slide={(destination?.page === "chat" && destination.fromNotification) || undefined}
		>
			<div
				className="scheduled-track"
				data-step={showPlanList || !destination ? 0 : showHistory || !chatFromHistory ? 1 : 2}
			>
				<div className="scheduled-panel" data-lane="0" inert={!showPlanList} hidden={!destination}>
					{ready ? (
						<PlanCards
							key={listVersion}
							plans={snapshot.plans}
							runs={snapshot.runs}
							availability={availability}
							unavailableModels={unavailableModels}
							allowCreate={allowCreate}
							onAdd={() => setEditor({ kind: "add" })}
							onEdit={(item) => setEditor({ kind: "edit", planId: item.id })}
							onChat={(id, target, trigger) => void openScheduledPlanChat(id, target, trigger)}
							onHistory={openScheduledHistory}
							onCommand={(command) =>
								command.action === "end" || command.action === "delete"
									? setConfirmation({ action: command.action, planId: command.planId })
									: issue(command)
							}
						/>
					) : (
						<div className="scheduled-list text-ui-14 text-ink-dim">
							<h1 className="mb-4 text-ui-19 font-semibold text-ink">{t("scheduledTasks.title")}</h1>
							{failed ? (
								<>
									<p>{t("scheduledTasks.loadFailed")}</p>
									<button
										type="button"
										className="scheduled-card-action mt-2 px-3"
										onClick={() => void refreshScheduledTasks()}
									>
										{t("scheduledTasks.reload")}
									</button>
								</>
							) : (
								t("scheduledTasks.loading")
							)}
						</div>
					)}
				</div>
				{historyPlan && (
					<main
						className="scheduled-panel"
						data-lane="1"
						inert={!showHistory}
						hidden={!destination || !chatFromHistory}
					>
						<RunHistory
							key={historyPlan.id}
							plan={historyPlan}
							runs={snapshot.runs}
							availability={availability}
							unavailable={unavailable}
							onRun={(id, runId, trigger) => void openScheduledRun(id, runId, trigger)}
						/>
						<div className="absolute top-4 left-4">
							<ScheduledBackButton />
						</div>
					</main>
				)}
				<div
					className="scheduled-panel flex min-h-0 min-w-0 flex-col"
					data-lane={!destination ? 0 : chatFromHistory ? 2 : 1}
					inert={!chatVisible}
				>
					{children(proposalBar)}
				</div>
			</div>
			{editor &&
				((editor.kind === "add" && allowCreate && showPlanList) ||
					(plan && showPlanList) ||
					(proposal && availableProposals.includes(proposal))) && (
					<ScheduledEditor
						key={plan?.id ?? proposal?.id ?? "create"}
						plan={plan}
						proposal={proposal}
						defaultCwd={defaultCwd}
						onClose={() => setEditor(undefined)}
						onCreated={() => updateListVersion((count) => count + 1)}
					/>
				)}
			{confirmation && showPlanList && (
				<ConfirmDialog
					title={t(
						confirmation.action === "end" ? "scheduledTasks.confirmEnd" : "scheduledTasks.confirmDelete",
					)}
					description={t("scheduledTasks.stopFuture")}
					confirmLabel={t(`scheduledTasks.${confirmation.action}`)}
					cancelLabel={t("common.cancel")}
					danger={confirmation.action === "delete"}
					onConfirm={() => {
						issue(confirmation);
						setConfirmation(undefined);
					}}
					onCancel={() => setConfirmation(undefined)}
				/>
			)}
		</div>
	);
}

function ScheduledEditor({
	plan,
	proposal,
	defaultCwd,
	onClose,
	onCreated,
}: {
	plan?: ScheduledPlan;
	proposal?: ScheduleProposal;
	defaultCwd?: string;
	onClose: () => void;
	onCreated: () => void;
}) {
	const t = useT();
	const models = useSessionsStore((s) => selectEnvironmentModels(s, LOCAL_ENVIRONMENT));
	const preference = useSessionsStore(
		(s) => s.modelPreferencesByEnvironment[localKey]?.lastUsedModel ?? undefined,
	);
	const added = useProjectsStore((s) => s.addedProjects);
	const catalog = useSessionCatalogStore((s) => s.byEnvironment[localKey]?.projects?.projects);
	const hidden = useProjectVisibilityStore((s) => s.hiddenProjects);
	const target = plan?.mode === "wake" ? plan.target : proposal?.source;
	const targetModel = useSessionsStore(
		(s) => s.sessions.find((item) => item.sessionId === target?.sessionId)?.model,
	);
	const targetThinking = useSessionsStore(
		(s) => s.sessions.find((item) => item.sessionId === target?.sessionId)?.thinkingLevel,
	);
	const targetPermission = useSessionsStore((s) =>
		target ? s.permissionModes[target.sessionId] : undefined,
	);
	const inherited = targetModel
		? {
				...targetModel,
				thinkingLevel: targetThinking ?? undefined,
				permission: targetPermission ?? ("default" as const),
			}
		: undefined;
	const effectivePlan =
		inherited && plan && !plan.currentSettings ? { ...plan, currentSettings: inherited } : plan;
	const effectiveProposal =
		inherited && proposal && !proposal.currentSettings
			? { ...proposal, currentSettings: inherited }
			: proposal;
	const projects = [
		...new Set(
			[
				defaultCwd,
				plan?.cwd,
				proposal?.draft.cwd,
				...added,
				...(catalog?.map((item) => item.cwd) ?? []),
			].flatMap((cwd) => {
				const local = localDirectory(cwd);
				return local &&
					(!isProjectHidden(local, hidden) || local === plan?.cwd || local === proposal?.draft.cwd)
					? [local]
					: [];
			}),
		),
	];
	return (
		<ScheduleForm
			plan={effectivePlan}
			proposal={effectiveProposal}
			defaultCwd={defaultCwd}
			projects={projects}
			models={models}
			defaultModel={
				models.some(
					(model) =>
						model.authed && model.provider === preference?.provider && model.id === preference.modelId,
				)
					? preference
					: undefined
			}
			onSave={async (draft: ScheduleDraft) => {
				if (!localDirectory(draft.cwd)) throw new Error(t("scheduledTasks.trustRequired"));
				if (!(await ensureScheduledProjectTrust(draft.cwd)))
					throw new Error(t("scheduledTasks.trustRequired"));
				await commandScheduledTask({
					action: "save",
					draft: draft.mode === "wake" ? { ...draft, settings: undefined } : draft,
					planId: plan?.id,
					proposalId: proposal?.id,
				});
				if (!plan && !proposal) onCreated();
				onClose();
			}}
			onClose={() => {
				onClose();
				if (proposal)
					void commandScheduledTask({ action: "reject", proposalId: proposal.id }).catch((error) =>
						pushToast("error", "scheduledTasks.commandFailed", scheduleDiagnostic(t, String(error))),
					);
			}}
		/>
	);
}
