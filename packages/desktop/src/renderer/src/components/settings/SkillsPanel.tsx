import type { LoadedSkill } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../i18n";
import { useSettingsStore } from "../../stores/settings";
import { DetailDialog } from "./extensions/DetailDialog";
import { card, grid } from "./plugin-card-styles";

function SkillCard({ skill }: { skill: LoadedSkill }) {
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
		<li className={card}>
			<button
				type="button"
				aria-haspopup="dialog"
				aria-label={skill.name}
				onClick={(event) => setOpener(event.currentTarget)}
				className="-m-3 flex min-w-0 flex-1 cursor-pointer flex-col gap-1 rounded-xl p-3 text-left hover:bg-ink/[0.025] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-faint"
			>
				<span className="w-full truncate text-ui-13 font-medium text-ink" title={skill.name}>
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

/** Skills 设置面板：展示当前项目（活跃会话）已加载的 skills */
export function SkillsPanel() {
	const t = useT();
	const skills = useSettingsStore((s) => s.skills);
	const diagnostics = useSettingsStore((s) => s.skillDiagnostics);

	if (skills === null) {
		return (
			<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.skills.emptyNoSession")}</p>
		);
	}
	return (
		<div>
			<h3 className="text-ui-13 font-medium text-ink">{t("settings.skills.title")}</h3>
			<p className="mt-0.5 text-ui-11 text-ink-faint">{t("settings.skills.hint")}</p>
			{skills.length === 0 ? (
				<p className="py-8 text-center text-ui-13 text-ink-faint">{t("settings.skills.empty")}</p>
			) : (
				<ul className={`mt-4 ${grid}`}>
					{skills.map((skill) => (
						<SkillCard key={skill.path} skill={skill} />
					))}
				</ul>
			)}
			{diagnostics.length > 0 && (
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
