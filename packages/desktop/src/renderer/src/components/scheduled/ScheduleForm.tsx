import {
	type AvailableModel,
	isThinkingLevel,
	type ScheduleDraft,
	type ScheduledPlan,
	type ScheduleProposal,
	type ScheduleSettings,
	type SessionModelRef,
	THINKING_LEVELS,
} from "@percho/shared";
import { type FormEvent, type ReactNode, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { getPi } from "../../api";
import { useT } from "../../i18n";
import { scheduleDiagnostic } from "../../lib/scheduled-display";
import { syncEdgeFade, useEdgeFade } from "../../lib/use-edge-fade";
import { ChevronDownIcon, ClockIcon, CloseIcon, FolderOpenIcon } from "../icons";
import { ScheduleChangeReview } from "./ScheduleChangeReview";
import { ScheduleSelect } from "./schedule-form-pickers";
import {
	buildRule,
	initRule,
	previewRule,
	RepeatFields,
	type RuleInputs,
	TimeFields,
	useRuleCopy,
} from "./schedule-form-rule";
import "./schedule-form.css";

type ScheduleFormProps = {
	plan?: ScheduledPlan;
	proposal?: ScheduleProposal;
	defaultCwd?: string;
	projects: string[];
	models: AvailableModel[];
	defaultModel?: SessionModelRef;
	getEntryAnchor?: () => Element | null | undefined;
	onClose: () => void;
	onDiscard?: () => Promise<void>;
} & (
	| { onSave: (draft: ScheduleDraft) => Promise<void>; onConfirmChange?: never }
	| {
			proposal: ScheduleProposal & { change: NonNullable<ScheduleProposal["change"]> };
			onSave?: never;
			onConfirmChange: () => Promise<void>;
	  }
);

type Mode = Exclude<ScheduleDraft["mode"], "memory">;
type RowName = "time" | "local" | "project" | "mode" | "model" | "permission" | "name";
type FocusField = "prompt" | "project" | "model" | "repeat" | "time" | "zone";
const NO_MODEL = "";
const modelKey = (model?: SessionModelRef) =>
	model ? JSON.stringify([model.provider, model.modelId]) : NO_MODEL;
const keyOfModel = (model: AvailableModel) => modelKey({ provider: model.provider, modelId: model.id });
const projectName = (cwd: string) => cwd.split(/[\\/]/).filter(Boolean).at(-1) ?? cwd;

function Row({
	row,
	label,
	value,
	expanded,
	toggle,
	children,
}: {
	row: RowName;
	label: string;
	value: string;
	expanded: boolean;
	toggle: (row: RowName) => void;
	children: ReactNode;
}) {
	return (
		<details className="sf-row" open={expanded}>
			{/* biome-ignore lint/a11y/noStaticElementInteractions: Native summary is a keyboard-operable disclosure control. */}
			<summary
				onClick={(event) => {
					event.preventDefault();
					toggle(row);
				}}
			>
				<span>{label}</span>
				<span className="sf-row-value">{value}</span>
				<ChevronDownIcon />
			</summary>
			<div className="sf-row-panel" data-sf-field={row}>
				{children}
			</div>
		</details>
	);
}

function LocalNotes() {
	const t = useT();
	return (
		<div className="sf-local-notes sf-hint">
			<p>{t("scheduleForm.localNote")}</p>
			<p>{t("scheduleForm.sleepNote")}</p>
		</div>
	);
}

function StopCondition({ value, existing = false }: { value: string; existing?: boolean }) {
	const t = useT();
	return (
		<div className="sf-stop-condition">
			<p className="font-medium">
				{t(existing ? "scheduleForm.stopConditionEnabled" : "scheduleForm.stopCondition")}
			</p>
			<p>{value}</p>
		</div>
	);
}

export function ScheduleForm({
	plan,
	proposal,
	defaultCwd,
	projects,
	models,
	defaultModel,
	getEntryAnchor,
	onSave,
	onConfirmChange,
	onClose,
	onDiscard,
}: ScheduleFormProps) {
	const t = useT();
	const { timing, reviewTiming, formatTime, offset } = useRuleCopy();
	const titleId = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const title = useRef<HTMLHeadingElement>(null);
	const body = useRef<HTMLDivElement>(null);
	useEdgeFade(body);
	const promptField = useRef<HTMLLabelElement>(null);
	const submitting = useRef(false);
	const initial = plan ?? proposal?.draft;
	const change = proposal?.change;
	const [now, setNow] = useState(Date.now);
	const [prompt, setPrompt] = useState(initial?.prompt ?? "");
	const [name, setName] = useState(initial?.name ?? "");
	const [mode, setMode] = useState<Mode>(
		initial?.mode === "memory" ? "dedicated" : (initial?.mode ?? "dedicated"),
	);
	const [chosenProject, setProject] = useState<string>();
	const [chosenModel, setModel] = useState<string>();
	const [thinking, setThinking] = useState(
		initial?.mode !== "wake" ? initial?.settings?.thinkingLevel : undefined,
	);
	const [permission, setPermission] = useState<ScheduleSettings["permission"]>(
		plan?.settings?.permission ?? "default",
	);
	const [notify, setNotify] = useState(initial?.notify ?? true);
	const [zone, setZone] = useState(
		() => initial?.timeZone ?? Intl.DateTimeFormat().resolvedOptions().timeZone,
	);
	const [inputs, setInputs] = useState(() => initRule(initial?.rule));
	const [confirming, setConfirming] = useState(Boolean(proposal));
	const [committing, setCommitting] = useState<"save" | "discard">();
	const busy = committing !== undefined;
	const [choosingFolder, setChoosingFolder] = useState(false);
	const [error, setError] = useState("");
	const [attention, setAttention] = useState<{ field: FocusField }>();

	const wake = mode === "wake";
	const modeLocked = Boolean(plan?.target || plan?.mode === "wake");
	const projectLocked = wake || modeLocked;
	const initialCwd = initial?.cwd ?? defaultCwd ?? "";
	const cwd = projectLocked ? initialCwd : (chosenProject ?? initialCwd);
	const available = models.filter((model) => model.authed);
	const modelId = chosenModel ?? modelKey(initial?.settings ?? defaultModel);
	const currentModel = available.find((entry) => keyOfModel(entry) === modelId);
	const storedSettings = plan?.currentSettings ?? proposal?.currentSettings;
	const settings = currentModel
		? {
				provider: currentModel.provider,
				modelId: currentModel.id,
				permission,
				...(thinking ? { thinkingLevel: thinking } : {}),
			}
		: undefined;
	const shownSettings = wake ? storedSettings : settings;
	const modelText = (ref: SessionModelRef) =>
		models.find((entry) => keyOfModel(entry) === modelKey(ref))?.label ?? `${ref.provider}/${ref.modelId}`;
	const modelLabel = wake
		? storedSettings
			? modelText(storedSettings)
			: t("scheduleForm.follow")
		: (currentModel?.label ??
			(modelId
				? t("scheduleForm.modelUnavailable", {
						model: initial?.settings
							? modelText(initial.settings)
							: defaultModel
								? modelText(defaultModel)
								: "—",
					})
				: t("scheduleForm.modelPlaceholder")));
	const thinkingLabel = (level?: string) =>
		level && isThinkingLevel(level) ? t(`thinkingLevels.${level}`) : t("scheduleForm.modelDefault");
	const levels = [
		...new Set([...(currentModel?.thinkingLevels ?? THINKING_LEVELS), ...(thinking ? [thinking] : [])]),
	];
	const permissionLabel = shownSettings
		? t(shownSettings.permission === "fullAccess" ? "scheduleForm.full" : "scheduleForm.standard")
		: wake
			? t("scheduleForm.follow")
			: t("scheduleForm.standard");
	const notifyLabel = t(notify ? "scheduleForm.onFinish" : "scheduleForm.off");
	const [advanced, setAdvanced] = useState(() => !proposal && (!cwd || (!wake && !currentModel)));
	const [advancedRow, setAdvancedRow] = useState<RowName>();
	const [timeOpen, setTimeOpen] = useState(false);
	const initialFocus = useRef<FocusField | undefined>(advanced ? (!cwd ? "project" : "model") : undefined);
	const built = buildRule(inputs, now, zone);
	const preview = change ? { times: [] } : previewRule(built, zone, now, plan);

	useLayoutEffect(() => {
		const popup = dialog.current;
		if (!popup) return;
		const previous = document.activeElement;
		popup.showModal();
		const origin = getEntryAnchor?.()?.getBoundingClientRect();
		if (origin?.width && origin.height) {
			const target = popup.getBoundingClientRect();
			popup.style.setProperty(
				"--sf-entry-x",
				`${origin.left + origin.width / 2 - target.left - target.width / 2}px`,
			);
			popup.style.setProperty("--sf-entry-y", `${origin.bottom + 6 - target.bottom}px`);
			popup.dataset.fromComposer = "";
		}
		return () => {
			delete popup.dataset.fromComposer;
			popup.close();
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
		};
	}, [getEntryAnchor]);

	useEffect(() => {
		if (change) return;
		const ticker = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(ticker);
	}, [change]);

	useEffect(() => {
		const scrollBody = body.current;
		if (!scrollBody) return;
		// Disclosure changes can affect scroll height without resizing the viewport or mounting content.
		const sync = () => syncEdgeFade(scrollBody);
		scrollBody.addEventListener("toggle", sync, true);
		scrollBody.addEventListener("transitionend", sync);
		return () => {
			scrollBody.removeEventListener("toggle", sync, true);
			scrollBody.removeEventListener("transitionend", sync);
		};
	}, []);

	// Measure only the resizable instructions field. The rest of the expanded
	// envelope is the height of the two main rows and seven closed Advanced rows.
	useLayoutEffect(() => {
		if (confirming) return;
		const prompt = promptField.current;
		const scrollBody = body.current;
		if (!prompt || !scrollBody) return;
		const observer = new ResizeObserver(() =>
			scrollBody.style.setProperty("--sf-prompt-height", `${prompt.offsetHeight}px`),
		);
		observer.observe(prompt);
		return () => observer.disconnect();
	}, [confirming]);

	useLayoutEffect(() => {
		if (confirming) {
			title.current?.focus({ preventScroll: true });
			return;
		}
		const field = attention?.field ?? initialFocus.current;
		initialFocus.current = undefined;
		if (!field) return;
		const root = dialog.current?.querySelector<HTMLElement>(`[data-sf-field='${field}']`);
		root?.querySelector<HTMLElement>("textarea, input:not(:disabled), button:not(:disabled)")?.focus();
	}, [confirming, attention]);

	const cleanError = () => {
		setError("");
		setAttention(undefined);
	};
	const chooseFolder = async () => {
		setChoosingFolder(true);
		try {
			const path = await getPi().pickDirectory();
			if (path) {
				setProject(path);
				cleanError();
			}
		} catch {
			setError(t("scheduleForm.chooseFolderFailed"));
		} finally {
			setChoosingFolder(false);
		}
	};
	const updateRule = (patch: Partial<RuleInputs>) => {
		setInputs((current) => ({ ...current, ...patch }));
		cleanError();
	};
	const toggleAdvanced = (row: RowName) => setAdvancedRow((current) => (current === row ? undefined : row));
	const reveal = (field: FocusField, message: string) => {
		setConfirming(false);
		setError(message);
		setAttention({ field });
		if (field === "project" || field === "model") {
			setAdvanced(true);
			setAdvancedRow(undefined);
		} else if (field === "time" || field === "zone") setTimeOpen(true);
	};

	async function commit(kind: "save" | "discard", change: () => Promise<void>, fallback: string) {
		if (submitting.current) return;
		submitting.current = true;
		setCommitting(kind);
		cleanError();
		try {
			await change();
		} catch (cause) {
			setError((cause instanceof Error && scheduleDiagnostic(t, cause.message)) || fallback);
			submitting.current = false;
			setCommitting(undefined);
		}
	}

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (submitting.current) return;
		if (change || !onSave) {
			if (onConfirmChange) await commit("save", onConfirmChange, t("scheduleForm.changeFailed"));
			return;
		}
		if (!prompt.trim()) return reveal("prompt", t("scheduleForm.promptRequired"));
		if (!cwd) return reveal("project", t("scheduleForm.projectRequired"));
		if (!wake && !settings) return reveal("model", t("scheduleForm.modelRequired"));
		const requestedAt = Date.now();
		const rule = buildRule(inputs, requestedAt, zone);
		const freshPreview = previewRule(rule, zone, requestedAt, plan);
		if (freshPreview.error)
			return reveal(
				freshPreview.error === "zoneInvalid"
					? "zone"
					: rule.type === "weekly" && !rule.days.length
						? "repeat"
						: "time",
				t(`scheduleForm.${freshPreview.error}`),
			);
		if (proposal && !confirming) {
			setConfirming(true);
			cleanError();
			return;
		}
		await commit(
			"save",
			() =>
				onSave({
					...(name.trim() ? { name: name.trim() } : {}),
					prompt: prompt.trim(),
					cwd,
					mode,
					notify,
					...(initial?.requireResult !== undefined ? { requireResult: initial.requireResult } : {}),
					rule,
					timeZone: zone,
					...(!wake && settings ? { settings } : {}),
				}),
			t("scheduleForm.saveFailed"),
		);
	}

	const localProjects = [...new Set([cwd, ...projects])].filter(Boolean);
	const hintRow = (row: "project" | "mode" | "model" | "permission", value: string, hint: string) => (
		<Row
			row={row}
			label={t(`scheduleForm.${row}`)}
			value={value}
			expanded={advancedRow === row}
			toggle={toggleAdvanced}
		>
			<p className="sf-hint">{hint}</p>
		</Row>
	);
	const summary = (label: string, value: string, detail?: ReactNode) => (
		<div>
			<dt>{label}</dt>
			<dd>
				{value}
				{detail && <small className="text-ui-12">{detail}</small>}
			</dd>
		</div>
	);
	const proposedName =
		name.trim() ||
		Array.from(prompt.trim().split(/\r?\n/, 1)[0] ?? "")
			.slice(0, 72)
			.join("") ||
		t("scheduleForm.untitled");
	const next = preview.times?.[0];
	const hasInvalid = Boolean(!cwd || !prompt.trim() || (!wake && !settings) || preview.error);
	const action = change
		? "confirmChange"
		: proposal
			? confirming
				? "enable"
				: "review"
			: plan
				? "save"
				: "create";

	return createPortal(
		<dialog
			ref={dialog}
			className="sf-dialog text-ui-13"
			data-proposal={Boolean(proposal) || undefined}
			data-confirming={confirming || undefined}
			aria-labelledby={titleId}
			onCancel={(event) => {
				event.preventDefault();
				if (!submitting.current) onClose();
			}}
		>
			<form className="sf-form" aria-busy={busy} onSubmit={submit}>
				<header className="sf-header">
					<h2 className="text-ui-18" id={titleId} ref={title} tabIndex={-1}>
						{t(
							change
								? "scheduleForm.changeTitle"
								: proposal && confirming
									? "scheduleForm.confirmTitle"
									: plan
										? "scheduleForm.editTitle"
										: "scheduleForm.addTitle",
						)}
					</h2>
					<button
						className="sf-icon"
						type="button"
						aria-label={t("scheduleForm.close")}
						disabled={busy}
						onClick={onClose}
					>
						<CloseIcon />
					</button>
				</header>
				{change && proposal ? (
					<div className="sf-body edge-fade" ref={body}>
						<ScheduleChangeReview change={change} draft={proposal.draft} />
					</div>
				) : confirming ? (
					<div className="sf-body edge-fade" ref={body}>
						<article className="sf-receipt" aria-label={t("scheduleForm.proposal")}>
							<div className="sf-receipt-head">
								<div className="sf-mark">
									<ClockIcon size={16} />
								</div>
								<h3 className="text-ui-16">{proposedName}</h3>
							</div>
							<p className="sf-prompt-summary">{prompt}</p>
							{proposal?.draft.stopCondition && <StopCondition value={proposal.draft.stopCondition} />}
							{initial?.requireResult && <p className="sf-hint">{t("scheduleForm.resultReportingNote")}</p>}
							<dl className="sf-summary-grid">
								{summary(
									t("scheduleForm.timing"),
									reviewTiming(built, next !== undefined),
									next === undefined ? zone : `${zone} · ${offset(next, zone)}`,
								)}
								{summary(
									t("scheduleForm.next"),
									next === undefined
										? t(`scheduleForm.${preview.error ?? "heldTime"}`)
										: formatTime(next, zone),
								)}
							</dl>
							{(wake || shownSettings?.permission === "fullAccess") && (
								<p className="sf-run-warning text-ui-12">
									{[
										wake && t("scheduleForm.wake"),
										shownSettings?.permission === "fullAccess" && t("scheduleForm.full"),
									]
										.filter(Boolean)
										.join(" · ")}
								</p>
							)}
						</article>
						{hasInvalid && <p className="sf-invalid">{t("scheduleForm.reviewErrors")}</p>}
						<details className="sf-advanced sf-run-settings">
							<summary>
								{t("scheduleForm.runDetails")}
								<ChevronDownIcon />
							</summary>
							<dl className="sf-summary-grid sf-run-details">
								{summary(
									t("scheduleForm.project"),
									cwd ? projectName(cwd) : t("scheduleForm.projectPlaceholder"),
									cwd && (
										<span className="sf-summary-path" title={cwd}>
											{cwd}
										</span>
									),
								)}
								{summary(t("scheduleForm.mode"), t(`scheduleForm.${mode}`))}
								{summary(
									t("scheduleForm.model"),
									modelLabel,
									shownSettings?.thinkingLevel && thinkingLabel(shownSettings.thinkingLevel),
								)}
								{summary(
									t("scheduleForm.permission"),
									permissionLabel,
									wake
										? t("scheduleForm.followPermission")
										: permission === "fullAccess"
											? t("scheduleForm.fullHint")
											: undefined,
								)}
								{summary(t("scheduleForm.notify"), notifyLabel)}
							</dl>
							<LocalNotes />
						</details>
					</div>
				) : (
					<div
						className="sf-body sf-editor-body edge-fade"
						data-expanded={advanced || undefined}
						data-reveal={attention ? "" : undefined}
						ref={body}
					>
						<label className="sf-prompt-field" data-sf-field="prompt" ref={promptField}>
							<span className="sr-only">{t("scheduleForm.prompt")}</span>
							<textarea
								aria-label={t("scheduleForm.prompt")}
								className="sf-prompt"
								placeholder={t("scheduleForm.promptPlaceholder")}
								value={prompt}
								onChange={(event) => {
									setPrompt(event.currentTarget.value);
									cleanError();
								}}
							/>
						</label>
						{plan?.stopCondition && <StopCondition value={plan.stopCondition} existing />}
						<div className="sf-group">
							<RepeatFields inputs={inputs} change={updateRule} />
							<Row
								row="time"
								label={t("scheduleForm.timing")}
								value={`${zone} · ${timing(built)}`}
								expanded={timeOpen}
								toggle={() => setTimeOpen((open) => !open)}
							>
								<TimeFields
									inputs={inputs}
									change={updateRule}
									now={now}
									timeZone={zone}
									onZoneChange={(value) => {
										setZone(value);
										cleanError();
									}}
									preview={preview}
								/>
							</Row>
						</div>
						<details className="sf-advanced" open={advanced}>
							{/* biome-ignore lint/a11y/noStaticElementInteractions: Native summary is a keyboard-operable disclosure control. */}
							<summary
								onClick={(event) => {
									event.preventDefault();
									cleanError();
									setAdvanced((open) => !open);
								}}
							>
								{t("scheduleForm.advanced")}
								<ChevronDownIcon />
							</summary>
							<div className="sf-group">
								<Row
									row="local"
									label={t("scheduleForm.local")}
									value={t("scheduleForm.localOnly")}
									expanded={advancedRow === "local"}
									toggle={toggleAdvanced}
								>
									<LocalNotes />
								</Row>
								<div className="sf-row">
									<ScheduleSelect
										row
										label={t("scheduleForm.notify")}
										options={[
											{ value: "yes", label: t("scheduleForm.onFinish") },
											{ value: "no", label: t("scheduleForm.off") },
										]}
										value={notify ? "yes" : "no"}
										onChange={(value) => setNotify(value === "yes")}
									/>
								</div>
								{projectLocked ? (
									hintRow("project", projectName(cwd), cwd)
								) : (
									<div className="sf-row" data-sf-field="project">
										{localProjects.length ? (
											<ScheduleSelect
												row
												width={380}
												label={t("scheduleForm.project")}
												displayValue={cwd ? projectName(cwd) : t("scheduleForm.projectPlaceholder")}
												options={localProjects.map((value) => ({ value, label: value }))}
												value={cwd}
												disabled={choosingFolder || busy}
												action={{ label: t("scheduleForm.chooseFolder"), onClick: chooseFolder }}
												onChange={(value) => {
													setProject(value);
													cleanError();
												}}
											/>
										) : (
											<button
												className="sf-row-trigger"
												type="button"
												aria-label={t("scheduleForm.project")}
												disabled={choosingFolder || busy}
												onClick={() => void chooseFolder()}
											>
												<span>{t("scheduleForm.project")}</span>
												<span className="sf-row-value">{t("scheduleForm.chooseFolder")}</span>
												<FolderOpenIcon />
											</button>
										)}
									</div>
								)}
								{modeLocked ? (
									hintRow("mode", t(`scheduleForm.${mode}`), t(`scheduleForm.${mode}Hint`))
								) : (
									<div className="sf-row">
										<ScheduleSelect
											row
											width={310}
											label={t("scheduleForm.mode")}
											options={(initial?.mode === "wake"
												? (["dedicated", "fresh", "wake"] as const)
												: (["dedicated", "fresh"] as const)
											).map((value) => ({
												value,
												label: t(`scheduleForm.${value}`),
												description: t(`scheduleForm.${value}Hint`),
											}))}
											value={mode}
											onChange={(value) => {
												setMode(value as Mode);
												cleanError();
											}}
										/>
									</div>
								)}
								{wake ? (
									hintRow(
										"model",
										shownSettings?.thinkingLevel
											? `${modelLabel} · ${thinkingLabel(shownSettings.thinkingLevel)}`
											: modelLabel,
										t("scheduleForm.followModel"),
									)
								) : (
									<div className="sf-row sf-model-fields" data-sf-field="model">
										<ScheduleSelect
											row
											width={340}
											label={t("scheduleForm.model")}
											value={modelId}
											displayValue={modelLabel}
											options={available.map((model) => ({
												value: keyOfModel(model),
												label: `${model.label} · ${model.providerName}`,
											}))}
											searchable={t("scheduleForm.search")}
											onChange={(value) => {
												setModel(value);
												if (value !== modelId) setThinking(undefined);
												cleanError();
											}}
										/>
										{currentModel && levels.length > 0 && (
											<ScheduleSelect
												row
												label={t("scheduleForm.thinking")}
												options={["", ...levels].map((value) => ({ value, label: thinkingLabel(value) }))}
												value={thinking ?? ""}
												onChange={(value) => setThinking(value || undefined)}
											/>
										)}
									</div>
								)}
								{wake ? (
									hintRow("permission", permissionLabel, t("scheduleForm.followPermission"))
								) : (
									<div className="sf-row" data-warning={permission === "fullAccess" || undefined}>
										<ScheduleSelect
											row
											width={310}
											label={t("scheduleForm.permission")}
											options={[
												{
													value: "default",
													label: t("scheduleForm.standard"),
													description: t("scheduleForm.standardHint"),
												},
												{
													value: "fullAccess",
													label: t("scheduleForm.full"),
													description: <span className="sf-warning">{t("scheduleForm.fullHint")}</span>,
												},
											]}
											value={permission}
											onChange={(value) => setPermission(value as ScheduleSettings["permission"])}
										/>
									</div>
								)}
								<Row
									row="name"
									label={t("scheduleForm.name")}
									value={name || t("scheduleForm.autoName")}
									expanded={advancedRow === "name"}
									toggle={toggleAdvanced}
								>
									<input
										type="text"
										aria-label={t("scheduleForm.name")}
										placeholder={t("scheduleForm.namePlaceholder")}
										maxLength={80}
										value={name}
										onChange={(event) => setName(event.currentTarget.value)}
									/>
								</Row>
							</div>
						</details>
					</div>
				)}
				<footer className="sf-footer">
					{error && (
						<span role="alert" className="sf-invalid">
							{error}
						</span>
					)}
					<div className="sf-actions">
						<button
							type="button"
							className="sf-button"
							disabled={busy}
							onClick={
								onDiscard ? () => void commit("discard", onDiscard, t("scheduleForm.discardFailed")) : onClose
							}
						>
							{t(onDiscard ? "scheduleForm.discardProposal" : "scheduleForm.cancel")}
						</button>
						{confirming && !change && (
							<button
								type="button"
								className="sf-button"
								disabled={busy}
								onClick={() => {
									setConfirming(false);
									cleanError();
								}}
							>
								{t("scheduleForm.edit")}
							</button>
						)}
						<button
							type="submit"
							className="sf-button sf-primary"
							disabled={busy || (change ? !onConfirmChange : !prompt.trim())}
						>
							{t(`scheduleForm.${committing === "save" ? "saving" : action}`)}
						</button>
					</div>
				</footer>
			</form>
		</dialog>,
		document.body,
	);
}
