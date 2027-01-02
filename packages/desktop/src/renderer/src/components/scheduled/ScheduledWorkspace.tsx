import { ClockIcon, SuccessBadgeIcon } from "@icons";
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
import { type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useT } from "../../i18n";
import { selectActiveCwd } from "../../lib/active-cwd";
import { modelsInDisplayOrder } from "../../lib/model-display-order";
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
import { useLocalSettingsStore } from "../../stores/settings";
import { pushToast } from "../../stores/toasts";
import { ChatBackButton } from "../chat/SubagentBackButton";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { historyCalendar, RunHistory } from "./RunHistory";
import { PlanCards, targetForPlan } from "./ScheduledPages";
import { ScheduleForm } from "./ScheduleForm";
import "./schedule-proposal.css";

const localKey = environmentKey(LOCAL_ENVIRONMENT);
const localDirectory = (cwd: string | null | undefined) => {
	if (!cwd) return undefined;
	const ref = environmentEntityRef(cwd);
	return ref.environment.kind === "local" ? ref.id : undefined;
};
const EMPTY_AVAILABILITY: ReadonlyMap<string, ScheduledUnavailable | null> = new Map();

type Editor = { kind: "add" } | { kind: "edit"; planId: string } | { kind: "proposal"; proposalId: string };
type ProposalFeedback = { proposal: ScheduleProposal; position: number; savedName?: string };
type ProposalConfirmation = Extract<ScheduleCommand, { action: "save" | "confirmChange" }>;

// Match the lifetime of the two feedback animations. Reduced motion uses the same dwell without movement.
const PROPOSAL_FEEDBACK_MS = 530;
const CARD_FEEDBACK_MS = 740;

