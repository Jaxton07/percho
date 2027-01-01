import { isThinkingLevel, THINKING_LEVELS } from "@percho/shared";
import { useState } from "react";
import { useT } from "../../../i18n";
import { thinkingLevelKey } from "../../../lib/thinking";
import { ChevronRightIcon, CloseIcon, PlusIcon } from "../../icons";
import { Select } from "../../ui/Select";
import {
	disableThinkingLevel,
	enableThinkingLevel,
	type ModelRow,
	moveThinkingLevel,
	setThinkingLevelValue,
	supportedThinkingLevels,
	thinkingLevelValue,
} from "./model-rows";

/** 每行表示一个可用档位及其发给上游的参数值；默认折叠，点击标题展开 */
export function ThinkingLevelsEditor({
	row,
	onChange,
}: {
	row: ModelRow;
	onChange: (row: ModelRow) => void;
}) {
	const t = useT();
	const [open, setOpen] = useState(false);
	const levels = supportedThinkingLevels(row);
	const available = THINKING_LEVELS.filter((level) => !levels.includes(level));
	const nextLevel = available[0];

	return (
		<div className="mt-0.5">
			<button
				type="button"
				aria-label={t("settings.providers.customModelThinkingSettings")}
				aria-expanded={open}
				className="flex items-center gap-1 rounded-lg px-1.5 py-1 text-ui-11 text-ink-dim transition-colors hover:bg-hover hover:text-ink"
				onClick={() => setOpen((value) => !value)}
			>
				<ChevronRightIcon className={`transition-transform ${open ? "rotate-90" : ""}`} size={10} />
				{t("settings.providers.customModelThinkingSettings")}
			</button>
			{levels.length === 0 && (
				<p role="alert" className="mt-1 px-1.5 text-ui-11 text-danger">
					{t("settings.providers.customModelThinkingEmpty")}
				</p>
			)}
			{open && (
				<div className="mt-1 rounded-lg border border-border p-2">
					<div className="flex items-center gap-1.5 pb-1 text-ui-10 text-ink-faint">
						<span className="w-[6.5rem] shrink-0">{t("settings.providers.customModelThinkingLevel")}</span>
						<span className="min-w-0 flex-1">{t("settings.providers.customModelThinkingApiValue")}</span>
						<span className="w-5 shrink-0" />
					</div>
					<div className="space-y-1.5">
						{levels.map((level) => {
							const value = thinkingLevelValue(row, level);
							const label = t(thinkingLevelKey(level));
							const options = THINKING_LEVELS.filter(
								(candidate) => candidate === level || available.includes(candidate),
							).map((candidate) => ({ value: candidate, label: t(thinkingLevelKey(candidate)) }));
							return (
								<div key={level} className="flex items-center gap-1.5">
									<div className="w-[6.5rem] shrink-0">
										<Select
											ariaLabel={`${t("settings.providers.customModelThinkingLevel")} ${label}`}
											value={level}
											options={options}
											onChange={(next) => {
												if (next !== level && isThinkingLevel(next))
													onChange(moveThinkingLevel(row, level, next));
											}}
										/>
									</div>
									<input
										className="min-w-0 flex-1 rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint"
										aria-label={`${t("settings.providers.customModelThinkingApiValue")} ${label}`}
										placeholder={
											level === "off"
												? t("settings.providers.customModelThinkingOffDefault")
												: t("settings.providers.customModelThinkingDefault", { level: label })
										}
										value={value}
										onChange={(event) => onChange(setThinkingLevelValue(row, level, event.target.value))}
									/>
									<button
										type="button"
										aria-label={t("settings.providers.customModelThinkingRemove")}
										className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-hover hover:text-ink-dim"
										onClick={() => onChange(disableThinkingLevel(row, level))}
									>
										<CloseIcon size={9} />
									</button>
								</div>
							);
						})}
					</div>
					{nextLevel && (
						<button
							type="button"
							className="mt-1.5 flex items-center gap-1 rounded-lg px-2 py-1 text-ui-11 text-ink-faint transition-colors hover:bg-hover hover:text-ink-dim"
							onClick={() => onChange(enableThinkingLevel(row, nextLevel))}
						>
							<PlusIcon size={10} />
							{t("settings.providers.customModelThinkingAdd")}
						</button>
					)}
					<p className="mt-1.5 text-ui-10 leading-relaxed text-ink-faint">
						{t("settings.providers.customModelThinkingHint")}
					</p>
				</div>
			)}
		</div>
	);
}
