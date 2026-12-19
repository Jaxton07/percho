import {
	KNOWN_UI_REGIONS,
	KNOWN_UI_SLOTS,
	UI_REGIONS,
	type UiPluginInfo,
	uiPluginFeedFilename,
} from "@percho/shared";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { getPi } from "../../api";
import { type MessageKey, useT } from "../../i18n";
import { PluginBoundary } from "../../plugins/PluginBoundary";
import { PET_SCALE, usePetScale } from "../../plugins/pet-scale";
import { PluginNameContext } from "../../plugins/plugin-state";
import { useUiPluginRegistry } from "../../plugins/registry";
import { useUiPluginsStore } from "../../stores/ui-plugins";
import { FolderIcon, MoreIcon, PencilIcon, PlusIcon, RefreshIcon, TrashIcon } from "../icons";
import { ContextMenu, type ContextMenuItem } from "../ui/ContextMenu";
import { Dropdown } from "../ui/Dropdown";
import { Switch } from "../ui/Switch";
import { DetailDialog } from "./extensions/DetailDialog";
import { PluginRange } from "./PluginRange";
import { PluginSettingsFields } from "./PluginSettingsFields";
import { card, grid, primaryAction } from "./plugin-card-styles";

/** 槽位名 → i18n key（KNOWN_UI_SLOTS 与 renderer slots.ts 对齐） */
const SLOT_KEYS: Record<string, MessageKey> = {
	"chat.subagent-card": "settings.uiPlugins.slotSubagentCard",
	"chat.todo-panel": "settings.uiPlugins.slotTodoPanel",
};

/** 区域名 → i18n key（KNOWN_UI_REGIONS 与 renderer slots.ts 对齐） */
const REGION_KEYS: Record<string, MessageKey> = {
	"app.background": "settings.uiPlugins.regionAppBackground",
	"app.overlay": "settings.uiPlugins.regionAppOverlay",
	[UI_REGIONS.DesktopPet]: "settings.uiPlugins.regionDesktopPet",
	"chat.corner.top-left": "settings.uiPlugins.regionCornerTopLeft",
	"chat.corner.top-right": "settings.uiPlugins.regionCornerTopRight",
	"chat.corner.bottom-left": "settings.uiPlugins.regionCornerBottomLeft",
	"chat.corner.bottom-right": "settings.uiPlugins.regionCornerBottomRight",
	"settings.panel": "settings.uiPlugins.regionSettingsPanel",
};

const REGION_NAMES = new Set(KNOWN_UI_REGIONS);

function PetSizeControl({ name, id, title }: { name: string; id: string; title?: string }) {
	const t = useT();
	const { percent, ready, preview, commit } = usePetScale(name, id);
	const drag = useRef<{ pointerId: number; initial: number; latest: number } | null>(null);

	useEffect(() => {
		// A range drag may end outside the control. Do not interfere with native slider behavior.
		function finish(event: PointerEvent) {
			const active = drag.current;
			if (!active || active.pointerId !== event.pointerId) return;
			if (event.type === "pointercancel") {
				cancel();
				return;
			}
			drag.current = null;
			if (active.latest !== active.initial) commit(active.latest);
		}
		function cancel() {
			const active = drag.current;
			if (!active) return;
			drag.current = null;
			preview(active.initial);
		}
		window.addEventListener("pointerup", finish, true);
		window.addEventListener("pointercancel", finish, true);
		window.addEventListener("blur", cancel);
		return () => {
			window.removeEventListener("pointerup", finish, true);
			window.removeEventListener("pointercancel", finish, true);
			window.removeEventListener("blur", cancel);
		};
	}, [commit, preview]);

	const controlId = useId();
	const label = t("settings.uiPlugins.petSize");
	return (
		<div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-ui-12 text-ink-2">
			<label htmlFor={controlId} className="flex min-w-32 flex-1 items-center gap-2">
				<span className="truncate" title={title}>
					{title && `${title} · `}
					{label}
				</span>
				<PluginRange
					id={controlId}
					min={PET_SCALE.min}
					max={PET_SCALE.max}
					step={PET_SCALE.step}
					value={percent}
					aria-valuetext={`${percent}%`}
					disabled={!ready}
					onPointerDown={(event) => {
						if (event.isPrimary && event.button === 0) {
							drag.current = { pointerId: event.pointerId, initial: percent, latest: percent };
						}
					}}
					onInput={(event) => {
						const next = event.currentTarget.valueAsNumber;
						if (drag.current) {
							drag.current.latest = next;
							preview(next);
						} else {
							commit(next);
						}
					}}
				/>
			</label>
			<span aria-hidden="true" className="w-10 text-right tabular-nums">
				{percent}%
			</span>
			<button
				type="button"
				disabled={!ready}
				className="rounded-lg px-2 py-1 transition-colors hover:bg-hover disabled:opacity-50"
				onClick={() => commit(PET_SCALE.default)}
			>
				{t("settings.uiPlugins.petSizeReset")}
			</button>
		</div>
	);
}

