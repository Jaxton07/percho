import { isActiveSubagent, type LanSubagentReference, type SubagentRunUi } from "@percho/shared";
import { SubagentAvatar } from "../../../renderer/src/components/chat/subagent-avatar/SubagentAvatar";
import { subagentCopy, subagentStatus } from "./subagent-copy";
import "./subagents.css";

export function subagentTitle(run: SubagentRunUi, index: number): string {
	if (run.shortId) return run.title ? `${run.shortId} · ${run.title}` : run.shortId;
	return run.title || `${subagentCopy.worker} ${run.index ?? index + 1}`;
}

export function SubagentCard({
	runs,
	references,
	pending,
	onOpen,
}: {
	runs: SubagentRunUi[];
	references?: ReadonlyMap<string, LanSubagentReference>;
	pending?: string;
	onOpen?: (reference: LanSubagentReference, title: string, trigger: HTMLButtonElement) => void;
}) {
	return (
		<div className="lan-subagent-rows">
			{runs.map((run, index) => {
				const title = subagentTitle(run, index);
				const active = isActiveSubagent(run.status === "error" ? "failed" : run.status);
				const status = subagentStatus(run.status);
				const reference = run.shortId ? references?.get(run.shortId) : undefined;
				const content = (
					<>
						<SubagentAvatar identity={run.shortId ?? run.key} status={run.status} />
						<span className="lan-subagent-title" title={title}>
							{title}
						</span>
						<span className="lan-subagent-slot">
							<span
								className="lan-subagent-cap"
								data-state={run.status}
								data-active={active || undefined}
								role="img"
								aria-label={status}
							>
								{active && (
									<span className="lan-subagent-dots" aria-hidden="true">
										<i />
										<i />
										<i />
									</span>
								)}
							</span>
						</span>
					</>
				);
				return reference && onOpen ? (
					<button
						type="button"
						key={run.key}
						className="lan-subagent-row"
						data-lan-subagent={reference.shortId}
						aria-label={`${title} · ${status}`}
						aria-busy={pending === reference.ref || undefined}
						onClick={(event) => onOpen(reference, title, event.currentTarget)}
					>
						{content}
					</button>
				) : (
					<div key={run.key} className="lan-subagent-row">
						{content}
					</div>
				);
			})}
		</div>
	);
}
