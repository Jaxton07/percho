import { goalElapsedMs, type SessionGoal } from "@percho/shared";
import { type KeyboardEvent, useEffect, useId, useRef, useState } from "react";
import { getExecutionApi } from "../../environment-api";
import { type MessageKey, useT } from "../../i18n";
import {
	awaitingGoalSnapshot,
	changeGoalDraft,
	finishGoalOperation,
	type GoalOperation,
	goalPanelContentId,
	goalPanelKey,
	isCompletedGoalPreview,
	setGoalPanelOpen,
	useGoalDraftStore,
} from "../../stores/goal";
import { useSessionsStore } from "../../stores/sessions";
import { useTranscriptStore } from "../../stores/transcript";
import { startGoal } from "../composer/goal-start";
import { TargetIcon, TrashIcon } from "../icons";
import "./goal-panel.css";

const actionClass =
	"goal-action shrink-0 text-ink-dim transition-colors hover:bg-hover disabled:cursor-default disabled:opacity-30";

function GoalTime({ goal }: { goal?: SessionGoal }) {
	const t = useT();
	const runningSince = goal?.runningSince;
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		if (runningSince === undefined) return;
		setNow(Date.now());
		const timer = window.setInterval(() => setNow(Date.now()), 250);
		return () => window.clearInterval(timer);
	}, [runningSince]);
	const seconds = Math.floor((goal ? goalElapsedMs(goal, now) : 0) / 1_000);
	return (
		<time
			dateTime={`PT${seconds}S`}
			className="goal-time whitespace-nowrap text-ui-13 font-medium tabular-nums text-ink-dim transition-colors"
		>
			{t("goal.elapsed", {
				hours: Math.floor(seconds / 3600),
				minutes: Math.floor(seconds / 60) % 60,
				seconds: seconds % 60,
			})}
		</time>
	);
}

function statusKey(goal: SessionGoal | undefined): MessageKey {
	if (!goal) return "goal.status.new";
	if (goal.status !== "active") return `goal.status.${goal.status}`;
	return `goal.status.${goal.phase ?? "working"}`;
}

