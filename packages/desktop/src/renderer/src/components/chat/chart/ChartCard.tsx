import { type ChartResult, chartHasData, truncateDetail } from "@percho/shared";
import { memo, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useT } from "../../../i18n";
import { useEdgeFade } from "../../../lib/use-edge-fade";
import { CloseIcon, CopyIcon, ExpandArrowIcon } from "../../icons";
import { Tooltip } from "../../ui/Tooltip";
import { ErrorCard } from "../ErrorCard";
import { loadChartEngine } from "./chart-loader";
import { chartPalettes } from "./palettes";

type Selection = Record<string, boolean>;
type Handle = ReturnType<typeof import("./chart-engine").mountChart>;

function ChartCanvas({
	chart,
	selected,
	large = false,
}: {
	chart: ChartResult;
	selected: Selection;
	large?: boolean;
}) {
	const t = useT();
	const visiblePercentLabel = t("tool.chart.visibleShare");
	const element = useRef<HTMLDivElement>(null);
	const handle = useRef<Handle | null>(null);
	const selectedRef = useRef(selected);
	selectedRef.current = selected;
	const [failedView, setFailedView] = useState<{
		chart: ChartResult;
		selected: Selection;
		detail: string;
	} | null>(null);
	const failed = failedView !== null && failedView.chart === chart && failedView.selected === selected;
	const draw = useCallback(
		(operation: () => void) => {
			try {
				operation();
			} catch (error) {
				setFailedView({ chart, selected: selectedRef.current, detail: truncateDetail(String(error)) });
			}
		},
		[chart],
	);
	useEffect(() => {
		const target = element.current;
		if (!target || failed) return;
		let active = true;
		const observer = new ResizeObserver(() => {
			if (active) draw(() => handle.current?.resize());
		});
		observer.observe(target);
		const themeObserver = new MutationObserver(() => {
			if (active) draw(() => handle.current?.updateTheme());
		});
		themeObserver.observe(document.documentElement, {
			attributes: true,
			attributeFilter: ["data-theme", "style", "class"],
		});
		void loadChartEngine().then(
			({ mountChart }) => {
				if (!active) return;
				draw(() => {
					handle.current = mountChart(target, chart, { selected: selectedRef.current, visiblePercentLabel });
				});
			},
			(error) => {
				if (active)
					setFailedView({ chart, selected: selectedRef.current, detail: truncateDetail(String(error)) });
			},
		);
		return () => {
			active = false;
			observer.disconnect();
			themeObserver.disconnect();
			handle.current?.dispose();
			handle.current = null;
		};
	}, [chart, draw, failed, visiblePercentLabel]);
	useEffect(() => {
		draw(() => handle.current?.setSelection(selected));
	}, [draw, selected]);
	return (
		<>
			{failed && (
				<ErrorCard
					title={t("tool.chart.displayError")}
					severity="error"
					detail={failedView.detail}
					actions={
						<button type="button" className="error-note-act" onClick={() => setFailedView(null)}>
							{t("message.imageRetry")}
						</button>
					}
				/>
			)}
			<div
				ref={element}
				role="img"
				aria-label={chart.option.title?.text || t("tool.names.show_chart")}
				className={`${failed ? "hidden" : large ? "h-[65vh]" : "h-64"} w-full min-w-0 text-ui-11`}
			/>
		</>
	);
}

function Legend({
	chart,
	selected,
	onSelectionChange,
}: {
	chart: ChartResult;
	selected: Selection;
	onSelectionChange: (selected: Selection) => void;
}) {
	const [dark, setDark] = useState(() => document.documentElement.dataset.theme === "dark");
	useEffect(() => {
		const observer = new MutationObserver(() => setDark(document.documentElement.dataset.theme === "dark"));
		observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
		return () => observer.disconnect();
	}, []);
	const colors = chart.option.color?.length
		? chart.option.color
		: chartPalettes[chart.palette][dark ? "dark" : "light"];
	const first = chart.option.series[0];
	const items =
		first?.type === "pie"
			? first.data.map((item, i) => ({
					name: item.name,
					color: item.itemStyle?.color ?? first.itemStyle?.color ?? first.color ?? colors[i % colors.length],
				}))
			: chart.option.series.map((series, i) => ({
					name: series.name,
					color:
						(series.type === "line" ? series.lineStyle?.color : undefined) ??
						series.itemStyle?.color ??
						series.color ??
						colors[i % colors.length],
				}));
	return (
		<div className="flex max-h-24 flex-wrap justify-center gap-x-3 gap-y-1 overflow-y-auto">
			{items.map((item) => (
				<button
					key={item.name}
					type="button"
					aria-pressed={selected[item.name] !== false}
					onClick={() => onSelectionChange({ ...selected, [item.name]: selected[item.name] === false })}
					className="flex min-w-0 max-w-full items-center gap-1.5 rounded-md px-1 py-1 text-ui-11 text-ink-dim hover:bg-hover focus-visible:outline focus-visible:outline-2"
				>
					<span
						aria-hidden="true"
						className="h-2 w-2 shrink-0 rounded-full"
						style={{ backgroundColor: item.color, opacity: selected[item.name] === false ? 0.35 : 1 }}
					/>
					<span className="truncate">{item.name}</span>
				</button>
			))}
		</div>
	);
}

