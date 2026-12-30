import type { UpstreamModelInfo } from "@percho/shared";
import { useEffect, useRef, useState } from "react";
import { useT } from "../../../i18n";
import { ArrowUpIcon, ChevronDownIcon, CloseIcon, DownloadIcon, PlusIcon } from "../../icons";
import { SelectionMenu } from "../../ui/SelectionMenu";
import { Switch } from "../../ui/Switch";
import { Tooltip } from "../../ui/Tooltip";
import {
	compareModelRowsById,
	EMPTY_MODEL_ROW,
	type ModelRow,
	parseTokenCount,
	rowFromUpstreamModel,
	splitPastedModelIds,
} from "./model-rows";
import { ThinkingLevelsEditor } from "./ThinkingLevelsEditor";

const inputClass =
	"w-full rounded-lg border border-border px-2.5 py-1.5 text-ui-12 outline-none focus:border-ink-faint disabled:cursor-not-allowed disabled:text-ink-faint";

/** 候选列表里的能力摘要：按 k / M 缩写，避免 1048576 这种长数字把行挤爆 */
function compactTokens(n: number): string {
	return n >= 1_000_000
		? `${Math.round(n / 1_000_000)}M`
		: n >= 1000
			? `${Math.round(n / 1000)}k`
			: String(n);
}

/**
 * 模型 ID 输入 + 上游候选下拉（options 为空时不显示箭头）。
 * 选中一条即用 rowFromUpstreamModel 把 ID、上下文、输出、思考、图像一次填好。
 */
function ModelIdField({
	value,
	options,
	onChange,
	onPaste,
	onPick,
}: {
	value: string;
	options: readonly UpstreamModelInfo[];
	onChange: (value: string) => void;
	onPaste: (e: React.ClipboardEvent<HTMLInputElement>) => void;
	onPick: (model: UpstreamModelInfo) => void;
}) {
	const t = useT();
	const fieldRef = useRef<HTMLDivElement>(null);
	const inputRef = useRef<HTMLInputElement>(null);
	const buttonRef = useRef<HTMLButtonElement>(null);
	const [anchor, setAnchor] = useState<HTMLButtonElement | null>(null);
	/** 仅用户主动打字时用输入值过滤候选；刚点开整行/箭头仍显示完整列表，方便改选 */
	const [filterByValue, setFilterByValue] = useState(false);
	useEffect(() => {
		if (!options.length) {
			setAnchor(null);
			setFilterByValue(false);
		}
	}, [options.length]);

	const query = filterByValue ? value.trim().toLowerCase() : "";
	const filtered = query
		? options.filter(
				(model) =>
					model.id.toLowerCase().includes(query) || (model.name?.toLowerCase().includes(query) ?? false),
			)
		: options;
	const openMenu = (filter: boolean) => {
		if (!options.length || !buttonRef.current) return;
		setFilterByValue(filter);
		setAnchor(buttonRef.current);
	};

	return (
		<div ref={fieldRef} className="relative min-w-0 flex-1">
			<input
				ref={inputRef}
				className={`${inputClass} ${options.length > 0 ? "pr-8" : ""}`}
				placeholder={t("settings.providers.customModelId")}
				value={value}
				onChange={(e) => {
					onChange(e.target.value);
					openMenu(true);
				}}
				onClick={() => {
					if (!options.length || !buttonRef.current) return;
					if (anchor) return;
					openMenu(false);
				}}
				onPaste={onPaste}
				onKeyDown={(event) => {
					if (!options.length) return;
					if (event.key === "ArrowDown" || event.key === "ArrowUp") {
						event.preventDefault();
						if (!anchor) openMenu(false);
					}
				}}
			/>
			{options.length > 0 && (
				<button
					ref={buttonRef}
					type="button"
					aria-label={t("settings.providers.pickUpstreamModel")}
					aria-expanded={anchor !== null}
					aria-haspopup="listbox"
					className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-ink-faint transition-colors hover:text-ink"
					onClick={(event) => {
						const trigger = event.currentTarget;
						if (anchor) {
							setAnchor(null);
							return;
						}
						setFilterByValue(false);
						setAnchor(trigger);
						inputRef.current?.focus({ preventScroll: true });
					}}
					onKeyDown={(event) => {
						if (event.key === "ArrowDown" || event.key === "ArrowUp") {
							event.preventDefault();
							openMenu(false);
						}
					}}
				>
					<ChevronDownIcon size={9} />
				</button>
			)}
			{anchor && options.length > 0 && (
				<SelectionMenu
					anchor={anchor}
					field={fieldRef.current ?? undefined}
					label={t("settings.providers.pickUpstreamModel")}
					value={value}
					emptyLabel={t("settings.providers.pickUpstreamModelEmpty")}
					options={filtered.map((model) => ({
						value: model.id,
						label: model.id,
						description: [model.contextWindow, model.maxTokens]
							.filter((n): n is number => n !== undefined)
							.map(compactTokens)
							.join(" / "),
					}))}
					onSelect={(id) => {
						const model = options.find((model) => model.id === id);
						if (model) onPick(model);
						setFilterByValue(false);
					}}
					onClose={() => {
						setAnchor(null);
						setFilterByValue(false);
					}}
				/>
			)}
		</div>
	);
}

