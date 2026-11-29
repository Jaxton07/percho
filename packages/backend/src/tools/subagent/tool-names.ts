import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { isSubagentToolName } from "@percho/shared";
import type { SubagentDefinition } from "./agents";

const OPTIONAL_CHILD_TOOLS = new Set([
	"channel_manage",
	"channel_post",
	"channel_read",
	"show_image",
	"show_chart",
]);

/** The current runner and its capability description share the same management-family exclusion. */
export function subagentToolNames(names: readonly string[]): string[] {
	return names.filter((name) => !isSubagentToolName(name));
}

export function subagentLoadout(parent: AgentSession | undefined, agent: SubagentDefinition) {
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
			"Subagent management excluded",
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
