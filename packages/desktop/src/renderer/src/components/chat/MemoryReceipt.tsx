import { MEMORY_QUERY_TIMEOUT_MINUTES, type UIToolCall } from "@percho/shared";
import { useEffect, useState } from "react";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { changeMemory, memoryResultText, useMemory } from "../../stores/memory";

function QueryElapsed({ start }: { start: number }) {
	const t = useT();
	const [now, setNow] = useState(Date.now);
	useEffect(() => {
		const timer = setInterval(() => setNow(Date.now()), 1000);
		return () => clearInterval(timer);
	}, []);
	const seconds = Math.max(0, Math.floor((now - start) / 1000));
	return <span>{t("memory.queryElapsed", { seconds })}</span>;
}

export function MemoryReceipt({ tool, details = false }: { tool: UIToolCall; details?: boolean }) {
	const t = useT();
	const local = useEnvironment().kind === "local";
	const { snapshot } = useMemory(local);
	const [error, setError] = useState("");
	const fallback =
		details && tool.name === "memory_query" && tool.output ? (
			<pre className="max-h-56 overflow-y-auto whitespace-pre-wrap text-ui-12 text-ink-2 select-text">
				{tool.output}
			</pre>
		) : null;
	if (!local) return fallback;
	const task = tool.memoryTaskId
		? snapshot?.tasks.find((item) => item.id === tool.memoryTaskId && item.source?.toolCallId === tool.id)
		: undefined;
	const state =
		task?.status === "done" && task.outcome
			? task.outcome
			: (task?.status ?? (tool.state === "error" ? "rejected" : "pending"));
	if (!details)
		return (
			<span className="shrink-0 text-ui-12 text-ink-dim">
				{task?.kind === "query" && task.status === "running" ? (
					<QueryElapsed start={task.createdAt} />
				) : (
					t(`memory.${state}`)
				)}
			</span>
		);
	if (!task) return fallback;
	return (
		<div className="text-ui-12 whitespace-pre-wrap text-ink-2">
			{memoryResultText(task, t)}
			{task.kind === "query" && task.status === "running" && (
				<p>
					{task.attempts[0]?.model && `${task.attempts[0].model} · `}
					{t("memory.queryWait", { minutes: MEMORY_QUERY_TIMEOUT_MINUTES })}
				</p>
			)}
			{snapshot?.settings.enabled && task.kind === "save" && ["failed", "paused"].includes(task.status) && (
				<button
					type="button"
					className="ml-2 underline"
					onClick={() =>
						void changeMemory({ action: "retry", taskId: task.id }).catch((e) => setError(String(e)))
					}
				>
					{t("media.retry")}
				</button>
			)}
			{error}
		</div>
	);
}
