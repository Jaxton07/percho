import type { DragEndEvent, Modifier } from "@dnd-kit/core";
import {
	closestCenter,
	DndContext,
	KeyboardSensor,
	PointerSensor,
	useSensor,
	useSensors,
} from "@dnd-kit/core";
import { restrictToParentElement, restrictToVerticalAxis } from "@dnd-kit/modifiers";
import {
	arrayMove,
	SortableContext,
	sortableKeyboardCoordinates,
	useSortable,
	verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CheckIcon, ChevronDownIcon, CloseIcon, GripVerticalIcon, SearchIcon, StarIcon } from "@icons";
import { type AvailableModel, type EnvironmentRef, LOCAL_ENVIRONMENT } from "@percho/shared";
import { useEffect, useId, useMemo, useRef, useState } from "react";
import { useStore } from "zustand";
import { useActiveModelInfo, useThinkingLevelState } from "../../hooks/use-session-state";
import { useT } from "../../i18n";
import {
	inModelDisplayOrder,
	providerDisplayOrder,
	providersInDisplayOrder,
} from "../../lib/model-display-order";
import { thinkingLevelKey } from "../../lib/thinking";
import { selectEnvironmentModels, useSessionsStore } from "../../stores/sessions";
import { getSettingsStore } from "../../stores/settings";
import { Tooltip } from "../ui/Tooltip";
import { filterModelGroups, type ModelGroup } from "./model-filter";
import { ThinkingSlider } from "./ThinkingSlider";
import { usePicker } from "./use-menu";

/**
 * 列表限高护栏：弹层高 363px（搜索 33 + 列表 248 + 思考段 64 + 内距），
 * 加上顶栏 48 / 间距 4 / 输入框 ~86 / 底部 12 = 513px —— 窗口矮于它面板顶会被窗口上沿裁掉，
 * 搜索行与头部模型直接看不见（最小窗口 480px 就会踩到）。这里把列表让高，
 * 保证搜索行 + 思考条永远在视口内。
 */
const LIST_MAX_HEIGHT = "min(248px, calc(100vh - 265px))";

const EMPTY_ORDER: readonly string[] = [];
const PROVIDER_GROUP_PREFIX = "provider-group:";
const PINNED_GROUP = "pinned";
const SORT_EASE = "cubic-bezier(0.2, 0, 0, 1)";
const VERTICAL_DRAG_MODIFIERS: Modifier[] = [restrictToVerticalAxis];
// 模型行只在所在分组内移动：拖出分组松手不会被就近吸到本组首尾
const ROW_DRAG_MODIFIERS: Modifier[] = [restrictToVerticalAxis, restrictToParentElement];

/** 模型在持久化偏好与选中比对里的真实键（provider + id） */
function modelKey(m: AvailableModel): string {
	return `${m.provider}/${m.id}`;
}

function providerGroupId(provider: string): string {
	return `${PROVIDER_GROUP_PREFIX}${provider}`;
}

interface ModelRowEntry {
	/** ${provider}/${id}：置顶模型只出现在「常用」，任何视图都不重复，可直接作 DOM/键盘键 */
	key: string;
	model: AvailableModel;
	providerName: string;
	pinned: boolean;
}

interface ProviderGroupEntries {
	provider: string;
	name: string;
	items: AvailableModel[];
	entries: ModelRowEntry[];
}

