import type { TodoItem } from "@percho/shared";
import { useLanStore } from "../store";
import { GoalPanel } from "./GoalPanel";
import { TodoPanel } from "./TodoPanel";
import "./chat-progress.css";

export function ChatProgress({
	sessionId,
	todos,
	active,
	inspectChild = false,
}: {
	sessionId: string;
	todos: TodoItem[];
	active: boolean;
	inspectChild?: boolean;
}) {
	const goal = useLanStore((state) =>
		inspectChild
			? undefined
			: state.views[sessionId]
				? state.views[sessionId].goal
				: state.historyGoals[sessionId],
	);
	const progressId = inspectChild ? `inspection:${sessionId}` : sessionId;
	const todoOpen = useLanStore((state) => state.progressOpen[progressId]?.todo ?? false);
	const goalOpen = useLanStore((state) => state.progressOpen[progressId]?.goal ?? false);
	const toggle = useLanStore((state) => state.toggleProgress);
	if (!goal && !todos.length) return null;
	return (
		<div className="lan-progress-stack">
			{goal && (
				<GoalPanel
					key={goal.id}
					sessionId={sessionId}
					goal={goal}
					open={goalOpen}
					toggle={() => toggle(progressId, "goal")}
				/>
			)}
			{todos.length > 0 && (
				<TodoPanel todos={todos} active={active} open={todoOpen} toggle={() => toggle(progressId, "todo")} />
			)}
		</div>
	);
}
