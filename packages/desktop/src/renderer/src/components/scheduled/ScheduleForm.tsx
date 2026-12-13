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
import { ChevronDownIcon, ClockIcon, CloseIcon } from "../icons";
import { ScheduleSelect } from "./schedule-form-pickers";
import {
	buildRule,
	Field,
	initRule,
	previewRule,
	RepeatFields,
	type RuleInputs,
	TimeFields,
	useRuleCopy,
} from "./schedule-form-rule";
import "./schedule-form.css";

interface ScheduleFormProps {
	plan?: ScheduledPlan;
	proposal?: ScheduleProposal;
	defaultCwd?: string;
	projects: string[];
	models: AvailableModel[];
	defaultModel?: SessionModelRef;
	onSave: (draft: ScheduleDraft) => Promise<void>;
	onClose: () => void;
}

type Mode = ScheduleDraft["mode"];
type RowName = "repeat" | "time" | "local" | "notify" | "project" | "mode" | "model" | "permission" | "name";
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

export function ScheduleForm({
	plan,
	proposal,
	defaultCwd,
	projects,
	models,
	defaultModel,
	onSave,
	onClose,
}: ScheduleFormProps) {
	const t = useT();
	const { repeat, timing, formatTime, offset } = useRuleCopy();
	const titleId = useId();
	const dialog = useRef<HTMLDialogElement>(null);
	const title = useRef<HTMLHeadingElement>(null);
	const body = useRef<HTMLDivElement>(null);
	useEdgeFade(body);
	const promptField = useRef<HTMLLabelElement>(null);
	const submitting = useRef(false);
	const initial = plan ?? proposal?.draft;
	const [now, setNow] = useState(Date.now);
	const [prompt, setPrompt] = useState(initial?.prompt ?? "");
	const [name, setName] = useState(initial?.name ?? "");
	const [mode, setMode] = useState<Mode>(initial?.mode ?? "dedicated");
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
	const [saving, setSaving] = useState(false);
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
	const [advancedRow, setAdvancedRow] = useState<RowName | undefined>(() =>
		advanced ? (!cwd ? "project" : "model") : undefined,
	);
	const [primaryRow, setPrimaryRow] = useState<RowName>();
	const initialFocus = useRef(advanced ? advancedRow : undefined);
	const built = buildRule(inputs, now, zone);
	const preview = previewRule(built, zone, now, plan);

	useLayoutEffect(() => {
		const popup = dialog.current;
		const previous = document.activeElement;
		popup?.showModal();
		return () => {
			popup?.close();
			if (previous instanceof HTMLElement && previous.isConnected) previous.focus({ preventScroll: true });
		};
	}, []);

	useEffect(() => {
		const ticker = window.setInterval(() => setNow(Date.now()), 30_000);
		return () => window.clearInterval(ticker);
	}, []);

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
	const togglePrimary = (row: RowName) => setPrimaryRow((current) => (current === row ? undefined : row));
	const toggleAdvanced = (row: RowName) => setAdvancedRow((current) => (current === row ? undefined : row));
	const reveal = (field: FocusField, message: string) => {
		setConfirming(false);
		setError(message);
		setAttention({ field });
		if (field === "project" || field === "model") {
			setAdvanced(true);
			setAdvancedRow(field);
		} else if (field !== "prompt") setPrimaryRow(field === "repeat" ? "repeat" : "time");
	};

	async function submit(event: FormEvent) {
		event.preventDefault();
		if (submitting.current) return;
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
		submitting.current = true;
		setSaving(true);
		cleanError();
		try {
			await onSave({
				...(name.trim() ? { name: name.trim() } : {}),
				prompt: prompt.trim(),
				cwd,
				mode,
				notify,
				rule,
				timeZone: zone,
				...(!wake && settings ? { settings } : {}),
			});
		} catch (cause) {
			setError(
				(cause instanceof Error && scheduleDiagnostic(t, cause.message)) || t("scheduleForm.saveFailed"),
			);
			submitting.current = false;
			setSaving(false);
		}
	}

	const localProjects = [...new Set([cwd, ...projects])].filter(Boolean);
	const summary = (label: string, value: string, detail?: string) => (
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
	const action = proposal ? (confirming ? "enable" : "review") : plan ? "save" : "create";

	return createPortal(
		<dialog
			ref={dialog}
			className="sf-dialog text-ui-13"
			aria-labelledby={titleId}
			onCancel={(event) => {
				event.preventDefault();
				if (!submitting.current) onClose();
			}}
		>
			<form className="sf-form" onSubmit={submit}>
				<header className="sf-header">
					<h2 className="text-ui-18" id={titleId} ref={title} tabIndex={-1}>
						{t(
							proposal && confirming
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
						disabled={saving}
						onClick={onClose}
					>
						<CloseIcon />
					</button>
				</header>
				{confirming ? (
					<div className="sf-body edge-fade" ref={body}>
						<p className="sf-intro text-ui-14">{t("scheduleForm.intro")}</p>
						<article className="sf-receipt" aria-label={t("scheduleForm.proposal")}>
							<div className="sf-receipt-head">
								<div className="sf-mark">
									<ClockIcon size={16} />
								</div>
								<div>
									<div className="sf-hint text-ui-11">{t("scheduleForm.proposal")}</div>
									<h3 className="text-ui-16">{proposedName}</h3>
								</div>
								<span className="sf-badge text-ui-11">{t("scheduleForm.pending")}</span>
							</div>
							<p className="sf-prompt-summary">{prompt}</p>
							<dl className="sf-summary-grid">
								{summary(
									t("scheduleForm.timing"),
									`${repeat(built)} · ${timing(built)}`,
									next === undefined ? zone : `${zone} · ${offset(next, zone)}`,
								)}
								{summary(
									t("scheduleForm.next"),
									next === undefined
										? t(`scheduleForm.${preview.error ?? "heldTime"}`)
										: formatTime(next, zone),
								)}
								{summary(
									t("scheduleForm.project"),
									cwd ? projectName(cwd) : t("scheduleForm.projectPlaceholder"),
									cwd,
								)}
								{summary(t("scheduleForm.mode"), t(`scheduleForm.${mode}`), t(`scheduleForm.${mode}Hint`))}
								{summary(
									t("scheduleForm.model"),
									modelLabel,
									[
										shownSettings && thinkingLabel(shownSettings.thinkingLevel),
										wake && t("scheduleForm.followModel"),
									]
										.filter(Boolean)
										.join(" · "),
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
						</article>
						{hasInvalid && <p className="sf-invalid">{t("scheduleForm.reviewErrors")}</p>}
						<details className="sf-advanced">
							<summary>
								{t("scheduleForm.localOnly")}
								<ChevronDownIcon />
							</summary>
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
						<div className="sf-group">
							<Row
								row="repeat"
								label={t("scheduleForm.repeat")}
								value={repeat(built)}
								expanded={primaryRow === "repeat"}
								toggle={togglePrimary}
							>
								<RepeatFields inputs={inputs} change={updateRule} />
							</Row>
							<Row
								row="time"
								label={t("scheduleForm.timing")}
								value={`${zone} · ${timing(built)}`}
								expanded={primaryRow === "time"}
								toggle={togglePrimary}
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
								<Row
									row="notify"
									label={t("scheduleForm.notify")}
									value={notifyLabel}
									expanded={advancedRow === "notify"}
									toggle={toggleAdvanced}
								>
									<ScheduleSelect
										label={t("scheduleForm.notify")}
										options={[
											{ value: "yes", label: t("scheduleForm.onFinish") },
											{ value: "no", label: t("scheduleForm.off") },
										]}
										value={notify ? "yes" : "no"}
										onChange={(value) => setNotify(value === "yes")}
									/>
								</Row>
								<Row
									row="project"
									label={t("scheduleForm.project")}
									value={cwd ? projectName(cwd) : t("scheduleForm.projectPlaceholder")}
									expanded={advancedRow === "project"}
									toggle={toggleAdvanced}
								>
									{localProjects.length > 0 && (
										<ScheduleSelect
											label={t("scheduleForm.project")}
											placeholder={t("scheduleForm.projectPlaceholder")}
											options={localProjects.map((value) => ({ value, label: value }))}
											value={cwd}
											disabled={projectLocked}
											onChange={(value) => {
												setProject(value);
												cleanError();
											}}
										/>
									)}
									{!projectLocked && (
										<button
											className="sf-text-button justify-self-start"
											type="button"
											disabled={choosingFolder || saving}
											onClick={() => void chooseFolder()}
										>
											{t("scheduleForm.chooseFolder")}
										</button>
									)}
								</Row>
								<Row
									row="mode"
									label={t("scheduleForm.mode")}
									value={t(`scheduleForm.${mode}`)}
									expanded={advancedRow === "mode"}
									toggle={toggleAdvanced}
								>
									<ScheduleSelect
										label={t("scheduleForm.mode")}
										options={(initial?.mode === "wake"
											? (["dedicated", "fresh", "wake"] as const)
											: (["dedicated", "fresh"] as const)
										).map((value) => ({ value, label: t(`scheduleForm.${value}`) }))}
										value={mode}
										disabled={modeLocked}
										onChange={(value) => {
											setMode(value as Mode);
											cleanError();
										}}
									/>
									<p className="sf-hint">{t(`scheduleForm.${mode}Hint`)}</p>
								</Row>
								<Row
									row="model"
									label={t("scheduleForm.model")}
									value={
										shownSettings?.thinkingLevel
											? `${modelLabel} · ${thinkingLabel(shownSettings.thinkingLevel)}`
											: modelLabel
									}
									expanded={advancedRow === "model"}
									toggle={toggleAdvanced}
								>
									{wake ? (
										<p className="sf-hint">{t("scheduleForm.followModel")}</p>
									) : (
										<>
											<ScheduleSelect
												label={t("scheduleForm.model")}
												value={modelId}
												placeholder={modelLabel}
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
												<Field label={t("scheduleForm.thinking")}>
													<ScheduleSelect
														label={t("scheduleForm.thinking")}
														options={["", ...levels].map((value) => ({ value, label: thinkingLabel(value) }))}
														value={thinking ?? ""}
														onChange={(value) => setThinking(value || undefined)}
													/>
												</Field>
											)}
										</>
									)}
								</Row>
								<Row
									row="permission"
									label={t("scheduleForm.permission")}
									value={permissionLabel}
									expanded={advancedRow === "permission"}
									toggle={toggleAdvanced}
								>
									{!wake && (
										<ScheduleSelect
											label={t("scheduleForm.permission")}
											options={[
												{ value: "default", label: t("scheduleForm.standard") },
												{ value: "fullAccess", label: t("scheduleForm.full") },
											]}
											value={permission}
											onChange={(value) => setPermission(value as ScheduleSettings["permission"])}
										/>
									)}
									<p className={permission === "fullAccess" && !wake ? "sf-warning" : "sf-hint"}>
										{t(
											wake
												? "scheduleForm.followPermission"
												: permission === "fullAccess"
													? "scheduleForm.fullHint"
													: "scheduleForm.standardHint",
										)}
									</p>
								</Row>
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
						<button type="button" className="sf-button" disabled={saving} onClick={onClose}>
							{t("scheduleForm.cancel")}
						</button>
						{confirming && (
							<button
								type="button"
								className="sf-button"
								disabled={saving}
								onClick={() => {
									setConfirming(false);
									cleanError();
								}}
							>
								{t("scheduleForm.edit")}
							</button>
						)}
						<button type="submit" className="sf-button sf-primary" disabled={saving || !prompt.trim()}>
							{t(`scheduleForm.${saving ? "saving" : action}`)}
						</button>
					</div>
				</footer>
			</form>
		</dialog>,
		document.body,
	);
}