function ScheduleProposalBar({
	proposals,
	autoOpenId,
	onOpen,
	confirmedId,
}: {
	proposals: readonly ScheduleProposal[];
	autoOpenId?: string;
	onOpen: (id: string, automatic?: boolean) => void;
	confirmedId?: string;
}) {
	const t = useT();
	const pendingPill = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		const pill = pendingPill.current;
		if (!autoOpenId || !pill) return;
		const entrance = pill
			.getAnimations?.()
			.find(
				(animation) =>
					"animationName" in animation && animation.animationName === "schedule-proposal-slide-in",
			);
		if (!entrance) {
			onOpen(autoOpenId, true);
			return;
		}
		const open = () => {
			if (pendingPill.current === pill && pill.isConnected) onOpen(autoOpenId, true);
		};
		// If reduced motion changes mid-entrance, the animation cancels but the pill is still present.
		void entrance.finished.then(open, open);
	}, [autoOpenId, onOpen]);

	return (
		<div className="schedule-proposal-bar">
			{proposals.map(({ id, draft, change }) => {
				const confirmed = id === confirmedId;
				return (
					<div key={id} className="schedule-proposal-item" data-confirmed={confirmed || undefined}>
						<button
							ref={id === autoOpenId ? pendingPill : undefined}
							type="button"
							aria-haspopup={confirmed ? undefined : "dialog"}
							disabled={confirmed}
							className="schedule-proposal-pill text-ui-12"
							onClick={() => onOpen(id)}
						>
							<span className="schedule-proposal-glyph">
								<ClockIcon size={14} className="schedule-proposal-clock" />
								{confirmed && <SuccessBadgeIcon className="schedule-success-mark" />}
							</span>
							<span className="truncate">
								{change
									? `${t("scheduleForm.changeProposal")} · ${change.before.name}`
									: `${t("scheduledTasks.proposal")} · ${draft.name || draft.prompt.slice(0, 64)}`}
							</span>
						</button>
					</div>
				);
			})}
		</div>
	);
}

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
	const [proposalFeedback, setProposalFeedback] = useState<ProposalFeedback>();
	const [editedPlan, setEditedPlan] = useState<Pick<ScheduledPlan, "id" | "name">>();
	const chatPanel = useRef<HTMLDivElement>(null);
	const getEntryAnchor = useCallback(() => chatPanel.current?.querySelector("[data-composer-surface]"), []);
	const [autoOpenId, setAutoOpenId] = useState<string>();
	const previousProposals = useRef<{ sessionId: string | null; proposals: readonly ScheduleProposal[] }>(
		null,
	);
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
	const inChannel = useChannelNavigation((s) => s.content === "channel" && Boolean(s.target));
	// biome-ignore lint/correctness/useExhaustiveDependencies: navigation discards in-progress overlays
	useEffect(() => {
		setEditor(undefined);
		setProposalFeedback(undefined);
		setEditedPlan(undefined);
		setConfirmation(undefined);
		setAutoOpenId(undefined);
	}, [destination, activeSession, inChannel]);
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
	const proposalSession = chatVisible && (!inChannel || destination?.page === "chat") ? activeSession : null;
	const visibleFeedback =
		proposalFeedback?.proposal.source.sessionId === proposalSession ? proposalFeedback : undefined;
	const confirmedId = visibleFeedback?.savedName !== undefined ? visibleFeedback.proposal.id : undefined;
	const availableProposals = proposalSession
		? snapshot.proposals.filter((item) => item.source.sessionId === proposalSession)
		: [];
	if (visibleFeedback && !availableProposals.some((item) => item.id === visibleFeedback.proposal.id))
		availableProposals.splice(visibleFeedback.position, 0, visibleFeedback.proposal);
	useEffect(() => {
		if (proposalFeedback?.savedName === undefined) return;
		const timer = window.setTimeout(() => setProposalFeedback(undefined), PROPOSAL_FEEDBACK_MS);
		return () => window.clearTimeout(timer);
	}, [proposalFeedback]);
	useEffect(() => {
		if (!editedPlan) return;
		const timer = window.setTimeout(() => setEditedPlan(undefined), CARD_FEEDBACK_MS);
		return () => window.clearTimeout(timer);
	}, [editedPlan]);
	useEffect(() => {
		if (!ready) return;
		const before = previousProposals.current;
		previousProposals.current = { sessionId: proposalSession, proposals: snapshot.proposals };
		if (!proposalSession || before?.sessionId !== proposalSession || before.proposals === snapshot.proposals)
			return;
		const next = snapshot.proposals.find(
			(item) =>
				item.source.sessionId === proposalSession && !before.proposals.some((known) => known.id === item.id),
		);
		if (next) setAutoOpenId(next.id);
	}, [ready, snapshot.proposals, proposalSession]);
	const openProposal = useCallback((id: string, automatic = false) => {
		setAutoOpenId(undefined);
		// A newly completed tool should not replace another modal the user is reviewing.
		if (automatic && document.querySelector("dialog[open], [role='dialog'][aria-modal='true']")) return;
		setEditor((current) => (automatic && current ? current : { kind: "proposal", proposalId: id }));
	}, []);
	const plan = editor?.kind === "edit" ? snapshot.plans.find((item) => item.id === editor.planId) : undefined;
	const proposal =
		editor?.kind === "proposal"
			? availableProposals.find((item) => item.id === editor.proposalId)
			: undefined;

	async function confirmProposal(proposal: ScheduleProposal, command: ProposalConfirmation) {
		const feedback = { proposal, position: availableProposals.indexOf(proposal) };
		// A schedule-change broadcast can remove the draft before this command's receipt arrives.
		// Keep its original capsule in place until we know whether and how the save succeeded.
		setProposalFeedback(feedback);
		try {
			const { applied, plans } = await commandScheduledTask(command);
			const saved =
				applied?.proposalId === proposal.id ? plans.find((plan) => plan.id === applied.planId) : undefined;
			setProposalFeedback((current) =>
				current === feedback ? (saved ? { ...feedback, savedName: saved.name } : undefined) : current,
			);
		} catch (error) {
			setProposalFeedback((current) => (current === feedback ? undefined : current));
			throw error;
		}
	}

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
		<ScheduleProposalBar
			proposals={availableProposals}
			autoOpenId={availableProposals.some((item) => item.id === autoOpenId) ? autoOpenId : undefined}
			onOpen={openProposal}
			confirmedId={confirmedId}
		/>
	);
	return (
		<div
			className="scheduled-viewport relative min-w-0 flex-1 overflow-hidden"
			data-ordinary={!destination || undefined}
			data-no-slide={(destination?.page === "chat" && destination.fromNotification) || undefined}
		>
			<div role="status" className="sr-only">
				{visibleFeedback?.savedName !== undefined
					? t(visibleFeedback.proposal.change ? "scheduledTasks.taskUpdated" : "scheduledTasks.taskEnabled", {
							name: visibleFeedback.savedName,
						})
					: showPlanList && editedPlan && t("scheduledTasks.taskUpdated", { name: editedPlan.name })}
			</div>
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
							savedPlanId={showPlanList ? editedPlan?.id : undefined}
							onAdd={() => setEditor({ kind: "add" })}
							onEdit={(item) => {
								setEditedPlan(undefined);
								setEditor({ kind: "edit", planId: item.id });
							}}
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
							failureRunId={showHistory ? activeHistory?.failureRunId : undefined}
							onRun={(id, runId, trigger) => void openScheduledRun(id, runId, trigger)}
						/>
						<div className="absolute top-4 left-4">
							<ScheduledBackButton />
						</div>
					</main>
				)}
				<div
					ref={chatPanel}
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
						getEntryAnchor={getEntryAnchor}
						onClose={() => setEditor((current) => (current === editor ? undefined : current))}
						onCreated={() => updateListVersion((count) => count + 1)}
						onEdited={(saved) => {
							if (useScheduledTasksStore.getState().destination === destination) setEditedPlan(saved);
						}}
						onConfirmProposal={confirmProposal}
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
	getEntryAnchor,
	onClose,
	onCreated,
	onEdited,
	onConfirmProposal,
}: {
	plan?: ScheduledPlan;
	proposal?: ScheduleProposal;
	defaultCwd?: string;
	getEntryAnchor: () => Element | null | undefined;
	onClose: () => void;
	onCreated: () => void;
	onEdited: (plan: Pick<ScheduledPlan, "id" | "name">) => void;
	onConfirmProposal: (proposal: ScheduleProposal, command: ProposalConfirmation) => Promise<void>;
}) {
	const t = useT();
	const models = useSessionsStore((s) => selectEnvironmentModels(s, LOCAL_ENVIRONMENT));
	const displayOrder = useLocalSettingsStore((s) => s.modelPrefs?.modelDisplayOrder);
	const providerOrder = useLocalSettingsStore((s) => s.modelPrefs?.providerDisplayOrder);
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
	const onDiscard = proposal
		? async () => {
				await commandScheduledTask({ action: "reject", proposalId: proposal.id });
				onClose();
			}
		: undefined;
	if (effectiveProposal?.change) {
		return (
			<ScheduleForm
				proposal={{ ...effectiveProposal, change: effectiveProposal.change }}
				projects={[]}
				models={[]}
				getEntryAnchor={getEntryAnchor}
				onConfirmChange={async () => {
					const command = { action: "confirmChange", proposalId: effectiveProposal.id } as const;
					if (proposal?.change?.intent.action === "update") await onConfirmProposal(proposal, command);
					else await commandScheduledTask(command);
					onClose();
				}}
				onClose={onClose}
				onDiscard={onDiscard}
			/>
		);
	}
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
			getEntryAnchor={proposal ? getEntryAnchor : undefined}
			defaultCwd={defaultCwd}
			projects={projects}
			models={modelsInDisplayOrder(models, displayOrder, providerOrder)}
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
				const command = {
					action: "save",
					draft: draft.mode === "wake" ? { ...draft, settings: undefined } : draft,
					planId: plan?.id,
					proposalId: proposal?.id,
				} as const;
				if (proposal) await onConfirmProposal(proposal, command);
				else {
					const { plans } = await commandScheduledTask(command);
					if (plan) onEdited(plans.find((item) => item.id === plan.id) ?? plan);
					else onCreated();
				}
				onClose();
			}}
			onClose={onClose}
			onDiscard={onDiscard}
		/>
	);
}
