import type { AgentSession } from "@earendil-works/pi-coding-agent";
import { isSubagentToolName } from "@percho/shared";
import type { SubagentDefinition } from "./agents";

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
			(name) => (agent.source === "builtin" || agent.tools.includes(name)) && !agent.deny?.includes(name),
		),
		toolRestrictions: [
			"Subagent management excluded",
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
