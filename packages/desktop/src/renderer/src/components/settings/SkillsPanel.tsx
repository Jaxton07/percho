import { environmentEntityRef, type LoadedSkill, sameEnvironment } from "@percho/shared";
import { useEffect, useState } from "react";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { isRemoteProjectReady, useRemoteConnectionStore } from "../../stores/remote-connection";
import { useSessionsStore } from "../../stores/sessions";
import { useSettingsStore } from "../../stores/settings";
import { Switch } from "../ui/Switch";
import { DetailDialog } from "./extensions/DetailDialog";
import { card, grid } from "./plugin-card-styles";

function SkillCard({
	skill,
	blocked,
	onChange,
}: {
	skill: LoadedSkill;
	blocked: boolean;
	onChange?: (enabled: boolean) => void;
}) {
	const t = useT();
	const [opener, setOpener] = useState<HTMLButtonElement | null>(null);
	const scope = t(
		skill.scope === "project"
			? "settings.skills.scopeProject"
			: skill.scope === "temporary"
				? "settings.skills.scopeTemporary"
				: "settings.skills.scopeUser",
	);
	const meta = (
		<span className="flex items-center gap-2 text-ui-11 text-ink-faint">
			{scope}
			{skill.disableModelInvocation && (
				<span className="rounded-md border border-border px-1 text-ui-10">
					{t("settings.skills.manualOnly")}
				</span>
			)}
		</span>
	);
	return (
		<li className={`relative ${card}`}>
			<button
				type="button"
				aria-haspopup="dialog"
				aria-label={skill.name}
				onClick={(event) => setOpener(event.currentTarget)}
				className="-m-3 flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-xl p-3 text-left hover:bg-ink/[0.025] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-faint"
			>
				<span
					className={`w-full truncate text-ui-13 font-medium text-ink ${onChange ? "pr-11" : ""}`}
					title={skill.name}
				>
					{skill.name}
				</span>
				{meta}
				<span className="mt-1 line-clamp-3 break-words text-ui-12 leading-relaxed text-ink-dim">
					{skill.description}
				</span>
				<span className="mt-auto w-full truncate pt-2 font-mono text-ui-10 text-ink-faint" title={skill.path}>
					{skill.path}
				</span>
			</button>
			{onChange && (
				<div className="absolute right-3 top-3 flex">
					<Switch
						className="aria-disabled:cursor-not-allowed aria-disabled:opacity-40 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ink-faint"
						aria-label={t("settings.skills.toggle", { name: skill.name })}
						aria-disabled={blocked || undefined}
						checked={skill.enabled !== false}
						onCheckedChange={(enabled) => {
							if (!blocked) onChange(enabled);
						}}
					/>
				</div>
			)}
			{opener && (
				<DetailDialog compact name={skill.name} returnFocus={opener} onClose={() => setOpener(null)}>
					{meta}
					<p className="mt-3 whitespace-pre-wrap break-words text-ui-12 leading-relaxed text-ink-2 select-text">
						{skill.description}
					</p>
					<p className="mt-4 break-all rounded-lg bg-hover p-2 font-mono text-ui-11 text-ink-dim select-text">
						{skill.path}
					</p>
				</DetailDialog>
			)}
		</li>
	);
}