function PluginFeedSettings({ name, feeds }: { name: string; feeds: string[] }) {
	const t = useT();
	const [opening, setOpening] = useState(false);
	const [failed, setFailed] = useState(false);

	async function open() {
		setOpening(true);
		setFailed(false);
		try {
			setFailed(!(await getPi().uiPluginsOpenFeedDir({ name })));
		} catch {
			setFailed(true);
		} finally {
			setOpening(false);
		}
	}

	return (
		<section className="space-y-2">
			<h3 className="text-ui-13 font-medium text-ink">{t("settings.uiPlugins.feedTitle")}</h3>
			<p className="text-ink-dim">{t("settings.uiPlugins.feedHint")}</p>
			<ul className="space-y-1">
				{feeds.map((feed) => (
					<li key={feed}>
						<code className="break-all select-text">{uiPluginFeedFilename(feed)}</code>
					</li>
				))}
			</ul>
			<button
				type="button"
				disabled={opening}
				className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-ink hover:bg-hover disabled:opacity-50"
				onClick={() => void open()}
			>
				<FolderIcon />
				{t("settings.uiPlugins.openFeedDir")}
			</button>
			{failed && (
				<p role="alert" className="text-err">
					{t("settings.uiPlugins.openFeedDirFailed")}
				</p>
			)}
		</section>
	);
}

