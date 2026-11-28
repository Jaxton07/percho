import { isSubagentToolName } from "@percho/shared";

/** The current runner and its capability description share the same management-family exclusion. */
export function subagentToolNames(names: readonly string[]): string[] {
	return names.filter((name) => !isSubagentToolName(name));
}
