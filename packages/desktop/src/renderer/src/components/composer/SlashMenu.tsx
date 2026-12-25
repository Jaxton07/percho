import type { SlashCommandInfo } from "@percho/shared";
import { Fragment } from "react";
import { useT } from "../../i18n";
import { filterCommands } from "./slash-filter";
import { skillLabel, slashIcon, slashPresentation } from "./slash-label";
import { useVisibleMenuItem } from "./use-menu";

/** 斜杠命令补全面板：纯展示，分组（内置/模板/skill/扩展），受控选中与回调由 Composer 驱动 */
export function SlashMenu({
	commands,
	query,
	selectedIndex,
	onSelectedIndexChange,
	onPick,
}: {
	commands: SlashCommandInfo[];
	query: string;
	/** 当前选中项在过滤后列表中的下标 */
	selectedIndex: number;
	onSelectedIndexChange: (index: number) => void;
	onPick: (command: SlashCommandInfo) => void;
}) {
	const t = useT();
	const filtered = filterCommands(commands, query, t);
	const active = Math.min(selectedIndex, Math.max(filtered.length - 1, 0));
	const listRef = useVisibleMenuItem(active);

	return (
		<div className="mb-1.5 rounded-composer border-[0.5px] border-border bg-surface p-1.5 shadow-pop">
			<div ref={listRef} className="thin-scrollbar max-h-[min(18rem,40vh)] overflow-y-auto">
				{filtered.length === 0 && (
					<p className="py-1 text-center text-ui-12 text-ink-faint">{t("slash.noMatch")}</p>
				)}
				{filtered.map((command, index) => {
					const { name, source } = command;
					const { label, description, argumentHint } = slashPresentation(command, t);
					const Icon = slashIcon(command);
					const localized = label !== name;
					const title = source === "skill" ? skillLabel(name) : localized ? label : `/${name}`;
					return (
						<Fragment key={`${source}:${name}`}>
							{source !== filtered[index - 1]?.source && (
								<p className="px-2.5 pt-1.5 pb-1 text-ui-11 font-medium text-ink-faint">
									{t(`slash.group.${source}`)}
								</p>
							)}
							<button
								type="button"
								data-index={index}
								className={`flex w-full items-center gap-2 rounded-xl px-2.5 py-1.5 text-left text-ui-13 leading-[1.35] transition-colors ${
									index === active
										? "bg-hover text-ink-2 dark:text-ink"
										: "text-ink-2/85 hover:bg-hover dark:text-ink-2"
								} ${command.supported ? "" : "cursor-not-allowed opacity-50"}`}
								onMouseEnter={() => onSelectedIndexChange(index)}
								onClick={() => onPick(command)}
							>
								<Icon size={16} className="shrink-0" />
								<span className="max-w-[55%] truncate font-semibold">{title}</span>
								{localized && <span className="shrink-0 font-mono text-ui-12 text-ink-dim">/{name}</span>}
								<span className="min-w-0 flex-1 truncate text-ink-faint">{description}</span>
								{argumentHint && (
									<span className="max-w-1/4 truncate font-mono text-ui-11 text-ink-faint">
										{argumentHint}
									</span>
								)}
							</button>
						</Fragment>
					);
				})}
			</div>
		</div>
	);
}