function PluginCard({ plugin, onRemove }: { plugin: UiPluginInfo; onRemove: (name: string) => void }) {
	const t = useT();
	const setPluginEnabled = useUiPluginsStore((s) => s.setPluginEnabled);
	const rebuild = useUiPluginsStore((s) => s.rebuild);
	const openDir = useUiPluginsStore((s) => s.openDir);
	const loadError = useUiPluginsStore((s) => s.loadErrors[plugin.name]);
	const [rebuilding, setRebuilding] = useState(false);
	const [anchor, setAnchor] = useState<DOMRect | null>(null);
	const [opener, showDetails] = useState<HTMLButtonElement | null>(null);
	const trigger = useRef<HTMLButtonElement>(null);
	const name = plugin.displayName ?? plugin.name;
	const settingsPanels = useUiPluginRegistry((s) => s.contributions[UI_REGIONS.SettingsPanel]);
	const nonce = useUiPluginRegistry((s) => s.loadNonces[plugin.name]);
	const active = plugin.enabled && plugin.trusted && !plugin.invalidReason;
	const pets = plugin.contributions.filter(
		(c) => c.region === UI_REGIONS.DesktopPet && !plugin.desktopPetUnsupported,
	);
	const panels = settingsPanels?.filter((c) => c.pluginName === plugin.name);
	const hasFields = !!plugin.settings?.length;
	const feeds = plugin.feeds;
	const hasSettings =
		!!feeds?.length ||
		hasFields ||
		pets.length > 0 ||
		plugin.contributions.some((c) => c.region === UI_REGIONS.SettingsPanel);
	const canEdit = active && (!!feeds?.length || hasFields || pets.length > 0 || !!panels?.length);

	const slotNames = Object.keys(plugin.slots)
		.map((slot) => t((SLOT_KEYS[slot] ?? slot) as MessageKey))
		.join(" · ");
	const contributionNames = plugin.contributions
		.filter((c) => REGION_NAMES.has(c.region)) // 与面板展示同源（未知 region 已被 main 过滤，双保险）
		.map((c) => `${c.title ?? c.id}（${t((REGION_KEYS[c.region] ?? c.region) as MessageKey)}）`)
		.join(" · ");

	const issue = plugin.invalidReason;
	const errorText =
		typeof issue === "object"
			? t(`settings.uiPlugins.petProblem.${issue.field}`, { id: issue.id })
			: (issue ?? plugin.buildError ?? loadError);
	const errorLabel = plugin.invalidReason
		? t("settings.uiPlugins.statusInvalid")
		: plugin.buildError
			? t("settings.uiPlugins.statusBuildFailed")
			: loadError
				? t("settings.uiPlugins.statusLoadFailed")
				: null;
	// 状态点优先级：异常（红）> 已启用（绿）> 未信任（中性灰）
	const statusDot = errorText ? "bg-err" : plugin.enabled ? "bg-[var(--color-subagent-ok)]" : "bg-ink-faint";

	const items: ContextMenuItem[] = [];
	if (canEdit)
		items.push({
			key: "edit",
			label: t("settings.uiPlugins.edit"),
			icon: <PencilIcon size={13} />,
			onSelect: () => showDetails(trigger.current),
		});
	items.push(
		{
			key: "rebuild",
			label: t("settings.uiPlugins.rebuild"),
			icon: <RefreshIcon size={13} />,
			disabled: rebuilding || !!issue,
			onSelect: () => {
				setRebuilding(true);
				void rebuild(plugin.name).finally(() => setRebuilding(false));
			},
		},
		{
			key: "folder",
			label: t("settings.uiPlugins.openDir"),
			icon: <FolderIcon size={13} />,
			onSelect: () => void openDir(plugin.name),
		},
	);
	if (!plugin.builtin)
		items.push({
			key: "delete",
			icon: <TrashIcon />,
			label: t("settings.uiPlugins.remove"),
			danger: true,
			separatorBefore: true,
			onSelect: () => onRemove(plugin.name),
		});
	const details = [slotNames, contributionNames].filter(Boolean).join(" · ");
	return (
		<li className={`relative ${card}`}>
			<button
				type="button"
				aria-haspopup="dialog"
				aria-label={name}
				className="absolute inset-0 cursor-pointer rounded-xl hover:bg-ink/[0.025] focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ink-faint"
				onClick={(event) => showDetails(event.currentTarget)}
			/>
			<div className="flex items-center gap-2">
				<span className={`h-2 w-2 shrink-0 rounded-full ${statusDot}`} />
				<h4 className="min-w-0 truncate text-ui-13 font-medium text-ink" title={name}>
					{name}
				</h4>
				{plugin.builtin && (
					<span className="shrink-0 rounded-md border border-border px-1 text-ui-10 text-ink-faint">
						{t("settings.uiPlugins.builtinBadge")}
					</span>
				)}
				<button
					type="button"
					ref={trigger}
					aria-label={t("settings.uiPlugins.actions", { name })}
					aria-haspopup="menu"
					aria-expanded={!!anchor}
					className="relative -mr-1 ml-auto flex h-6 w-6 shrink-0 items-center justify-center rounded-lg text-ink-dim hover:bg-hover hover:text-ink"
					onClick={(event) => {
						event.currentTarget.focus();
						setAnchor(event.currentTarget.getBoundingClientRect());
					}}
				>
					{rebuilding ? <RefreshIcon size={14} className="animate-spin" /> : <MoreIcon size={16} />}
				</button>
			</div>
			<p className="mt-1 truncate text-ui-11 text-ink-faint" title={details || plugin.name}>
				{details || plugin.name}
			</p>
			{errorText ? (
				<details className="relative my-2 text-ui-11">
					<summary className="cursor-pointer text-err">{errorLabel}</summary>
					<pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all text-ink-dim select-text">
						{errorText}
					</pre>
				</details>
			) : (
				<p className="mt-2 line-clamp-2 text-ui-12 leading-relaxed text-ink-dim" title={plugin.description}>
					{plugin.description}
				</p>
			)}
			{plugin.desktopPetUnsupported && (
				<p className="mt-1 text-ui-11 text-ink-dim">{t("settings.uiPlugins.petUnsupported")}</p>
			)}
			<div className="mt-auto flex items-center gap-2 pt-3">
				<span className="min-w-0 truncate text-ui-11 text-ink-faint" title={plugin.name}>
					{details ? plugin.name : null}
					{plugin.version ? `${details ? " · " : ""}v${plugin.version}` : null}
				</span>
				<Switch
					className="ml-auto"
					aria-label={name}
					checked={plugin.enabled}
					disabled={!plugin.enabled && !!issue}
					onCheckedChange={(enabled) => void setPluginEnabled(plugin.name, enabled)}
				/>
			</div>
			{anchor && <ContextMenu keyboard anchor={anchor} items={items} onClose={() => setAnchor(null)} />}
			{opener && (
				<DetailDialog
					compact
					name={canEdit ? t("settings.uiPlugins.editorTitle", { name }) : name}
					returnFocus={opener}
					onClose={() => showDetails(null)}
				>
					<div className="space-y-4 py-2 text-ui-12 text-ink-2">
						{plugin.description && (
							<p className="leading-relaxed break-words text-ink-dim">{plugin.description}</p>
						)}
						{!canEdit && (
							<p className="break-words text-ink-faint">
								{[plugin.name, plugin.version && `v${plugin.version}`, details].filter(Boolean).join(" · ")}
							</p>
						)}
						{!active && hasSettings && !errorText && <p>{t("settings.uiPlugins.enableToEdit")}</p>}
						{errorText && (
							<pre className="whitespace-pre-wrap break-all text-err select-text">{errorText}</pre>
						)}
						{canEdit && (
							<PluginNameContext.Provider value={plugin.name}>
								{pets.map((c) => (
									<PetSizeControl
										key={c.id}
										name={plugin.name}
										id={c.id}
										title={pets.length > 1 ? (c.title ?? c.id) : undefined}
									/>
								))}
								{hasFields && <PluginSettingsFields plugin={plugin} />}
								{!!feeds?.length && <PluginFeedSettings name={plugin.name} feeds={feeds} />}
								{panels?.map((panel) => (
									<PluginBoundary key={`${panel.id}:${nonce}`} pluginName={plugin.name} label={panel.id}>
										<panel.component />
									</PluginBoundary>
								))}
							</PluginNameContext.Provider>
						)}
					</div>
				</DetailDialog>
			)}
		</li>
	);
}

