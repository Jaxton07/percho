import type { SlashCommandInfo } from "@percho/shared";
import type { Translate } from "../../i18n";
import type { Messages } from "../../i18n/zh";
import {
	CompactIcon,
	DownloadIcon,
	FileTextIcon,
	GearIcon,
	PencilIcon,
	PuzzleIcon,
	SkillIcon,
	TargetIcon,
	TerminalIcon,
} from "../icons";

type BuiltinCommandName = keyof Messages["slash"]["builtin"];
const builtinIcons = {
	compact: CompactIcon,
	name: PencilIcon,
	export: DownloadIcon,
	settings: GearIcon,
	goal: TargetIcon,
} satisfies Record<BuiltinCommandName, typeof TerminalIcon>;

function isBuiltinName(name: string): name is BuiltinCommandName {
	return Object.hasOwn(builtinIcons, name);
}

export function slashIcon({ source, name }: SlashCommandInfo) {
	switch (source) {
		case "skill":
			return SkillIcon;
		case "template":
			return FileTextIcon;
		case "extension":
			return PuzzleIcon;
		case "builtin":
			return isBuiltinName(name) ? builtinIcons[name] : TerminalIcon;
	}
}

export function skillLabel(name: string) {
	return name.replace(/^skill:/, "");
}

/** 只投影展示文案，不修改执行用的 name/source；同名扩展、模板、skill 不翻译。 */
export function slashPresentation(command: SlashCommandInfo, t: Translate) {
	const { name, source } = command;
	if (source !== "builtin" || !isBuiltinName(name)) {
		return { label: name, description: command.description, argumentHint: command.argumentHint };
	}
	return {
		label: t(`slash.builtin.${name}.label`),
		description: t(`slash.builtin.${name}.description`),
		argumentHint:
			name === "settings" || name === "goal" ? undefined : t(`slash.builtin.${name}.argumentHint`),
	};
}
