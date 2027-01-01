import type { TodoItem } from "@percho/shared";
import { useId } from "react";
import { t } from "../i18n";
import { CheckIcon, ChevronRightIcon, CircleIcon } from "./icons";

const RING = Math.PI * 16;

export function TodoPanel({
	todos,
	active,
	open,
	toggle,
}: {
	todos: TodoItem[];
	active: boolean;
	open: boolean;
	toggle: () => void;
}) {
	const detail = useId();
	const done = todos.filter((item) => item.status === "completed").length;
	return (
		<section className="lan-progress-card lan-todo" data-open={open} data-active={active}>
			<button
				type="button"
				className="lan-progress-head lan-todo-head"
				aria-expanded={open}
				aria-controls={detail}
				onClick={toggle}
			>
				<span className="lan-todo-dot" aria-hidden="true" />
				<span>{t("todo.title")}</span>
				<span className="lan-todo-count" aria-hidden="true">
					{done}/{todos.length}
				</span>
				<span className="lan-progress-sr">{t("todo.progress", { done, total: todos.length })}</span>
				<svg
					className="lan-todo-ring"
					width="18"
					height="18"
					viewBox="0 0 20 20"
					fill="none"
					strokeWidth="2.5"
					aria-hidden="true"
				>
					<circle cx="10" cy="10" r="8" className="lan-todo-track" />
					<circle
						cx="10"
						cy="10"
						r="8"
						className="lan-todo-done"
						strokeLinecap="round"
						strokeDasharray={RING}
						strokeDashoffset={RING * (1 - done / todos.length)}
					/>
				</svg>
				<ChevronRightIcon className="lan-todo-caret" size={12} />
			</button>
			<div id={detail} className="lan-progress-reveal" inert={!open}>
				<div className="lan-progress-clip">
					{/* biome-ignore lint/a11y/noNoninteractiveTabindex: Give the independently scrolling list a keyboard entry point. */}
					<ul className="lan-todo-list" tabIndex={0}>
						{todos.map(({ content, status }, index) => (
							// biome-ignore lint/suspicious/noArrayIndexKey: Todo updates replace an ordered list, without IDs.
							<li key={index} data-status={status}>
								{status === "completed" ? (
									<CheckIcon size={14} />
								) : status === "in_progress" ? (
									<svg
										className="lan-todo-spinner"
										width="14"
										height="14"
										viewBox="0 0 16 16"
										fill="none"
										stroke="currentColor"
										aria-hidden="true"
									>
										<circle
											cx="8"
											cy="8"
											r="6"
											strokeWidth="1.8"
											strokeDasharray="26 12"
											strokeLinecap="round"
										/>
									</svg>
								) : (
									<CircleIcon size={14} />
								)}
								<span>
									<span className="lan-progress-sr">{t(`todo.${status}`)} · </span>
									{content}
								</span>
							</li>
						))}
					</ul>
				</div>
			</div>
		</section>
	);
}