/** 槽位指派区：仅显示被多个启用插件争抢的槽位 */
function AssignmentSection() {
	const t = useT();
	const plugins = useUiPluginsStore((s) => s.plugins);
	const config = useUiPluginsStore((s) => s.config);
	const assignSlot = useUiPluginsStore((s) => s.assignSlot);

	const contested = useMemo(() => {
		const enabled = plugins.filter((p) => p.enabled && !p.invalidReason && !p.buildError);
		return KNOWN_UI_SLOTS.filter((slot) => enabled.filter((p) => p.slots[slot] !== undefined).length > 1);
	}, [plugins]);

	if (contested.length === 0) return null;
	return (
		<div>
			<h3 className="text-ui-13 font-medium text-ink">{t("settings.uiPlugins.assignmentTitle")}</h3>
			<p className="mt-0.5 text-ui-11 text-ink-faint">{t("settings.uiPlugins.assignmentHint")}</p>
			<div className="mt-2 flex flex-col gap-2">
				{contested.map((slot) => {
					const contenders = plugins.filter((p) => p.slots[slot] !== undefined);
					const current = config.assignments[slot];
					return (
						<div key={slot} className="rounded-xl bg-surface px-3 py-2 shadow-soft">
							<div className="flex items-center justify-between gap-2">
								<span className="text-ui-12 text-ink-2">{t((SLOT_KEYS[slot] ?? slot) as MessageKey)}</span>
								<Dropdown
									trigger={
										<span className="text-ui-12 text-ink">
											{current ?? t("settings.uiPlugins.assignmentNone")}
										</span>
									}
								>
									{(close) => (
										<>
											{contenders.map((p) => (
												<button
													key={p.name}
													type="button"
													className={`block w-full rounded-lg px-2 py-1 text-left text-ui-12 transition-colors hover:bg-hover ${
														current === p.name ? "text-accent" : "text-ink"
													}`}
													onClick={() => {
														void assignSlot(slot, p.name);
														close();
													}}
												>
													{p.displayName ?? p.name}
												</button>
											))}
											<button
												type="button"
												className="block w-full rounded-lg px-2 py-1 text-left text-ui-12 text-ink-faint transition-colors hover:bg-hover"
												onClick={() => {
													void assignSlot(slot, null);
													close();
												}}
											>
												{t("settings.uiPlugins.assignmentNone")}
											</button>
										</>
									)}
								</Dropdown>
							</div>
						</div>
					);
				})}
			</div>
		</div>
	);
}