/** 单个可拖拽模型行（排序态使用显式把手；非排序态禁用拖拽） */
function SortableModelRow({
	entry,
	selected,
	active,
	tooltipKey,
	tooltipId,
	sortActive,
	pinned,
	onSelect,
	onActivate,
	onShowTooltip,
	onHideTooltip,
	onTogglePin,
}: {
	entry: ModelRowEntry;
	selected: boolean;
	active: boolean;
	tooltipKey: string | null;
	tooltipId: string;
	sortActive: boolean;
	pinned: boolean;
	onSelect: (model: AvailableModel) => void;
	onActivate: (key: string) => void;
	onShowTooltip: (key: string) => void;
	onHideTooltip: (key: string) => void;
	onTogglePin: (key: string) => void;
}) {
	const t = useT();
	const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
		useSortable({
			id: entry.key,
			disabled: !sortActive,
			transition: { duration: 180, easing: SORT_EASE },
		});
	const key = entry.key;
	return (
		<div
			ref={setNodeRef}
			data-model-sortable={key}
			style={{
				transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
				transition: transition || undefined,
				opacity: isDragging ? 0.6 : undefined,
			}}
			className="flex items-center gap-1"
		>
			{sortActive && (
				<button
					ref={setActivatorNodeRef}
					type="button"
					data-model-sort-handle={key}
					aria-label={t("composer.modelSortHandle", { model: entry.model.label })}
					className="flex h-6 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded text-ink-faint hover:bg-hover hover:text-ink active:cursor-grabbing"
					{...attributes}
					{...listeners}
				>
					<GripVerticalIcon size={12} />
				</button>
			)}
			<div className="group/row flex min-w-0 flex-1 items-center">
				<Tooltip
					label={entry.model.label}
					id={tooltipId}
					open={tooltipKey === key}
					className="min-w-0 flex-1"
				>
					<button
						type="button"
						aria-describedby={tooltipKey === key ? tooltipId : undefined}
						data-model-key={key}
						className={`flex w-full items-center gap-1.5 rounded-lg px-2 py-1.5 text-left text-ui-12 leading-[calc(1_/_0.75)] transition-colors ${
							selected ? "text-ink" : "text-ink-2 hover:text-ink"
						} ${active ? "bg-hover" : "hover:bg-hover"} ${sortActive ? "cursor-default" : ""}`}
						onMouseEnter={() => {
							onActivate(key);
							onShowTooltip(key);
						}}
						onMouseLeave={() => onHideTooltip(key)}
						onFocus={() => onShowTooltip(key)}
						onBlur={() => onHideTooltip(key)}
						onClick={() => onSelect(entry.model)}
					>
						<span className="min-w-0 flex-1 truncate">{entry.model.label}</span>
						{entry.pinned && (
							<span
								data-model-provider={entry.providerName}
								className="max-w-[45%] shrink-0 truncate text-ui-10 leading-[calc(1_/_0.75)] text-ink-faint"
							>
								{entry.providerName}
							</span>
						)}
						{selected && <CheckIcon size={12} className="shrink-0" />}
					</button>
				</Tooltip>
				<button
					type="button"
					data-pin-toggle={entry.key}
					aria-label={pinned ? t("composer.modelUnpin") : t("composer.modelPin")}
					aria-pressed={pinned}
					className={`shrink-0 rounded p-1 transition-opacity ${
						pinned
							? "text-ink opacity-100"
							: "text-ink-faint opacity-0 hover:text-ink group-hover/row:opacity-100 group-focus-within/row:opacity-100 focus-visible:opacity-100"
					}`}
					onClick={(event) => {
						event.stopPropagation();
						onTogglePin(entry.key);
					}}
				>
					<StarIcon size={12} filled={pinned} />
				</button>
			</div>
		</div>
	);
}