function Action({
	label,
	children,
	onClick,
	buttonRef,
}: {
	label: string;
	children: ReactNode;
	onClick: () => void;
	buttonRef?: React.RefObject<HTMLButtonElement | null>;
}) {
	const [hint, setHint] = useState(false);
	return (
		<Tooltip label={label} align="end" open={hint} zIndex={110}>
			<button
				ref={buttonRef}
				type="button"
				aria-label={label}
				onClick={onClick}
				onMouseEnter={() => setHint(true)}
				onMouseLeave={() => setHint(false)}
				onFocus={() => setHint(true)}
				onBlur={() => setHint(false)}
				className="shrink-0 rounded-md p-2 text-ink-faint hover:bg-hover hover:text-ink-2 focus-visible:outline focus-visible:outline-2"
			>
				{children}
			</button>
		</Tooltip>
	);
}

function Enlarged({
	chart,
	selected,
	onSelectionChange,
	onClose,
}: {
	chart: ChartResult;
	selected: Selection;
	onSelectionChange: (selected: Selection) => void;
	onClose: () => void;
}) {
	const t = useT();
	const backdrop = useRef<HTMLDivElement>(null);
	const dialog = useRef<HTMLDivElement>(null);
	const close = useRef<HTMLButtonElement>(null);
	useEffect(() => {
		const siblings = Array.from(document.body.children).filter(
			(el) => el !== backdrop.current,
		) as HTMLElement[];
		const previous = siblings.map((el) => el.inert);
		siblings.forEach((el) => {
			el.inert = true;
		});
		close.current?.focus({ preventScroll: true });
		return () => {
			siblings.forEach((el, i) => {
				el.inert = !!previous[i];
			});
		};
	}, []);
	useEffect(() => {
		const key = (event: KeyboardEvent) => {
			if (!dialog.current || dialog.current.inert || backdrop.current?.inert) return;
			const focusedDialog = (document.activeElement as HTMLElement | null)?.closest('[role="dialog"]');
			if (focusedDialog && focusedDialog !== dialog.current) return;
			if (event.key === "Escape") {
				event.preventDefault();
				event.stopImmediatePropagation();
				onClose();
			}
			if (event.key === "Tab") {
				const buttons = Array.from(
					dialog.current.querySelectorAll<HTMLButtonElement>("button:not(:disabled)"),
				);
				const first = buttons[0];
				const last = buttons.at(-1);
				if (
					event.shiftKey &&
					(document.activeElement === first || !dialog.current.contains(document.activeElement))
				) {
					event.preventDefault();
					last?.focus({ preventScroll: true });
				} else if (
					!event.shiftKey &&
					(document.activeElement === last || !dialog.current.contains(document.activeElement))
				) {
					event.preventDefault();
					first?.focus({ preventScroll: true });
				}
			}
		};
		document.addEventListener("keydown", key, true);
		return () => document.removeEventListener("keydown", key, true);
	}, [onClose]);
	return createPortal(
		<div ref={backdrop} className="fixed inset-0 z-[100] flex items-center justify-center bg-ink/20 p-4">
			<div
				ref={dialog}
				role="dialog"
				aria-modal="true"
				aria-label={t("tool.chart.expand")}
				className="max-h-[calc(100dvh-2rem)] min-h-0 w-full max-w-5xl overflow-y-auto rounded-xl bg-surface p-5 shadow-pop"
			>
				<div className="sticky top-0 z-10 flex min-w-0 items-start justify-between gap-2 bg-surface">
					<h2 className="min-w-0 flex-1 line-clamp-2 break-words text-ui-14 font-medium text-ink-2">
						{chart.option.title?.text || t("tool.names.show_chart")}
					</h2>
					<Action buttonRef={close} label={t("tool.chart.close")} onClick={onClose}>
						<CloseIcon size={14} />
					</Action>
				</div>
				{chart.option.title?.subtext && (
					<p className="line-clamp-3 break-words text-ui-11 text-ink-dim">{chart.option.title.subtext}</p>
				)}
				<ChartCanvas chart={chart} selected={selected} large />
				<Legend chart={chart} selected={selected} onSelectionChange={onSelectionChange} />
			</div>
		</div>,
		document.body,
	);
}