export function UiPluginsSection() {
	const t = useT();
	const plugins = useUiPluginsStore((s) => s.plugins);
	const openDir = useUiPluginsStore((s) => s.openDir);
	const loadAll = useUiPluginsStore((s) => s.loadAll);
	const [busy, setBusy] = useState(false);
	const [notice, setNotice] = useState<{ error: boolean; text: string } | null>(null);

	useEffect(() => {
		void loadAll();
	}, [loadAll]);

	async function changeRegistration(removeName?: string) {
		if (busy) return;
		setBusy(true);
		setNotice(null);
		try {
			if (removeName) {
				if (!(await getPi().uiPluginsRemove({ name: removeName }))) return;
			} else {
				const name = await getPi().uiPluginsRegister();
				if (!name) return;
				setNotice({ error: false, text: t("settings.uiPlugins.registered", { name }) });
			}
			await loadAll();
		} catch (error) {
			console.error("[ui-plugins]", error);
			setNotice({
				error: true,
				text: t(removeName ? "settings.uiPlugins.removeFailed" : "settings.uiPlugins.registerFailed"),
			});
		} finally {
			setBusy(false);
		}
	}

	return (
		<div className="flex flex-col gap-4">
			<div className="flex flex-wrap items-center gap-2">
				<p className="mr-auto min-w-44 flex-1 text-ui-11 leading-relaxed text-ink-dim">
					{t("settings.uiPlugins.trustHint")}
				</p>
				<button
					type="button"
					className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-ui-12 text-ink-dim hover:bg-hover"
					onClick={() => void openDir()}
				>
					<FolderIcon />
					{t("settings.uiPlugins.openDir")}
				</button>
				<button
					type="button"
					className={`flex items-center gap-1 ${primaryAction} pl-2 pr-3`}
					disabled={busy}
					onClick={() => void changeRegistration()}
				>
					<PlusIcon size={13} />
					{t("settings.uiPlugins.register")}
				</button>
			</div>
			{notice && (
				<p
					role={notice.error ? "alert" : "status"}
					className={`text-ui-12 ${notice.error ? "text-err" : "text-ink-dim"}`}
				>
					{notice.text}
				</p>
			)}
			{plugins.length === 0 ? (
				<p className="px-4 py-6 text-center text-ui-12 leading-relaxed text-ink-2">
					{t("settings.uiPlugins.empty")}
				</p>
			) : (
				<>
					<ul className={grid}>
						{plugins.map((p) => (
							<PluginCard key={p.name} plugin={p} onRemove={(name) => void changeRegistration(name)} />
						))}
					</ul>
					<AssignmentSection />
				</>
			)}
		</div>
	);
}