/** 单个服务商分组：分组本身可拖拽排序，组内模型也可拖拽排序 */
function SortableProviderSection({
	group,
	sortActive,
	sensors,
	selectedRealKey,
	highlightedKey,
	tooltipKey,
	tooltipId,
	pinnedKeys,
	onSelect,
	onActivate,
	onShowTooltip,
	onHideTooltip,
	onTogglePin,
	onModelDragEnd,
}: {
	group: ProviderGroupEntries;
	sortActive: boolean;
	sensors: ReturnType<typeof useSensors>;
	selectedRealKey: string | null;
	highlightedKey: string | null;
	tooltipKey: string | null;
	tooltipId: string;
	pinnedKeys: ReadonlySet<string>;
	onSelect: (model: AvailableModel) => void;
	onActivate: (key: string) => void;
	onShowTooltip: (key: string) => void;
	onHideTooltip: (key: string) => void;
	onTogglePin: (key: string) => void;
	onModelDragEnd: (provider: string, event: DragEndEvent) => void;
}) {
	const t = useT();
	const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, transition, isDragging } =
		useSortable({
			id: providerGroupId(group.provider),
			disabled: !sortActive,
			transition: { duration: 180, easing: SORT_EASE },
		});
	return (
		<div
			ref={setNodeRef}
			data-provider-sortable={group.provider}
			style={{
				transform: transform ? `translate3d(${transform.x}px, ${transform.y}px, 0)` : undefined,
				transition: transition || undefined,
				opacity: isDragging ? 0.6 : undefined,
			}}
		>
			<div className="flex items-center gap-1 px-2 pt-2 pb-1">
				{sortActive && (
					<button
						ref={setActivatorNodeRef}
						type="button"
						data-provider-sort-handle={group.provider}
						aria-label={t("composer.modelSortProviderHandle", { provider: group.name })}
						className="flex h-5 w-4 shrink-0 cursor-grab touch-none items-center justify-center rounded text-ink-faint hover:bg-hover hover:text-ink active:cursor-grabbing"
						{...attributes}
						{...listeners}
					>
						<GripVerticalIcon size={11} />
					</button>
				)}
				<div
					data-model-group={group.provider}
					className="min-w-0 truncate text-ui-10 font-medium tracking-wide text-ink-faint uppercase"
				>
					{group.name}
				</div>
			</div>
			<DndContext
				sensors={sensors}
				collisionDetection={closestCenter}
				modifiers={ROW_DRAG_MODIFIERS}
				onDragEnd={(event) => onModelDragEnd(group.provider, event)}
			>
				<SortableContext
					items={group.entries.map((entry) => entry.key)}
					strategy={verticalListSortingStrategy}
				>
					{group.entries.map((entry) => (
						<SortableModelRow
							key={entry.key}
							entry={entry}
							selected={selectedRealKey === entry.key}
							active={highlightedKey === entry.key}
							tooltipKey={tooltipKey}
							tooltipId={tooltipId}
							sortActive={sortActive}
							pinned={pinnedKeys.has(entry.key)}
							onSelect={onSelect}
							onActivate={onActivate}
							onShowTooltip={onShowTooltip}
							onHideTooltip={onHideTooltip}
							onTogglePin={onTogglePin}
						/>
					))}
				</SortableContext>
			</DndContext>
		</div>
	);
}

