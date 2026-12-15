import type { UIToolCall } from "@percho/shared";
import { useState } from "react";
import { useEnvironment } from "../../environment-context";
import { useT } from "../../i18n";
import { changeMemory, useMemory } from "../../stores/memory";

export function MemoryReceipt({ tool, details = false }: { tool: UIToolCall; details?: boolean }) {
	const t = useT();
	const local = useEnvironment().kind === "local";
	const { snapshot } = useMemory(local);
	const [error, setError] = useState("");
	if (!local) return null;
	const task = snapshot?.tasks.find(
		(item) => item.source?.toolCallId === tool.id && tool.output.includes(item.id),
	);
	const state =
		task?.status === "done" && task.kind === "save"
			? task.changed.length
				? "written"
				: task.summary?.startsWith("EXISTING")
					? "existing"
					: "declined"
			: (task?.status ?? (tool.state === "error" ? "rejected" : "pending"));
	if (!details) return <span className="shrink-0 text-ui-12 text-ink-dim">{t(`memory.${state}`)}</span>;
	if (!task) return null;
	return (
		<div className="text-ui-12 whitespace-pre-wrap text-ink-2">
			{task.error || task.summary}
			{task.kind === "query" && <p>{t(task.delivered ? "memory.sent" : "memory.unsent")}</p>}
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
