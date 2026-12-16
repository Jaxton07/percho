import {
	type KeyboardEvent,
	type ReactNode,
	useCallback,
	useId,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useT } from "../../i18n";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { CheckIcon, ChevronDownIcon, ClockIcon } from "../icons";
import { anchorOfElement, placeMenu } from "../ui/place-menu";
import "./schedule-form-pickers.css";

export function Picker({
	id,
	label,
	value,
	kind = "list",
	row = false,
	width = 210,
	children,
	icon,
	disabled,
}: {
	id?: string;
	label: string;
	value: string;
	kind?: "list" | "date" | "time";
	row?: boolean;
	width?: number;
	children: (close: () => void) => ReactNode;
	icon?: ReactNode;
	disabled?: boolean;
}) {
	const popupId = useId();
	const trigger = useRef<HTMLButtonElement>(null);
	const popup = useRef<HTMLDivElement>(null);
	const [open, setOpen] = useState(false);
	const close = useCallback(() => {
		popup.current?.hidePopover();
		setOpen(false);
		trigger.current?.focus({ preventScroll: true });
	}, []);
	useLayoutEffect(() => {
		const anchor = trigger.current;
		const panel = popup.current;
		if (!open || !anchor || !panel) return;
		panel.showPopover();
		function position() {
			if (!anchor || !panel) return;
			const rect = anchorOfElement(anchor);
			const group = row ? anchor.closest(".sf-group")?.getBoundingClientRect() : undefined;
			const preferred = kind === "list" && !row ? Math.max(rect.width, width) : width;
			panel.style.width = `${Math.min(window.innerWidth - 12, group?.width ?? preferred, preferred)}px`;
			const size = panel.getBoundingClientRect();
			// A row is clickable across its full width, but its value sits at the right edge.
			const origin = group
				? { ...rect, left: Math.max(group.left, rect.left + rect.width - size.width), width: size.width }
				: rect;
			const { x, y } = placeMenu(origin, size, {
				width: window.innerWidth,
				height: window.innerHeight,
			});
			panel.style.left = `${x}px`;
			panel.style.top = `${y}px`;
		}
		position();
		const observer = new ResizeObserver(position);
		observer.observe(panel);
		const followScroll = (event: Event) => {
			if (event.target instanceof Node && (event.target === document || event.target.contains(anchor)))
				position();
		};
		const dismiss = (event: globalThis.KeyboardEvent) => {
			if (event.key !== "Escape") return;
			event.preventDefault();
			event.stopPropagation();
			close();
		};
		panel.addEventListener("keydown", dismiss);
		window.addEventListener("scroll", followScroll, true);
		window.addEventListener("resize", position);
		const focus =
			panel.querySelector<HTMLElement>("[data-picker-focus], [aria-selected='true']") ??
			panel.querySelector<HTMLElement>("button:not(:disabled), input");
		focus?.focus({ preventScroll: true });
		return () => {
			observer.disconnect();
			panel.removeEventListener("keydown", dismiss);
			window.removeEventListener("scroll", followScroll, true);
			window.removeEventListener("resize", position);
		};
	}, [open, kind, row, width, close]);
	return (
		<>
			<button
				ref={trigger}
				id={id}
				type="button"
				className={row ? "sf-row-trigger" : "sf-pick-trigger"}
				aria-label={label}
				aria-describedby={`${popupId}-value`}
				aria-haspopup={kind === "list" ? "listbox" : "dialog"}
				aria-expanded={open}
				aria-controls={open ? popupId : undefined}
				disabled={disabled}
				onClick={() => (open ? close() : setOpen(true))}
				onKeyDown={(event) => {
					if (event.key === "ArrowDown" && !open) {
						event.preventDefault();
						setOpen(true);
					}
				}}
			>
				{row && <span>{label}</span>}
				<span className={row ? "sf-row-value" : undefined} id={`${popupId}-value`}>
					{value}
				</span>
				{icon ?? <ChevronDownIcon />}
			</button>
			{open && (
				<div
					id={popupId}
					ref={popup}
					popover="auto"
					{...(kind === "list" ? {} : { role: "dialog", "aria-label": label })}
					className={`sf-pick-popup sf-pick-${kind} text-ui-13`}
					onToggle={(event) => {
						if (event.nativeEvent.newState === "closed") setOpen(false);
					}}
				>
					{children(close)}
				</div>
			)}
		</>
	);
}

export interface PickOption {
	value: string;
	label: string;
	description?: ReactNode;
	disabled?: boolean;
}

function optionNavigation(event: KeyboardEvent<HTMLElement>, list: HTMLElement | null) {
	if (!["ArrowDown", "ArrowUp", "Home", "End"].includes(event.key)) return;
	if (event.target instanceof HTMLInputElement && (event.key === "Home" || event.key === "End")) return;
	const choices = [
		...(list?.querySelectorAll<HTMLButtonElement>("button[role='option']:not(:disabled)") ?? []),
	];
	if (!choices.length) return;
	const from = choices.indexOf(document.activeElement as HTMLButtonElement);
	const next =
		event.key === "Home"
			? 0
			: event.key === "End"
				? choices.length - 1
				: ((from < 0 ? (event.key === "ArrowDown" ? -1 : 0) : from) +
						(event.key === "ArrowDown" ? 1 : -1) +
						choices.length) %
					choices.length;
	event.preventDefault();
	choices[next]?.focus();
}