/** 输入框模型快速切换：chip 按钮 + 向上弹出分组列表（带搜索过滤 + ↑↓/Enter 键盘导航） */
export function ModelPicker({ environment = LOCAL_ENVIRONMENT }: { environment?: EnvironmentRef }) {
	const t = useT();
	const models = useSessionsStore((state) => selectEnvironmentModels(state, environment));
	const settingsStore = getSettingsStore(environment);
	const displayOrder = useStore(settingsStore, (state) => state.modelPrefs?.modelDisplayOrder);
	const pinnedModels = useStore(settingsStore, (state) => state.modelPrefs?.pinnedModels);
	const providerOrder = useStore(settingsStore, (state) => state.modelPrefs?.providerDisplayOrder);
	const setModelDisplayOrder = useStore(settingsStore, (state) => state.setModelDisplayOrder);
	const setPinnedModels = useStore(settingsStore, (state) => state.setPinnedModels);
	const setProviderDisplayOrder = useStore(settingsStore, (state) => state.setProviderDisplayOrder);
	const current = useActiveModelInfo() ?? null;
	const setCurrentModel = useSessionsStore((s) => s.setCurrentModel);
	// chip 上的档位后缀 + 底部横条共用同一份状态（clamp 只作用于显示，不回写）
	const { supported, display } = useThinkingLevelState();
	const { ref, open, setOpen } = usePicker();
	/** 搜索词（每次打开重置为空） */
	const [query, setQuery] = useState("");
	/** 排序态（仅搜索词为空时生效；搜索非空时暂停并隐藏把手） */
	const [sorting, setSorting] = useState(false);
	const [tooltipKey, setTooltipKey] = useState<string | null>(null);
	const tooltipId = useId();
	/** 键盘高亮项（${provider}/${id}；null = 落在当前选中模型 / 首项） */
	const [activeKey, setActiveKey] = useState<string | null>(null);
	const listRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const sensors = useSensors(
		useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
		useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
	);

	// 打开时重置搜索、排序与高亮：受控 input 复用同一节点，不清会把上次的过滤条件带进来
	useEffect(() => {
		if (!open) return;
		setQuery("");
		setSorting(false);
		setActiveKey(null);
		setTooltipKey(null);
	}, [open]);

	const pinnedKeys = pinnedModels ?? EMPTY_ORDER;
	const pinnedSet = useMemo(() => new Set(pinnedKeys), [pinnedKeys]);

	const groups = useMemo<ModelGroup[]>(() => {
		const map = new Map<string, ModelGroup>();
		for (const m of models) {
			const group = map.get(m.provider);
			if (group) {
				group.items.push(m);
			} else {
				map.set(m.provider, { provider: m.provider, name: m.providerName || m.provider, items: [m] });
			}
		}
		const ordered = providersInDisplayOrder(
			Array.from(map.values()),
			providerOrder,
			(group) => group.provider,
		);
		return ordered.map((group) => ({
			...group,
			items: inModelDisplayOrder(
				group.items,
				providerDisplayOrder(displayOrder, group.provider),
				(m) => m.id,
			),
		}));
	}, [models, displayOrder, providerOrder]);

	const filtered = useMemo(() => filterModelGroups(groups, query), [groups, query]);
	const modelMeta = useMemo(() => {
		const map = new Map<string, { model: AvailableModel; providerName: string }>();
		for (const group of groups) {
			for (const model of group.items) {
				map.set(modelKey(model), { model, providerName: group.name });
			}
		}
		return map;
	}, [groups]);
	const filteredKeys = useMemo(
		() => new Set(filtered.flatMap((group) => group.items.map(modelKey))),
		[filtered],
	);
	const pinnedEntries = useMemo<ModelRowEntry[]>(() => {
		const entries: ModelRowEntry[] = [];
		const seen = new Set<string>();
		for (const key of pinnedKeys) {
			if (seen.has(key) || !filteredKeys.has(key)) continue;
			const meta = modelMeta.get(key);
			if (!meta) continue;
			seen.add(key);
			entries.push({
				key,
				model: meta.model,
				providerName: meta.providerName,
				pinned: true,
			});
		}
		return entries;
	}, [pinnedKeys, filteredKeys, modelMeta]);
	const providerGroups = useMemo<ProviderGroupEntries[]>(
		() =>
			filtered
				.map((group) => {
					const items = group.items.filter((model) => !pinnedSet.has(modelKey(model)));
					return {
						provider: group.provider,
						name: group.name,
						items,
						entries: items.map((model) => ({
							key: modelKey(model),
							model,
							providerName: group.name,
							pinned: false,
						})),
					};
				})
				.filter((group) => group.items.length > 0),
		[filtered, pinnedSet],
	);
	/** 展示顺序的拍平列表：键盘导航在它上面走（跳过被过滤掉的分组） */
	const flat = useMemo(
		() => [...pinnedEntries, ...providerGroups.flatMap((group) => group.entries)],
		[pinnedEntries, providerGroups],
	);
	const currentModelKey = current ? modelKey(current) : null;
	const highlightedKey =
		activeKey && flat.some((entry) => entry.key === activeKey) ? activeKey : currentModelKey;
	const sortActive = sorting && query.trim() === "";

	// 键盘移动高亮时把该项滚进视野（block: nearest，已可见则不动）
	useEffect(() => {
		if (!open || !highlightedKey) return;
		listRef.current
			?.querySelector<HTMLElement>(`[data-model-key="${CSS.escape(highlightedKey)}"]`)
			?.scrollIntoView({ block: "nearest" });
	}, [open, highlightedKey]);

	const select = (m: AvailableModel) => {
		if (sortActive) return;
		void setCurrentModel(m.provider, m.id);
		// 面板故意不关（设计稿定稿）：模型列表与思考条是一件事的两个面，选完往往顺手接着调档位；
		// Esc / 点弹层外关闭。
	};

	const togglePin = (key: string) => {
		const next = pinnedSet.has(key) ? pinnedKeys.filter((item) => item !== key) : [...pinnedKeys, key];
		void setPinnedModels(next);
	};

	const handlePinnedDragEnd = ({ active, over }: DragEndEvent) => {
		if (!over || active.id === over.id) return;
		const from = pinnedKeys.indexOf(String(active.id));
		const to = pinnedKeys.indexOf(String(over.id));
		if (from < 0 || to < 0 || from === to) return;
		void setPinnedModels(arrayMove([...pinnedKeys], from, to));
	};

	const handleProviderDragEnd = ({ active, over }: DragEndEvent) => {
		if (!over || active.id === over.id) return;
		const activeProvider = String(active.id).slice(PROVIDER_GROUP_PREFIX.length);
		const overProvider = String(over.id).slice(PROVIDER_GROUP_PREFIX.length);
		const allProviders = groups.map((group) => group.provider);
		const from = allProviders.indexOf(activeProvider);
		const to = allProviders.indexOf(overProvider);
		if (from < 0 || to < 0 || from === to) return;
		void setProviderDisplayOrder(arrayMove(allProviders, from, to));
	};

	const handleModelDragEnd = (provider: string, { active, over }: DragEndEvent) => {
		if (!over || active.id === over.id) return;
		const base = groups.find((group) => group.provider === provider);
		if (!base) return;
		const allKeys = base.items.map(modelKey);
		const from = allKeys.indexOf(String(active.id));
		const to = allKeys.indexOf(String(over.id));
		if (from < 0 || to < 0 || from === to) return;
		void setModelDisplayOrder(
			provider,
			arrayMove(base.items, from, to).map((model) => model.id),
		);
	};

	const showTooltip = (key: string) => {
		const text = listRef.current?.querySelector<HTMLElement>(
			`[data-model-key="${CSS.escape(key)}"] .truncate`,
		);
		setTooltipKey(text && text.scrollWidth > text.clientWidth ? key : null);
	};

	const hideTooltip = (key: string) => {
		setTooltipKey((current) => (current === key ? null : current));
	};

	const onSearchKeyDown = (e: React.KeyboardEvent) => {
		if (e.key === "ArrowDown" || e.key === "ArrowUp") {
			e.preventDefault();
			if (flat.length === 0) return;
			const at = flat.findIndex((entry) => entry.key === highlightedKey);
			const next =
				e.key === "ArrowDown" ? (at + 1 + flat.length) % flat.length : (at <= 0 ? flat.length : at) - 1;
			const target = flat[next];
			if (target) {
				setActiveKey(target.key);
				showTooltip(target.key);
			}
			return;
		}
		if (e.key === "Enter") {
			e.preventDefault();
			const target = flat.find((entry) => entry.key === highlightedKey) ?? flat[0];
			if (target) select(target.model);
		}
	};

	const label =
		current?.label ?? (current ? `${current.provider}/${current.id}` : t("composer.modelDefault"));

	return (
		<div ref={ref} className="relative">
			<button
				type="button"
				className="flex max-w-[208px] items-center gap-1 rounded-full px-2.5 py-1 text-ui-14 leading-[calc(1_/_0.75)] text-ink-dim transition-colors hover:bg-hover hover:text-ink"
				onClick={() => setOpen((v) => !v)}
			>
				{/* 模型名先截断，档位后缀永不截断（否则长模型名下看不到当前档位） */}
				<span className="truncate">{label}</span>
				<span className="shrink-0 text-ink-faint">·</span>
				<span className="shrink-0 text-ink-faint">{t(thinkingLevelKey(display))}</span>
				<ChevronDownIcon className={open ? "rotate-180 transition-transform" : "transition-transform"} />
			</button>
			{/* 右对齐（不是 left-0）：模型按钮就在 composer 右侧，288px 弹层向左展开才能留在视口内。
			    旧版 left-0 会让面板右缘越出视口约 12px（1100/900/700px 窗口实测均如此），
			    配合搜索框 autoFocus 触发 Chromium 对 #root 的程序性横向滚动（overflow:hidden 拦不住）：
			    窄窗口下实测根横滚约 35.5px，顶栏最左按钮 left 从 80 被挤到 72（1100px）/44.5（窄窗口）。 */}
			{open && (
				<div
					data-composer-overlay=""
					className="absolute right-0 bottom-full z-30 mb-1 w-72 rounded-xl bg-surface p-1 shadow-pop"
				>
					<div className="flex items-center gap-1.5 rounded-lg px-2 py-1.5 pr-3">
						<SearchIcon size={13} className="shrink-0 text-ink-faint" />
						<input
							ref={inputRef}
							// biome-ignore lint/a11y/noAutofocus: 弹层打开即聚焦搜索框（键盘用户直接输入过滤）
							autoFocus
							value={query}
							onChange={(e) => {
								setQuery(e.target.value);
								setTooltipKey(null);
							}}
							onBlur={() => setTooltipKey(null)}
							aria-describedby={tooltipKey ? tooltipId : undefined}
							onKeyDown={onSearchKeyDown}
							placeholder={t("composer.modelSearchPlaceholder")}
							className="w-full bg-transparent text-ui-12 leading-[calc(1_/_0.75)] text-ink placeholder:text-ink-faint focus:outline-none"
						/>
						{query !== "" && (
							<Tooltip label={t("composer.modelSearchClear")}>
								<button
									type="button"
									className="shrink-0 text-ink-faint transition-colors hover:text-ink-2"
									onClick={() => {
										setQuery("");
										setTooltipKey(null);
										inputRef.current?.focus();
									}}
								>
									<CloseIcon size={12} />
								</button>
							</Tooltip>
						)}
						{query === "" && (
							<Tooltip
								label={sorting ? t("composer.modelSortDone") : t("composer.modelSortToggle")}
								align="end"
							>
								<button
									type="button"
									data-model-sort-toggle=""
									aria-label={sorting ? t("composer.modelSortDone") : t("composer.modelSortToggle")}
									aria-pressed={sorting}
									className={`shrink-0 rounded p-0.5 transition-colors ${
										sorting ? "bg-hover text-ink" : "text-ink-faint hover:text-ink-2"
									}`}
									onClick={() => {
										setSorting((value) => !value);
										setTooltipKey(null);
									}}
								>
									<GripVerticalIcon size={13} />
								</button>
							</Tooltip>
						)}
					</div>
					{/* 分隔不用实线：1px 两端淡出的渐变（搜索行下 / 列表下各一条） */}
					<div className="fade-rule mb-1" />
					{flat.length === 0 && (
						<div className="px-2 py-3 text-center text-ui-12 leading-[calc(1_/_0.75)] text-ink-faint">
							{query === "" ? t("settings.providers.empty") : t("composer.modelSearchEmpty")}
						</div>
					)}
					{/* scrollbar-gutter: stable：滚动条出现/消失时行宽不跳，且勾选图标与搜索行的清除按钮右缘对齐
					    （搜索行多了 pr-3 那 4px）；限高带矮窗口护栏，见 LIST_MAX_HEIGHT */}
					<div
						ref={listRef}
						onWheel={() => setTooltipKey(null)}
						className="thin-scrollbar max-h-64 overflow-y-auto [scrollbar-gutter:stable]"
						style={{ maxHeight: LIST_MAX_HEIGHT }}
					>
						{pinnedEntries.length > 0 && (
							<div>
								<div
									data-model-group={PINNED_GROUP}
									className="px-2 pt-2 pb-1 text-ui-10 font-medium tracking-wide text-ink-faint uppercase"
								>
									{t("composer.modelPinnedGroup")}
								</div>
								<DndContext
									sensors={sensors}
									collisionDetection={closestCenter}
									modifiers={ROW_DRAG_MODIFIERS}
									onDragEnd={handlePinnedDragEnd}
								>
									<SortableContext
										items={pinnedEntries.map((entry) => entry.key)}
										strategy={verticalListSortingStrategy}
									>
										{pinnedEntries.map((entry) => (
											<SortableModelRow
												key={entry.key}
												entry={entry}
												selected={currentModelKey === entry.key}
												active={highlightedKey === entry.key}
												tooltipKey={tooltipKey}
												tooltipId={tooltipId}
												sortActive={sortActive}
												pinned
												onSelect={select}
												onActivate={setActiveKey}
												onShowTooltip={showTooltip}
												onHideTooltip={hideTooltip}
												onTogglePin={togglePin}
											/>
										))}
									</SortableContext>
								</DndContext>
							</div>
						)}
						{providerGroups.length > 0 && (
							<DndContext
								sensors={sensors}
								collisionDetection={closestCenter}
								modifiers={VERTICAL_DRAG_MODIFIERS}
								onDragEnd={handleProviderDragEnd}
							>
								<SortableContext
									items={providerGroups.map((group) => providerGroupId(group.provider))}
									strategy={verticalListSortingStrategy}
								>
									{providerGroups.map((group) => (
										<SortableProviderSection
											key={group.provider}
											group={group}
											sortActive={sortActive}
											sensors={sensors}
											selectedRealKey={currentModelKey}
											highlightedKey={highlightedKey}
											tooltipKey={tooltipKey}
											tooltipId={tooltipId}
											pinnedKeys={pinnedSet}
											onSelect={select}
											onActivate={setActiveKey}
											onShowTooltip={showTooltip}
											onHideTooltip={hideTooltip}
											onTogglePin={togglePin}
											onModelDragEnd={handleModelDragEnd}
										/>
									))}
								</SortableContext>
							</DndContext>
						)}
					</div>
					<div className="fade-rule mb-1" />
					<ThinkingSlider level={display} supported={supported} />
				</div>
			)}
		</div>
	);
}
