import { type SubagentRunData, subagentUiStatus } from "@percho/shared";
import { useId, useRef, useState } from "react";
import { useT } from "../../i18n";
import { withSessionSlide } from "../../lib/session-page-slide";
import { useEdgeFade } from "../../lib/use-edge-fade";
import { useSessionsStore } from "../../stores/sessions";
import { ChevronDownIcon, SubagentIcon } from "../icons";
import { Tooltip } from "../ui/Tooltip";
import { SUBAGENT_STATUS_KEYS } from "./subagent-status";

function SubagentRow({ run }: { run: SubagentRunData }) {
	const t = useT();
	const open = useSessionsStore((state) => state.openSubagentSession);
	const [hovered, setHovered] = useState(false);
	const [focused, setFocused] = useState(false);
	const status = t(SUBAGENT_STATUS_KEYS[subagentUiStatus(run.status)]);
	const file = run.sessionFile;
	return (
		<li onMouseEnter={() => setHovered(true)} onMouseLeave={() => setHovered(false)}>
			<Tooltip label={run.title ?? ""} open={hovered || focused} className="w-full">
				<button
					type="button"
					disabled={!file}
					data-subagent-id={run.shortId}
					aria-label={`${run.shortId} · ${run.title} · ${status}`}
					onFocus={() => setFocused(true)}
					onBlur={() => setFocused(false)}
					onClick={() => {
						if (file) void withSessionSlide("push", () => open(file));
					}}
					className="flex w-full min-w-0 items-center gap-2 rounded-md px-2 py-1.5 text-left text-ink-2 hover:bg-hover disabled:cursor-default disabled:text-ink-faint disabled:hover:bg-transparent"
				>
					<span className="shrink-0 font-mono text-ui-11 tabular-nums text-ink-faint">{run.shortId}</span>
					<span className="min-w-0 flex-1 truncate text-ui-13 font-medium">{run.title}</span>
					<span className="shrink-0 whitespace-nowrap text-ui-11 text-ink-dim">{status}</span>
				</button>
			</Tooltip>
		</li>
	);
}

/** Count and rows are projections of owned backend facts, never of tool-call completion. */
export function SubagentPanel({ runs }: { runs: readonly SubagentRunData[] }) {
	const t = useT();
	const [expanded, setExpanded] = useState(false);
	const header = useRef<HTMLButtonElement>(null);
	const list = useRef<HTMLUListElement>(null);
	useEdgeFade(list);
	const listId = useId();
	if (!runs.length) return null;
	return (
		<div data-subagent-panel="" className="flex w-full justify-end" style={{ containerType: "inline-size" }}>
			<fieldset
				aria-label={t("message.subagent.panelTitle")}
				className={`pointer-events-auto min-w-0 max-w-full overflow-hidden rounded-xl bg-surface shadow-pop transition-all duration-300 ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none ${expanded ? "w-64" : "w-40"}`}
				onKeyDown={(event) => {
					if (event.key === "Escape" && expanded) {
						event.preventDefault();
						setExpanded(false);
						header.current?.focus();
					}
				}}
			>
				<button
					ref={header}
					type="button"
					aria-expanded={expanded}
					aria-controls={listId}
					onClick={() => setExpanded((value) => !value)}
					className="flex w-full items-center gap-2 px-3 py-2 text-left"
				>
					<SubagentIcon size={14} className="shrink-0 text-ink-faint" />
					<span className="min-w-0 truncate text-ui-13 font-medium text-ink-dim">
						{t("message.subagent.panelTitle")}
					</span>
					<span className="shrink-0 text-ui-11 tabular-nums text-ink-faint">{runs.length}</span>
					<ChevronDownIcon
						className={`ml-auto shrink-0 text-ink-faint transition-transform duration-300 motion-reduce:transition-none ${expanded ? "rotate-180" : ""}`}
					/>
				</button>
				<div
					id={listId}
					inert={!expanded}
					aria-hidden={!expanded}
					className={`grid w-[min(16rem,100cqw)] transition-all duration-300 ease-[cubic-bezier(0.4,0,0.2,1)] motion-reduce:transition-none ${expanded ? "grid-rows-[1fr] opacity-100" : "pointer-events-none grid-rows-[0fr] opacity-0"}`}
				>
					<div className="overflow-hidden">
						<ul ref={list} className="edge-fade todo-thin-scroll max-h-72 overflow-y-auto px-1.5 pb-1.5">
							{runs.map((run) => (
								<SubagentRow key={run.shortId} run={run} />
							))}
						</ul>
					</div>
				</div>
			</fieldset>
		</div>
	);
}