export function GoalPanel({ sessionId }: { sessionId?: string }) {
	const t = useT();
	const draftId = useId();
	const id = sessionId === undefined ? draftId : goalPanelContentId(sessionId);
	const trigger = useRef<HTMLButtonElement>(null);
	const editor = useRef<HTMLTextAreaElement>(null);
	const generation = useSessionsStore((state) =>
		sessionId === undefined ? state.newSessionDraft?.generation : undefined,
	);
	const readOnly = useSessionsStore(
		(state) => state.sessions.find((session) => session.sessionId === sessionId)?.readOnly === true,
	);
	const key = goalPanelKey(sessionId, generation);
	const draft = useGoalDraftStore((state) => state.panels[key]);
	const current = useTranscriptStore((state) =>
		sessionId === undefined ? undefined : state.bySession[sessionId]?.goal,
	);
	const baselineToken = useTranscriptStore((state) =>
		sessionId === undefined ? 0 : (state.bySession[sessionId]?.baselineToken ?? 0),
	);
	const goal = current?.status === "completed" ? undefined : (current ?? undefined);
	// Completing the original goal must not discard the user's unfinished replacement.
	const replacement =
		current?.status === "completed" &&
		draft?.edits?.goalId === current.id &&
		draft.edits.text !== current.text;
	const creating = !goal && (!!draft?.creating || replacement);
	const preview = isCompletedGoalPreview(current, draft) ? current : undefined;
	const displayedGoal = preview ?? goal;
	const shown = !readOnly && Boolean(displayedGoal || creating);
	const open = !!preview || !!draft?.open;
	const operation = draft?.operation;
	const unknown = awaitingGoalSnapshot(operation, baselineToken);
	const busy = operation?.state === "pending" || unknown;
	const text =
		preview?.text ??
		(draft?.edits && (replacement || draft.edits.goalId === goal?.id)
			? draft.edits.text
			: (goal?.text ?? ""));
	const dirty = !preview && (creating || text !== (goal?.text ?? ""));
	const focus = preview ? undefined : draft?.focus;

	useEffect(() => {
		if (!focus || !shown || !open || busy) return;
		editor.current?.focus({ preventScroll: true });
		changeGoalDraft(key, (previous) => ({ ...previous, focus: undefined }));
	}, [focus, shown, open, busy, key]);

	// Only the session baseline loader can confirm an ambiguous SSH write. Ordinary
	// deltas and RPC failures do not establish that pause/clear took effect.
	useEffect(() => {
		if (operation?.state !== "unknown" || unknown) return;
		changeGoalDraft(key, (previous) => {
			if (previous.operation !== operation) return previous;
			if (operation.action === "clear" && !goal) return undefined;
			if (operation.action === "start" && current && current.id !== operation.previousGoalId)
				return { ...previous, creating: false, edits: undefined, operation: undefined };
			return { ...previous, operation: undefined };
		});
	}, [key, operation, unknown, goal, current]);

	if (!shown) return null;

	const state = t(statusKey(displayedGoal));
	const pauseReason = displayedGoal?.pauseReason;
	const failure = pauseReason === "error" ? displayedGoal?.failure : undefined;
	const note = failure
		? t(`goal.failure.${failure}`)
		: pauseReason && pauseReason !== "user"
			? t(`goal.pauseReason.${pauseReason}`)
			: undefined;
	const toggleLabel = t(open ? "goal.collapse" : "goal.expand");
	const feedbackKey = unknown ? "goal.unknown" : draft?.error;
	const feedback = !preview && feedbackKey ? t(feedbackKey) : undefined;
	const controlLabel = t(goal?.status === "active" ? "goal.pause" : "goal.resume");

	function setOpen(next: boolean) {
		if (preview) {
			changeGoalDraft(key, (previous) => ({ ...previous, completedSubmissionId: undefined }));
		} else setGoalPanelOpen(key, next);
	}

	function discard() {
		changeGoalDraft(key, (previous) =>
			creating ? undefined : { ...previous, edits: undefined, error: undefined },
		);
		if (!creating) trigger.current?.focus({ preventScroll: true });
	}

	async function apply(action: GoalOperation["action"]) {
		// A second click before React commits must also respect the in-flight guard.
		const pending = useGoalDraftStore.getState().panels[key]?.operation;
		if (pending?.state === "pending" || awaitingGoalSnapshot(pending, baselineToken)) return;
		const request: GoalOperation = {
			id: Symbol(),
			action,
			state: "pending",
			baselineToken,
			previousGoalId: current?.id,
		};
		changeGoalDraft(key, (previous) => ({ ...previous, operation: request, error: undefined }));
		try {
			if (action === "start") await startGoal(sessionId, text);
			else if (goal && sessionId) {
				await getExecutionApi(sessionId).setSessionGoal({
					sessionId,
					goalId: goal.id,
					...(action === "update" ? { action, text } : { action }),
				});
			}
			const heading = trigger.current;
			if (
				(action === "update" || action === "start") &&
				heading?.closest("section")?.contains(document.activeElement)
			)
				heading.focus({ preventScroll: true });
			finishGoalOperation(request.id, { ok: true });
		} catch (error) {
			finishGoalOperation(request.id, { ok: false, error });
		}
	}

	function submit() {
		if (!busy && dirty && text.trim()) void apply(creating ? "start" : "update");
	}

	function handleKeys(event: KeyboardEvent) {
		if (event.nativeEvent.isComposing || !open) return;
		if (event.key === "Escape") {
			event.preventDefault();
			event.stopPropagation();
			if (creating && !preview && !busy) discard();
			else {
				setOpen(false);
				trigger.current?.focus({ preventScroll: true });
			}
		} else if (!preview && event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
			event.preventDefault();
			event.stopPropagation();
			submit();
		}
	}

	return (
		<div className="goal-space">
			<section
				aria-label={t("goal.title")}
				aria-busy={!preview && operation?.state === "pending"}
				className="goal-panel pointer-events-auto overflow-hidden rounded-xl bg-surface shadow-pop"
				data-open={open}
				data-dirty={dirty}
				data-status={displayedGoal?.status}
				onKeyDown={handleKeys}
			>
				<div className="flex h-9 items-center pr-1.5">
					<button
						ref={trigger}
						type="button"
						aria-expanded={open}
						aria-controls={id}
						aria-label={toggleLabel}
						aria-description={[state, feedback, note, displayedGoal?.reason].filter(Boolean).join(" · ")}
						title={[toggleLabel, state, feedback, note].filter(Boolean).join(" · ")}
						className="goal-trigger flex h-full min-w-0 flex-1 cursor-pointer items-center rounded-xl pl-3 text-left"
						onClick={() => setOpen(!open)}
					>
						<span className="goal-target relative mr-2.5 shrink-0">
							<TargetIcon />
						</span>
						<span className="goal-label min-w-0">
							<span className="truncate whitespace-nowrap text-ui-13 font-medium text-ink">
								<span className="pr-2.5">{state}</span>
							</span>
						</span>
						<GoalTime goal={displayedGoal} />
					</button>
					{goal && (
						<>
							<button
								type="button"
								className={`${actionClass} hover:text-ink`}
								aria-label={controlLabel}
								title={controlLabel}
								disabled={busy}
								onClick={() => void apply(goal.status === "active" ? "pause" : "resume")}
							>
								<ControlIcon resume={goal.status !== "active"} />
							</button>
							<div className="goal-remove" inert={!open}>
								<div className="overflow-hidden">
									<button
										type="button"
										className={`${actionClass} hover:text-err`}
										title={t("goal.clear")}
										aria-label={t("goal.clear")}
										disabled={busy}
										onClick={() => void apply("clear")}
									>
										<TrashIcon size={16} />
									</button>
								</div>
							</div>
						</>
					)}
				</div>
				<div id={id} className="goal-reveal grid" inert={!open}>
					<div className="min-h-0 overflow-hidden">
						<div className="px-1.5 pb-2">
							<textarea
								ref={editor}
								rows={1}
								aria-label={t(preview ? "goal.completedContent" : "goal.content")}
								placeholder={t("goal.placeholder")}
								spellCheck={false}
								readOnly={!!preview || busy}
								value={text}
								onChange={(event) => {
									if (preview) return;
									const value = event.currentTarget.value;
									changeGoalDraft(key, (previous) => ({
										...previous,
										edits: { goalId: goal?.id, text: value },
										error: undefined,
									}));
								}}
								className="goal-editor todo-thin-scroll block w-full resize-none overflow-y-auto overscroll-contain rounded-lg text-ui-13 leading-5 text-ink-2 transition-colors"
							/>
							{(note || displayedGoal?.reason) && (
								<div className="goal-note todo-thin-scroll mt-1 rounded-md px-1.5 text-ui-12 break-words text-ink-dim">
									{note && <p>{note}</p>}
									{displayedGoal?.reason && <p className="whitespace-pre-wrap">{displayedGoal.reason}</p>}
								</div>
							)}
							{feedback && (
								<p role="status" className="px-1.5 pt-1 text-ui-12 text-err">
									{feedback}
								</p>
							)}
							{!preview && (
								<div className="goal-foot grid" inert={!dirty}>
									<div className="min-h-0 overflow-hidden">
										<div className="flex items-center justify-end gap-1 px-1 pt-2 text-ui-12">
											<button
												type="button"
												disabled={busy}
												className="cursor-pointer rounded-lg px-2.5 py-1.5 text-ink-dim hover:bg-hover hover:text-ink disabled:cursor-default disabled:opacity-30"
												onClick={discard}
											>
												{t("goal.cancel")}
											</button>
											<button
												type="button"
												aria-keyshortcuts="Meta+Enter Control+Enter"
												className="cursor-pointer rounded-full bg-ink-2 px-4 py-1.5 font-medium text-on-ink transition-colors hover:bg-ink disabled:cursor-default disabled:opacity-30"
												disabled={busy || !text.trim()}
												onClick={submit}
											>
												{t(creating ? "goal.start" : "goal.update")}
											</button>
										</div>
									</div>
								</div>
							)}
						</div>
					</div>
				</div>
			</section>
		</div>
	);
}

function ControlIcon({ resume }: { resume: boolean }) {
	return (
		<svg
			width="18"
			height="18"
			viewBox="0 0 24 24"
			fill="none"
			stroke="currentColor"
			strokeWidth="1.8"
			strokeLinecap="round"
			strokeLinejoin="round"
			aria-hidden="true"
		>
			<circle cx="12" cy="12" r="9.5" />
			{resume ? (
				<path d="M10 8.5 15.4 12 10 15.5Z" fill="currentColor" strokeWidth="1.2" />
			) : (
				<path d="M10 9v6m4-6v6" strokeWidth="2.1" />
			)}
		</svg>
	);
}
