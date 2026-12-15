import {
	type AvailableModel,
	isThinkingLevel,
	LOCAL_ENVIRONMENT,
	MEMORY_PLAN_ID,
	type MemoryCommand,
	type MemoryLogEntry,
	type MemoryPreview,
	type MemoryRange,
	type MemoryTask,
	THINKING_LEVELS,
	type ThinkingLevel,
} from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { getPi } from "../../api";
import { getExecutionApi } from "../../environment-api";
import { useI18nStore, useT } from "../../i18n";
import { formatScheduledTime } from "../../lib/scheduled-display";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { changeMemory, memoryResultText, useMemory } from "../../stores/memory";
import { openScheduledHistory, useScheduledTasksStore } from "../../stores/scheduled-tasks";
import { useLocalSettingsStore } from "../../stores/settings";
import { Select } from "../ui/Select";
import { HintIcon } from "./HintIcon";
import { SettingsSwitchRow } from "./SettingsSwitchRow";

const button = "rounded-lg px-3 py-1.5 text-ui-12 font-medium text-ink hover:bg-hover disabled:opacity-50";
const primary = "rounded-lg bg-ink px-3 py-1.5 text-ui-12 font-medium text-canvas disabled:opacity-50";
const section = "flex flex-col gap-3 pt-4";
const date = (time: number) => new Date(time).toLocaleString();

function SessionLog({ entries }: { entries: MemoryLogEntry[] }) {
	const t = useT();
	const ref = useRef<HTMLPreElement>(null);
	useEdgeFade(ref);
	return (
		<pre
			ref={ref}
			className="edge-fade max-h-80 w-full overflow-auto rounded-lg bg-hover p-3 whitespace-pre-wrap"
		>
			{entries.map((l) => `${t(`memory.${l.role}`)}\n${l.text}`).join("\n\n") || t("memory.emptyLog")}
		</pre>
	);
}
function Execution({
	task,
	enabled,
	send,
}: {
	task: MemoryTask;
	enabled: boolean;
	send: (c: MemoryCommand) => void;
}) {
	const t = useT();
	const [source, setSource] = useState<string | null>();
	const [log, setLog] = useState<MemoryLogEntry[]>();
	const [error, setError] = useState("");
	const tokens = task.attempts.reduce((sum, a) => sum + a.tokens, 0);
	return (
		<details className="py-3 text-ui-12">
			<summary className="cursor-pointer text-ink-2">
				{t(`memory.${task.kind}`)} · {t(`memory.${task.status}`)} · {date(task.createdAt)}
				{task.total > 0 && ` · ${task.completed}/${task.total}`} · {tokens} {t("memory.tokens")}
			</summary>
			<div className="mt-3 flex flex-col items-start gap-2 break-words text-ink-dim select-text">
				{task.source && (
					<p>
						{task.source.cwd} · {task.source.sessionId} / {task.source.entryId}
					</p>
				)}
				{task.source && (
					<button
						className={button}
						type="button"
						onClick={() =>
							void getPi()
								.memorySource({ id: task.id })
								.then(setSource, (e) => setError(String(e)))
						}
					>
						{t("memory.source")}
					</button>
				)}
				{source !== undefined && <p className="whitespace-pre-wrap">{source ?? t("memory.missing")}</p>}
				{task.content && <p>{task.content}</p>}
				{task.kind === "backfill" && (
					<p>
						{date(task.from ?? 0)} – {date(task.to ?? task.createdAt)}
					</p>
				)}
				<p className="whitespace-pre-wrap">
					{memoryResultText(task, t) || (task.status === "done" && !task.total ? t("memory.empty") : null)}
				</p>
				{task.changed.length > 0 && (
					<p>
						{task.changed.join(" · ")} {task.commit?.slice(0, 10)}
					</p>
				)}
				{task.outcomes?.length ? <p className="whitespace-pre-wrap">{task.outcomes.join("\n")}</p> : null}
				{enabled && task.kind !== "query" && task.status !== "done" && (
					<button
						className={button}
						type="button"
						onClick={() =>
							send({
								action:
									task.status === "paused"
										? "resume"
										: task.status === "failed" || task.status === "interrupted"
											? "retry"
											: "pause",
								taskId: task.id,
							})
						}
					>
						{t(
							task.status === "paused"
								? "memory.resume"
								: task.status === "running" || task.status === "queued"
									? "memory.pause"
									: "media.retry",
						)}
					</button>
				)}
				{task.attempts.map((a) => (
					<button
						key={a.sessionId}
						type="button"
						className={button}
						onClick={() =>
							void getPi()
								.memoryLog({ id: a.sessionId })
								.then(setLog, (e) => setError(String(e)))
						}
					>
						{t("memory.inspect")} · {a.model} · {date(a.startedAt)} · {a.tokens} {t("memory.tokens")} · $
						{a.cost?.toFixed(4) ?? "—"}
					</button>
				))}
				{error && <p role="alert">{error}</p>}
				{log && <SessionLog entries={log} />}
			</div>
		</details>
	);
}

export function MemoryPanel() {
	const t = useT();
	const { snapshot, error } = useMemory();
	const language = useI18nStore((s) => s.language);
	const [failure, fail] = useState("");
	const [busy, setBusy] = useState(false);
	const [confirm, setConfirm] = useState(false);
	const [models, setModels] = useState<AvailableModel[]>([]);
	const [range, setRange] = useState<MemoryRange>(7);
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
		void run(async () => {
			await changeMemory(command);
			setPreview(undefined);
		});
	if (!snapshot || !settings) return <p>{error || "…"}</p>;
	const model = settings.model;
	const selected = models.find((m) => m.provider === model?.provider && m.id === model.modelId);
	const fallback = { value: "", label: t("memory.default") };
	const latest = snapshot.tasks.findLast((task) => task.kind === "consolidate");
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
								className={button}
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
										...models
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
								className={button}
								disabled={busy}
								onClick={() => send({ action: "consolidate" })}
							>
								{t("memory.now")}
							</button>
						</div>
						{plan && (
							<div className="flex flex-wrap items-center gap-3 text-ui-12 text-ink-dim">
								{plan.rule.type === "daily" && (
									<input
										type="time"
										aria-label={t("memory.daily")}
										value={plan.rule.time}
										onChange={(e) => {
											if (e.target.value) send({ action: "time", time: e.target.value });
										}}
									/>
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
						{latest && (
							<p className="text-ui-12 text-ink-dim">
								{date(latest.createdAt)} · {t(`memory.${latest.status}`)} · {latest.completed}/{latest.total}{" "}
								{latest.error ||
									latest.summary ||
									(!latest.total && latest.status === "done" ? t("memory.empty") : "")}
							</p>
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
								className={button}
								onClick={() => void run(async () => setPreview(await getPi().previewMemory({ range })))}
							>
								{t("memory.preview")}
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
			{snapshot.tasks.length > 0 && (
				<section className={section}>
					<h3 className="font-medium">{t("memory.history")}</h3>
					{snapshot.tasks
						.slice()
						.reverse()
						.map((task) => (
							<Execution key={task.id} task={task} enabled={enabled} send={send} />
						))}
				</section>
			)}
		</div>
	);
}