/** Skills 管理清单由所选环境的活跃会话提供，不是运行时的命令清单。 */
export function SkillsPanel() {
	const t = useT();
	const environment = useEnvironment();
	const active = useSessionsStore((s) => s.activeSessionId);
	const sessionId =
		active && sameEnvironment(environmentEntityRef(active).environment, environment) ? active : null;
	const ready = useRemoteConnectionStore(
		(s) => environment.kind === "local" || isRemoteProjectReady(s, environment),
	);
	const loadedSession = useSettingsStore((s) => s.skillSessionId);
	const skills = useSettingsStore((s) => s.skills);
	const diagnostics = useSettingsStore((s) => s.skillDiagnostics);
	const loading = useSettingsStore((s) => s.skillLoading);
	const readError = useSettingsStore((s) => s.skillReadError);
	const mutations = useSettingsStore((s) => s.skillMutations);
	const load = useSettingsStore((s) => s.loadSkills);
	const save = useSettingsStore((s) => s.setSkillEnabled);
	useEffect(() => {
		if (sessionId && ready) void load(sessionId);
	}, [load, ready, sessionId]);

	if (!sessionId) {
		return (
			<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.skills.emptyNoSession")}</p>
		);
	}
	const list = loadedSession === sessionId ? skills : null;
	const error = loadedSession === sessionId ? readError : null;
	const feedback = [...mutations].filter(
		([id, mutation]) =>
			mutation.sessionId === sessionId ||
			(mutation.state === "unknown" && list?.some((skill) => skill.id === id)),
	);
	return (
		<div>
			<h3 className="text-ui-13 font-medium text-ink">{t("settings.skills.title")}</h3>
			<p className="mt-0.5 text-ui-11 text-ink-faint">{t("settings.skills.hint")}</p>
			<div role="status" className="mt-2 space-y-1 text-ui-11 text-ink-dim">
				{!ready && <p>{t("settings.skills.unavailable")}</p>}
				{ready && !list && !error && <p>{t("settings.skills.loading")}</p>}
				{ready && error && <p>{t("settings.skills.readFailed", { detail: error })}</p>}
				{list?.some((skill) => !skill.id) && <p>{t("settings.skills.readOnly")}</p>}
				{feedback.map(([id, mutation]) => {
					const { name } = mutation;
					return (
						<div key={id}>
							{mutation.state === "saved" ? (
								<>
									<p>
										{t(
											mutation.pending.length || mutation.failed
												? "settings.skills.saved"
												: "settings.skills.applied",
											{ name },
										)}
									</p>
									{mutation.pending.length > 0 && (
										<p>{t("settings.skills.pending", { count: mutation.pending.length })}</p>
									)}
									{mutation.failed > 0 && (
										<p>{t("settings.skills.refreshFailed", { count: mutation.failed })}</p>
									)}
								</>
							) : mutation.state === "rejected" ? (
								<p>{t("settings.skills.rejected", { name, detail: mutation.detail })}</p>
							) : (
								<p>{t(`settings.skills.${mutation.state}`, { name })}</p>
							)}
						</div>
					);
				})}
			</div>
			{ready && !loading && (error || feedback.some(([, mutation]) => mutation.state === "unknown")) && (
				<button
					type="button"
					className="mt-2 rounded px-2 py-1 text-ui-11 hover:bg-hover"
					onClick={() => void load(sessionId)}
				>
					{t("settings.skills.checkAgain")}
				</button>
			)}
			{list &&
				(list.length === 0 ? (
					<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.skills.empty")}</p>
				) : (
					<ul className={`mt-4 ${grid}`}>
						{list.map((skill) => {
							const id = skill.id;
							const state = id ? mutations.get(id)?.state : undefined;
							return (
								<SkillCard
									key={id ?? skill.path}
									skill={skill}
									blocked={!ready || loading || !!error || state === "saving" || state === "unknown"}
									onChange={id ? (enabled) => void save(sessionId, id, enabled) : undefined}
								/>
							);
						})}
					</ul>
				))}
			{list && diagnostics.length > 0 && (
				<div className="mt-4">
					<p className="text-ui-11 font-medium text-ink-2">{t("settings.skills.diagnostics")}</p>
					<ul className="mt-1 space-y-1">
						{diagnostics.map((d) => (
							<li key={d.path ?? d.message} className="text-ui-11 leading-relaxed text-ink-dim">
								<span className={d.type === "error" ? "text-red-500" : "text-amber-500"}>{d.type}</span>
								{" — "}
								{d.message}
							</li>
						))}
					</ul>
				</div>
			)}
		</div>
	);
}
