/** Preserve LAN redaction for saved calls to the retired reader, including nested codemode output. */
export function hasSavedResultRead(toolName: string | undefined, details: unknown): boolean {
	if (toolName === "tool_result_read") return true;
	if (toolName !== "codemode" || !details || typeof details !== "object") return false;
	const calls = (details as { calls?: unknown }).calls;
	return (
		Array.isArray(calls) &&
		calls.some((call) => call && typeof call === "object" && call.name === "tool_result_read")
	);
}