/** 行标识只活在编辑器内部（issue #280）：重排 / 排序后 key 跟着行走，
 *  输入框焦点与思考档位的展开态不会串到邻居行。不写进 ModelRow —— 落盘与外部比较只认模型字段。 */
let nextRowKey = 0;
const newRowKey = () => `model-row-${nextRowKey++}`;

/** 一行 + 它的稳定标识（结构性变更必须同时更新两者，见 applyRows） */
interface KeyedRow {
	row: ModelRow;
	key: string;
}

/** 模型行编辑器：每行一个模型；ctx/out 留空跟随 SDK 默认（128k/16k），非法值红框且禁止保存 */
export function ModelRowsEditor({
	rows,
	onChange,
	upstream = [],
	fetching = false,
	fetchError = null,
	onFetch,
}: {
	rows: ModelRow[];
	onChange: (rows: ModelRow[]) => void;
	/** 从上游 /models 拉到的候选（已带 SDK 目录补全的能力）；空 = 还没获取过 */
	upstream?: readonly UpstreamModelInfo[];
	fetching?: boolean;
	fetchError?: string | null;
	/** 触发「自动获取模型」；不传则不显示该按钮 */
	onFetch?: () => void;
}) {
	const t = useT();

	const [rowKeys, setRowKeys] = useState<string[]>(() => rows.map(newRowKey));
	// 行数被外部改动（切换服务商 / 保存后重置）时补齐 key；已有的 key 一律不动，免得整行重挂载
	const rowCount = rows.length;
	useEffect(() => {
		setRowKeys((prev) =>
			prev.length === rowCount ? prev : Array.from({ length: rowCount }, (_, i) => prev[i] ?? newRowKey()),
		);
	}, [rowCount]);

	const keyedRows: KeyedRow[] = rows.map((row, i) => ({
		row,
		key: rowKeys[i] ?? `model-row-fallback-${i}`,
	}));
	/** 结构性变更（增删 / 上下移 / 排序 / 粘贴）的唯一出口：行与 key 必须一起换，否则状态会串行 */
	const applyRows = (next: KeyedRow[]) => {
		setRowKeys(next.map((entry) => entry.key));
		onChange(next.map((entry) => entry.row));
	};

	const updateRow = (index: number, update: (row: ModelRow) => ModelRow) =>
		onChange(rows.map((row, i) => (i === index ? update(row) : row)));
	const setRow = (index: number, patch: Partial<ModelRow>) =>
		updateRow(index, (row) => ({ ...row, ...patch }));

	const removeRow = (index: number) => {
		const next = keyedRows.filter((_, i) => i !== index);
		applyRows(next.length > 0 ? next : [{ row: { ...EMPTY_MODEL_ROW }, key: newRowKey() }]);
	};

	/** 上移 / 下移一行：只换顺序，不改任何字段（issue #280） */
	const moveRow = (index: number, delta: number) => {
		const target = index + delta;
		if (target < 0 || target >= keyedRows.length) return;
		const next = [...keyedRows];
		const [moved] = next.splice(index, 1);
		if (!moved) return;
		next.splice(target, 0, moved);
		applyRows(next);
	};

	/** 按模型 ID 自然排序，把同系列模型归拢到一起；空 ID 的草稿行留在末尾 */
	const sortRows = () => applyRows([...keyedRows].sort((a, b) => compareModelRowsById(a.row, b.row)));

	/** 中转站文档常是模型列表，粘贴逗号/换行分隔文本时自动拆成多行 */
	const onIdPaste = (index: number) => (e: React.ClipboardEvent<HTMLInputElement>) => {
		const ids = splitPastedModelIds(e.clipboardData.getData("text"));
		if (!ids) return;
		e.preventDefault();
		const next = [...keyedRows];
		const current = next[index];
		if (!current) return;
		if (current.row.id.trim()) {
			next.splice(index + 1, 0, ...ids.map((id) => ({ row: { ...EMPTY_MODEL_ROW, id }, key: newRowKey() })));
		} else {
			next[index] = { row: { ...current.row, id: ids[0] }, key: current.key };
			next.splice(
				index + 1,
				0,
				...ids.slice(1).map((id) => ({ row: { ...EMPTY_MODEL_ROW, id }, key: newRowKey() })),
			);
		}
		applyRows(next);
	};

	const numberField = (value: string, placeholder: string, onValue: (v: string) => void, tooltip: string) => {
		const invalid = value.trim() !== "" && parseTokenCount(value) === null;
		return (
			<Tooltip label={tooltip} className="w-[4.5rem] shrink-0">
				<input
					className={`${inputClass} px-1.5 text-center ${invalid ? "border-red-400" : ""}`}
					placeholder={placeholder}
					value={value}
					onChange={(e) => onValue(e.target.value)}
				/>
			</Tooltip>
		);
	};

	return (
		<div className="mt-2.5">
			{keyedRows.map(({ row, key }, i) => {
				return (
					// key 来自编辑器内部的行标识：挪动行时焦点与展开态跟着行走（issue #280）
					<div key={key} className="mb-3 space-y-2 rounded-lg border border-border p-2.5">
						<div className="flex items-center gap-2">
							{keyedRows.length > 1 && (
								<div className="flex shrink-0 flex-col">
									<button
										type="button"
										aria-label={t("settings.providers.moveModelRowUp")}
										disabled={i === 0}
										className="flex h-4 w-5 items-center justify-center rounded text-ink-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
										onClick={() => moveRow(i, -1)}
									>
										<ArrowUpIcon size={9} />
									</button>
									<button
										type="button"
										aria-label={t("settings.providers.moveModelRowDown")}
										disabled={i === keyedRows.length - 1}
										className="flex h-4 w-5 items-center justify-center rounded text-ink-faint transition-colors hover:bg-hover hover:text-ink disabled:opacity-30 disabled:hover:bg-transparent"
										onClick={() => moveRow(i, 1)}
									>
										<ArrowUpIcon size={9} className="rotate-180" />
									</button>
								</div>
							)}
							<ModelIdField
								value={row.id}
								options={upstream}
								onChange={(id) => setRow(i, { id })}
								onPaste={onIdPaste(i)}
								onPick={(model) => updateRow(i, () => rowFromUpstreamModel(model))}
							/>
							{(rows.length > 1 || row.id.trim()) && (
								<button
									type="button"
									aria-label={t("settings.providers.removeModelRow")}
									className="flex h-5 w-5 shrink-0 items-center justify-center rounded text-ink-faint transition-colors hover:bg-hover hover:text-ink-dim"
									onClick={() => removeRow(i)}
								>
									<CloseIcon size={9} />
								</button>
							)}
						</div>
						<div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
							{numberField(
								row.contextWindow,
								"ctx 128k",
								(v) => setRow(i, { contextWindow: v }),
								t("settings.providers.customModelCtx"),
							)}
							{numberField(
								row.maxTokens,
								"out 16k",
								(v) => setRow(i, { maxTokens: v }),
								t("settings.providers.customModelOut"),
							)}
							<div className="ml-auto flex items-center gap-6">
								<div className="flex items-center gap-1.5">
									<span className="whitespace-nowrap text-ui-11 text-ink-dim">
										{t("settings.providers.customModelImage")}
									</span>
									<Switch
										aria-label={t("settings.providers.customModelImage")}
										checked={row.imageInput}
										onCheckedChange={(imageInput) => setRow(i, { imageInput })}
									/>
								</div>
								<div className="flex items-center gap-1.5">
									<span className="whitespace-nowrap text-ui-11 text-ink-dim">
										{t("settings.providers.customModelReasoning")}
									</span>
									<Switch
										aria-label={t("settings.providers.customModelReasoning")}
										checked={row.reasoning === true}
										onCheckedChange={(reasoning) => setRow(i, { reasoning })}
									/>
								</div>
							</div>
						</div>
						{row.reasoning && (
							<ThinkingLevelsEditor row={row} onChange={(next) => updateRow(i, () => next)} />
						)}
					</div>
				);
			})}
			<div className="mt-2 flex items-center gap-2">
				<button
					type="button"
					className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-ui-11 text-ink-dim transition-colors hover:border-border-strong hover:text-ink"
					onClick={() => applyRows([...keyedRows, { row: { ...EMPTY_MODEL_ROW }, key: newRowKey() }])}
				>
					<PlusIcon size={10} />
					{t("settings.providers.addModelRow")}
				</button>
				{keyedRows.length > 1 && (
					<button
						type="button"
						className="flex items-center gap-1 rounded-lg border border-border px-2.5 py-1.5 text-ui-11 text-ink-dim transition-colors hover:border-border-strong hover:text-ink"
						onClick={sortRows}
					>
						{t("settings.providers.sortModelRows")}
					</button>
				)}
				{onFetch && (
					<button
						type="button"
						className="flex items-center gap-1 rounded-lg bg-hover px-2.5 py-1.5 text-ui-11 text-ink-dim transition-colors hover:text-ink disabled:opacity-40"
						disabled={fetching}
						onClick={onFetch}
					>
						<DownloadIcon size={11} />
						{fetching ? t("settings.providers.fetchingUpstream") : t("settings.providers.fetchUpstream")}
					</button>
				)}
				{rows.some((row) => row.id.trim()) && (
					<button
						type="button"
						className="ml-auto rounded-md px-2 py-1.5 text-ui-11 text-ink-faint transition-colors hover:bg-hover hover:text-ink-dim"
						onClick={() => applyRows([{ row: { ...EMPTY_MODEL_ROW }, key: newRowKey() }])}
					>
						{t("settings.providers.clearModelRows")}
					</button>
				)}
			</div>
			{upstream.length > 0 && (
				<p className="mt-1.5 text-ui-10 leading-relaxed text-ink-dim">
					{t("settings.providers.upstreamFetched", { count: upstream.length })}
				</p>
			)}
			{fetchError && (
				<p className="mt-1.5 text-ui-10 leading-relaxed text-err">
					{t("settings.providers.upstreamError", { message: fetchError })}
				</p>
			)}
			<p className="mt-1.5 text-ui-10 leading-relaxed text-ink-faint">
				{rows.every((row) => !row.id.trim())
					? t("settings.providers.customModelsHintAll")
					: t("settings.providers.customModelsHint")}
			</p>
		</div>
	);
}
