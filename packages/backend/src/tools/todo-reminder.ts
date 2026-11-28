import type { ExtensionContext, InlineExtension } from "@earendil-works/pi-coding-agent";
import { TODO_REMINDER_CUSTOM_TYPE, todosFromBranch } from "@percho/shared";
import { formatTodoList } from "./todo";

/** Restore the same authoritative TODO state as the panel, only after compaction. */
export function makeTodoReminderExtension(): InlineExtension {
	return {
		name: "todo-reminder",
		factory: (pi) => {
			let needsReminder = false;
			const restore = (_event: unknown, ctx: ExtensionContext) => {
				needsReminder = ctx.sessionManager.getBranch().some((entry) => entry.type === "compaction");
			};
			pi.on("session_start", restore);
			pi.on("session_tree", restore);
			pi.on("session_compact", () => {
				needsReminder = true;
			});
			pi.on("context", (event, ctx) => {
				if (!needsReminder) return;
				needsReminder = false;
				const todos = todosFromBranch(ctx.sessionManager.getBranch());
				if (!todos.length) return;
				return {
					messages: [
						...event.messages,
						{
							role: "custom",
							customType: TODO_REMINDER_CUSTOM_TYPE,
							content: `The conversation history was compacted. Continue working on this task list:\n${formatTodoList(todos)}`,
							display: false,
							details: { todos },
							timestamp: Date.now(),
						},
					],
				};
			});
		},
	};
}
