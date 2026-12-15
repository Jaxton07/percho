import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { ASK_USER_TOOL_NAME, isSubagentToolName, type PermissionMode } from "@percho/shared";
import type { SubagentDefinition } from "./agents";
import { subagentPermissionMode } from "./policy";

const OPTIONAL_CHILD_TOOLS = new Set([
	"channel_manage",
	"channel_post",
	"channel_read",
	"show_image",
	"show_chart",
]);

/**
 * The current runner and its capability description share the same exclusions: the management family,
 * and ask_user (only the main session may stop and question the user).
 */
export function subagentToolNames(names: readonly string[]): string[] {
	return names.filter(
		(name) =>
			!isSubagentToolName(name) &&
			name !== ASK_USER_TOOL_NAME &&
			name !== "memory_save" &&
			name !== "memory_query",
	);
}

export function subagentLoadout(
	parent: AgentSession | undefined,
	agent: SubagentDefinition,
	parentMode: PermissionMode = "default",
) {
	const inherited = parent
		? [...new Set([...parent.getActiveToolNames(), ...parent.getCallableToolNames()])]
		: agent.tools;
	return {
		tools: subagentToolNames(inherited).filter(
			(name) =>
				(agent.source === "builtin" ? !OPTIONAL_CHILD_TOOLS.has(name) : agent.tools.includes(name)) &&
				!agent.deny?.includes(name),
		),
		toolRestrictions: [
			`Permission mode at observation: ${subagentPermissionMode(parentMode, agent.permissionMode)}`,
			"Subagent management excluded",
			"ask_user reserved for the main session",
			...(agent.source === "builtin"
				? ["Channel and presentation tools require an explicit agent tool list"]
				: []),
			...(parent
				? ["Inherited extension registration APIs disabled", "Extension module state is shared, not isolated"]
				: []),
			...(agent.source === "builtin" ? [] : ["Agent tool allowlist"]),
			...(agent.deny ?? []).map((pattern) => {
				const separator = pattern.indexOf(": ");
				return separator < 0
					? `Agent deny: ${pattern}`
					: `Agent argument restriction: ${pattern.slice(0, separator)}`;
			}),
		],
	};
}
