import { HistoryIcon } from "@icons";
import {
	type AvailableModel,
	isThinkingLevel,
	LOCAL_ENVIRONMENT,
	MEMORY_PLAN_ID,
	type MemoryCommand,
	type MemoryPreview,
	type MemoryRange,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@percho/shared";
import { useEffect, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { useI18nStore, useT } from "../../i18n";
import { modelsInDisplayOrder } from "../../lib/model-display-order";
import { formatScheduledTime } from "../../lib/scheduled-display";
import { changeMemory, useMemory } from "../../stores/memory";
import { openScheduledHistory, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useLocalSettingsStore } from "../../stores/settings";
import { TimePicker } from "../scheduled/schedule-form-pickers";
import { ConfirmDialog } from "../ui/ConfirmDialog";
import { Select } from "../ui/Select";
import { HintIcon } from "./HintIcon";
import { MemoryActivity } from "./MemoryActivity";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const button = "rounded-lg px-3 py-1.5 text-ui-12 font-medium text-ink hover:bg-hover disabled:opacity-50";
const primary =
	"inline-flex min-h-8 shrink-0 items-center justify-center gap-1.5 whitespace-nowrap rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-canvas enabled:hover:opacity-90 disabled:opacity-50";
const section = "flex flex-col gap-3 pt-4";
const date = (time: number) => new Date(time).toLocaleString();

export function MemoryPanel() {
	const t = useT();
	const { snapshot, error } = useMemory();
	const language = useI18nStore((s) => s.language);
	const [failure, fail] = useState("");
	const [busy, setBusy] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const [models, setModels] = useState<AvailableModel[]>([]);
	const displayOrder = useLocalSettingsStore((s) => s.modelPrefs?.modelDisplayOrder);
	const providerOrder = useLocalSettingsStore((s) => s.modelPrefs?.providerDisplayOrder);
	const [range, setRange] = useState<MemoryRange>(7);
	const [switchModel, setSwitchModel] = useState<{
		command: MemoryCommand;
		from: string;
		to: string;
	}>();
	const [preview, setPreview] = useState<MemoryPreview>();
	const plan = useScheduledTasksStore((state) => state.snapshot.plans.find((p) => p.id === MEMORY_PLAN_ID));
	const settings = snapshot?.settings;
	const enabled = !!settings?.enabled;
	useEffect(() => {
		if (enabled)
			void getExecutionApi(LOCAL_ENVIRONMENT)
				.listModels()
				.then(setModels, (e) => fail(String(e)));
	}, [enabled]);
	async function run(operation: () => Promise<unknown>) {
		setBusy(true);
		fail("");
		try {
			await operation();
			setConfirm(false);
		} catch (e) {
			fail(String(e));
		} finally {
			setBusy(false);
		}
	}
	const send = (command: MemoryCommand) =>
		run(async () => {
			if ((command.action === "retry" || command.action === "resume") && !command.approvedModel) {
				const previous = snapshot?.tasks.find((task) => task.id === command.taskId)?.approvedModel;
				if (previous) {
					const current = await getPi().getMemoryModel();
					if (previous.provider !== current.provider || previous.modelId !== current.modelId) {
						setSwitchModel({
							command: { ...command, approvedModel: current },
							from: `${previous.provider}/${previous.modelId}`,
							to: `${current.provider}/${current.modelId}`,
						});
						return;
					}
				}
			}
			await changeMemory(command);
			setPreview(undefined);
		});
	if (!snapshot || !settings) return <p>{error || "…"}</p>;
	const model = settings.model;
	const selected = models.find((m) => m.provider === model?.provider && m.id === model.modelId);
	const fallback = { value: "", label: t("memory.default") };

	return (
		<div className="flex flex-col gap-5 text-ui-13 text-ink">
			<section className="flex flex-col gap-2">
				<SettingsSwitchRow
					title={t("memory.title")}
					hint={t("memory.retention")}
					checked={enabled}
					disabled={busy}
					onCheckedChange={(on) => (on ? setConfirm(true) : send({ action: "disable" }))}
				/>
				<p className="text-ui-12 leading-relaxed text-ink-dim">{t("memory.notice")}</p>
				{confirm && !enabled && (
					<div className="space-y-2 rounded-xl bg-hover p-3 text-ui-12">
						<p className="leading-relaxed text-ink-2">{t("memory.consent")}</p>
						<div className="flex gap-2">
							<button
								type="button"
								className={primary}
								disabled={busy}
								onClick={() => send({ action: "enable" })}
							>
								{t("memory.enable")}
							</button>
							<button type="button" className={button} onClick={() => setConfirm(false)}>
								{t("media.cancel")}
							</button>
						</div>
					</div>
				)}
			</section>
			{(failure || error) && (
				<p role="alert" className="break-words text-ui-12 text-ink-2">
					{failure || error}
				</p>
			)}
			{enabled && (
				<>
					<section className={section}>
						<div className="flex items-center justify-between">
							<div className="flex items-center gap-1.5">
								<h3 className="font-medium">{t("memory.repository")}</h3>
								<HintIcon
									label={`${snapshot.directory} · ${t(snapshot.git ? "memory.git" : "memory.noGit")}`}
								/>
							</div>
							<button
								className={primary}
								type="button"
								onClick={() => void run(() => getPi().openPath({ target: snapshot.directory, cwd: null }))}
							>
								{t("memory.open")}
							</button>
						</div>
						<div className="grid grid-cols-2 gap-3">
							<div className="min-w-0">
								<p className="mb-2">{t("memory.model")}</p>
								<Select
									ariaLabel={t("memory.model")}
									disabled={busy}
									value={model ? `${model.provider}/${model.modelId}` : ""}
									options={[
										fallback,
										...modelsInDisplayOrder(models, displayOrder, providerOrder)
											.filter((m) => m.authed)
											.map((m) => ({
												value: `${m.provider}/${m.id}`,
												label: `${m.providerName} · ${m.label}`,
											})),
									]}
									onChange={(value) => {
										const item = models.find((m) => `${m.provider}/${m.id}` === value);
										send({
											action: "configure",
											model: item ? { provider: item.provider, modelId: item.id } : undefined,
										});
									}}
								/>
							</div>
							<div>
								<p className="mb-2">{t("memory.thinking")}</p>
								<Select
									ariaLabel={t("memory.thinking")}
									disabled={busy}
									value={settings.thinkingLevel ?? ""}
									options={[
										fallback,
										...(selected?.thinkingLevels ?? THINKING_LEVELS).filter(isThinkingLevel).map((value) => ({
											value,
											label: t(`thinkingLevels.${value}`),
										})),
									]}
									onChange={(value) =>
										send({
											action: "configure",
											model,
											thinkingLevel: (value || undefined) as ThinkingLevel | undefined,
										})
									}
								/>
							</div>
						</div>
						{model && !selected?.authed && <p>{t("memory.missingModel")}</p>}
					</section>
					<section className={section}>
						<div className="flex items-center justify-between">
							<h3 className="font-medium">{t("memory.daily")}</h3>
							<button
								type="button"
								className={primary}
								disabled={busy}
								onClick={() => send({ action: "consolidate" })}
							>
								{t("memory.now")}
							</button>
						</div>
						{plan && (
							<div className="flex flex-wrap items-center gap-3 text-ui-12 text-ink-dim">
								{plan.rule.type === "daily" && (
									<div className="w-24 text-ui-13 tabular-nums">
										<TimePicker value={plan.rule.time} onChange={(time) => send({ action: "time", time })} />
									</div>
								)}
								{plan.nextAt
									? t("scheduledTasks.next", {
											when: formatScheduledTime(plan.nextAt, plan.timeZone, language),
										})
									: t(`scheduledTasks.${plan.status}`)}
								<button
									className={button}
									type="button"
									onClick={() => {
										useLocalSettingsStore.getState().setOpen(false);
										openScheduledHistory(plan.id);
									}}
								>
									{t("scheduledTasks.history")}
								</button>
							</div>
						)}
						<div className="flex items-center gap-3">
							<Select
								className="max-w-48"
								ariaLabel={t("memory.backfill")}
								value={String(range)}
								options={[
									{ value: "7", label: t("memory.week") },
									{ value: "30", label: t("memory.month") },
									{ value: "all", label: t("memory.all") },
								]}
								onChange={(value) => {
									setPreview(undefined);
									setRange(value === "all" ? "all" : value === "7" ? 7 : 30);
								}}
							/>
							<button
								disabled={busy}
								type="button"
								className={primary}
								onClick={() => void run(async () => setPreview(await getPi().previewMemory({ range })))}
							>
								<HistoryIcon />
								{t("memory.backfill")}
							</button>
						</div>
						{preview && (
							<div className="space-y-2 rounded-xl bg-hover p-3 text-ui-12">
								<p>
									{date(preview.from)} – {date(preview.to)}
								</p>
								<p>
									{preview.model} · {t("memory.risk", { count: preview.count })}
								</p>
								<div className="flex gap-2">
									<button
										className={primary}
										disabled={busy || !preview.count}
										type="button"
										onClick={() => send({ action: "backfill", preview })}
									>
										{t("memory.start")}
									</button>
									<button type="button" className={button} onClick={() => setPreview(undefined)}>
										{t("media.cancel")}
									</button>
								</div>
							</div>
						)}
					</section>
				</>
			)}
			{switchModel && (
				<ConfirmDialog
					title={t("memory.switchTitle")}
					description={t("memory.switchDescription", { from: switchModel.from, to: switchModel.to })}
					confirmLabel={t("memory.switchContinue")}
					cancelLabel={t("media.cancel")}
					onCancel={() => setSwitchModel(undefined)}
					onConfirm={() => {
						setSwitchModel(undefined);
						void send(switchModel.command);
					}}
				/>
			)}
			{snapshot.tasks.length > 0 && (
				<MemoryActivity tasks={snapshot.tasks} enabled={enabled} busy={busy} send={send} />
			)}
		</div>
	);
}
