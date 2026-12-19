import { isUiPluginSettingValue, type UiPluginInfo, type UiPluginSettingField } from "@percho/shared";
import { useId } from "react";
import { usePluginState } from "../../plugins/plugin-state";
import { Switch } from "../ui/Switch";
import { PluginRange } from "./PluginRange";

function SettingField({ field }: { field: UiPluginSettingField }) {
	const id = useId();
	const [stored, setStored, ready] = usePluginState<unknown>(field.key, field.default);
	const value = isUiPluginSettingValue(field, stored) ? stored : field.default;
	const control = {
		id,
		"aria-describedby": field.description ? `${id}-description` : undefined,
		disabled: !ready,
	};

	return (
		<div className="flex items-center justify-between gap-4">
			<div className="min-w-0">
				<label htmlFor={id} className="break-words text-ui-12 text-ink-2">
					{field.label}
				</label>
				{field.description && (
					<p id={control["aria-describedby"]} className="break-words text-ui-11 text-ink-faint">
						{field.description}
					</p>
				)}
			</div>
			{field.type === "range" && (
				<div className="flex min-w-24 items-center gap-2">
					<PluginRange
						{...control}
						min={field.min}
						max={field.max}
						step={field.step}
						value={Number(value)}
						onChange={(event) => setStored(event.currentTarget.valueAsNumber)}
					/>
					<span aria-hidden="true" className="text-ui-12 text-ink-2 tabular-nums">
						{value}
					</span>
				</div>
			)}
			{field.type === "toggle" && (
				<Switch {...control} checked={value === true} onCheckedChange={setStored} />
			)}
			{field.type === "select" && (
				<select
					{...control}
					value={String(value)}
					className="max-w-[55%] rounded-lg border border-border bg-surface px-2 py-1 text-ui-12 text-ink disabled:opacity-50"
					onChange={(event) => setStored(event.currentTarget.value)}
				>
					{field.options.map((option) => (
						<option key={option.value} value={option.value}>
							{option.label}
						</option>
					))}
				</select>
			)}
		</div>
	);
}

/** Render inside the plugin's PluginNameContext. No plugin code is loaded by this editor. */
export function PluginSettingsFields({ plugin }: { plugin: UiPluginInfo }) {
	if (!plugin.enabled || !plugin.trusted || plugin.invalidReason || !plugin.settings?.length) return null;
	return (
		<div className="space-y-4">
			{plugin.settings.map((field) => (
				<SettingField key={`${field.key}/${field.type}`} field={field} />
			))}
		</div>
	);
}