function Options({
	options,
	value,
	onChange,
	label,
	searchable,
}: {
	options: PickOption[];
	value: string;
	onChange: (value: string) => void;
	label: string;
	searchable?: string;
}) {
	const t = useT();
	const [query, setQuery] = useState("");
	const needle = query.trim().toLowerCase();
	const shown = searchable
		? options.filter((option) => option.label.toLowerCase().includes(needle))
		: options;
	const tabStop =
		shown.find((option) => option.value === value && !option.disabled) ??
		shown.find((option) => !option.disabled);
	const list = useRef<HTMLDivElement>(null);
	useEdgeFade(list);
	const navigate = (event: KeyboardEvent<HTMLElement>) => optionNavigation(event, list.current);
	return (
		<div className="sf-pick-options">
			{searchable && (
				<input
					data-picker-focus
					type="search"
					aria-label={searchable}
					placeholder={searchable}
					value={query}
					onChange={(event) => setQuery(event.currentTarget.value)}
					onKeyDown={navigate}
				/>
			)}
			<div
				ref={list}
				role="listbox"
				aria-label={label}
				className="sf-pick-options-scroll thin-scrollbar edge-fade"
			>
				{shown.map((option) => (
					<button
						key={option.value}
						className="sf-pick-option"
						type="button"
						role="option"
						aria-selected={option.value === value}
						tabIndex={option === tabStop ? 0 : -1}
						disabled={option.disabled}
						onClick={() => onChange(option.value)}
						onKeyDown={navigate}
					>
						<span>
							{option.label}
							{option.description && <small className="text-ui-12">{option.description}</small>}
						</span>
						{option.value === value && <CheckIcon />}
					</button>
				))}
				{!shown.length && <p role="status">{t("scheduleForm.noOptions")}</p>}
			</div>
		</div>
	);
}

export function ScheduleSelect({
	row,
	displayValue,
	action,
	id,
	label,
	value,
	placeholder,
	options,
	onChange,
	searchable,
	disabled,
	width,
}: {
	row?: boolean;
	displayValue?: string;
	action?: { label: string; onClick: () => void };
	id?: string;
	label: string;
	value: string;
	placeholder?: string;
	options: PickOption[];
	onChange: (value: string) => void;
	searchable?: string;
	disabled?: boolean;
	width?: number;
}) {
	return (
		<Picker
			row={row}
			id={id}
			label={label}
			value={displayValue ?? options.find((option) => option.value === value)?.label ?? placeholder ?? value}
			disabled={disabled}
			width={width}
		>
			{(close) => (
				<>
					<Options
						options={options}
						value={value}
						onChange={(selected) => {
							onChange(selected);
							close();
						}}
						label={label}
						searchable={searchable}
					/>
					{action && (
						<button
							type="button"
							className="sf-pick-option"
							onClick={() => {
								close();
								action.onClick();
							}}
						>
							{action.label}
						</button>
					)}
				</>
			)}
		</Picker>
	);
}

const clockOptions = (count: number): PickOption[] =>
	Array.from({ length: count }, (_, n) => {
		const value = String(n).padStart(2, "0");
		return { value, label: value };
	});
const HOURS = clockOptions(24);
const MINUTES = clockOptions(60);

function TimeColumns({ value, onApply }: { value: string; onApply: (value: string) => void }) {
	const t = useT();
	const initial = /^([01]\d|2[0-3]):[0-5]\d$/.test(value) ? value : "09:00";
	const [hour, setHour] = useState(initial.slice(0, 2));
	const [minute, setMinute] = useState(initial.slice(3, 5));
	const columns = useRef<HTMLDivElement>(null);
	useLayoutEffect(() => {
		for (const list of columns.current?.querySelectorAll<HTMLElement>("[role=listbox]") ?? []) {
			const selected = list.querySelector<HTMLElement>("[aria-selected='true']");
			if (selected)
				list.scrollTop =
					selected.offsetTop - list.offsetTop - list.clientHeight / 2 + selected.offsetHeight / 2;
		}
	}, []);
	return (
		<>
			<div className="sf-pick-columns" ref={columns}>
				{(
					[
						[HOURS, hour, setHour, t("scheduleForm.hours")],
						[MINUTES, minute, setMinute, t("scheduleForm.minutes")],
					] as const
				).map(([options, current, change, label]) => (
					<div key={label}>
						<div className="sf-pick-time-label">{label}</div>
						<Options options={options} value={current} onChange={change} label={label} />
					</div>
				))}
			</div>
			<div className="sf-pick-footer">
				<button className="sf-pick-apply" type="button" onClick={() => onApply(`${hour}:${minute}`)}>
					{t("scheduleForm.apply")}
				</button>
			</div>
		</>
	);
}

export function TimePicker({
	id,
	value,
	onChange,
}: {
	id?: string;
	value: string;
	onChange: (value: string) => void;
}) {
	const t = useT();
	return (
		<Picker id={id} kind="time" width={172} label={t("scheduleForm.time")} value={value} icon={<ClockIcon />}>
			{(close) => (
				<TimeColumns
					value={value}
					onApply={(time) => {
						onChange(time);
						close();
					}}
				/>
			)}
		</Picker>
	);
}