function Configuration({ json }: { json: string }) {
	const scroll = useRef<HTMLDivElement>(null);
	useEdgeFade(scroll);
	return (
		<div ref={scroll} className="edge-fade max-h-64 overflow-auto">
			<pre className="select-text whitespace-pre text-ui-11 text-ink-dim">{json}</pre>
		</div>
	);
}

function chartJson(chart: ChartResult, formatted = true): string {
	return JSON.stringify({ option: chart.option, palette: chart.palette }, null, formatted ? 2 : undefined);
}

export const ChartCard = memo(
	function ChartCard({ chart }: { chart: ChartResult }) {
		const t = useT();
		const [source, setSource] = useState(false);
		const [expanded, setExpanded] = useState(false);
		const [feedback, setFeedback] = useState<"copied" | "copyFailed" | null>(null);
		const [selected, setSelected] = useState<Selection>(() => ({ ...chart.option.legend?.selected }));
		const json = useMemo(() => chartJson(chart), [chart]);
		const [previousJson, setPreviousJson] = useState(json);
		const copyGeneration = useRef(0);
		useEffect(
			() => () => {
				copyGeneration.current++;
			},
			[],
		);
		if (previousJson !== json) {
			copyGeneration.current++;
			setPreviousJson(json);
			setSelected({ ...chart.option.legend?.selected });
			setSource(false);
			setExpanded(false);
			setFeedback(null);
		}
		const expandButton = useRef<HTMLButtonElement>(null);
		const hasData = chartHasData(chart);
		const copy = async () => {
			const generation = ++copyGeneration.current;
			try {
				await navigator.clipboard.writeText(json);
				if (generation === copyGeneration.current) setFeedback("copied");
			} catch {
				if (generation === copyGeneration.current) {
					setFeedback("copyFailed");
					setSource(true);
				}
			}
		};
		const close = () => {
			setExpanded(false);
			requestAnimationFrame(() => {
				if (
					expandButton.current?.isConnected &&
					(document.activeElement === document.body || !document.activeElement?.isConnected)
				)
					expandButton.current.focus({ preventScroll: true });
			});
		};
		return (
			<section className="min-w-0 rounded-xl bg-surface p-5 shadow-soft">
				<header className="flex items-center justify-between gap-2">
					<h3 className="min-w-0 line-clamp-2 break-words text-ui-14 font-medium text-ink-2">
						{chart.option.title?.text}
					</h3>
					<div className="flex shrink-0 items-center">
						<Action
							label={t(source ? "tool.chart.viewChart" : "tool.chart.viewConfig")}
							onClick={() => setSource(!source)}
						>
							<span aria-hidden="true" className="font-mono text-ui-13">
								&lt;/&gt;
							</span>
						</Action>
						<Action label={t("tool.chart.copy")} onClick={() => void copy()}>
							<CopyIcon size={14} />
						</Action>
						{hasData && (
							<Action
								buttonRef={expandButton}
								label={t("tool.chart.expand")}
								onClick={() => setExpanded(true)}
							>
								<ExpandArrowIcon size={14} />
							</Action>
						)}
					</div>
				</header>
				{chart.option.title?.subtext && (
					<p className="line-clamp-3 break-words text-ui-11 text-ink-dim">{chart.option.title.subtext}</p>
				)}
				{feedback === "copyFailed" ? (
					<ErrorCard title={t("tool.chart.copyFailed")} severity="error" />
				) : feedback === "copied" ? (
					<p role="status" className="text-ui-11 text-ink-dim">
						{t("tool.chart.copied")}
					</p>
				) : null}
				{source ? (
					<Configuration json={json} />
				) : !hasData ? (
					<p className="py-12 text-center text-ui-13 text-ink-dim">
						{t(
							chart.option.series[0]?.type === "pie" && chart.option.series[0].data.length > 0
								? "tool.chart.zeroPie"
								: "tool.chart.empty",
						)}
					</p>
				) : (
					<>
						<ChartCanvas chart={chart} selected={selected} />
						<Legend chart={chart} selected={selected} onSelectionChange={setSelected} />
					</>
				)}
				{expanded && (
					<Enlarged chart={chart} selected={selected} onSelectionChange={setSelected} onClose={close} />
				)}
			</section>
		);
	},
	(previous, next) =>
		previous.chart === next.chart || chartJson(previous.chart, false) === chartJson(next.chart, false),
);
