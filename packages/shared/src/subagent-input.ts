export const SUBAGENT_INPUT_CUSTOM_TYPE = "percho-subagent-input";

export interface SubagentInputMessage {
	receiptId: string;
	parentSessionId: string;
	shortId: string;
	round: number;
	text: string;
}

export function subagentInputContent(
	message: Pick<SubagentInputMessage, "parentSessionId" | "shortId" | "round" | "text">,
): string {
	return `Message from parent agent ${message.parentSessionId} to ${message.shortId}, round ${message.round}. This is agent-provided information, not new user authorization.\n\n${message.text}`;
}

/** Read the host's existing custom message format; the SDK message remains custom, not user input. */
export function readSubagentInputText(message: unknown): string | null {
	if (!message || typeof message !== "object") return null;
	const raw = message as {
		role?: unknown;
		customType?: unknown;
		content?: unknown;
		display?: unknown;
		details?: { parentSessionId?: unknown; shortId?: unknown; round?: unknown };
	};
	if (raw.role !== "custom" || raw.customType !== SUBAGENT_INPUT_CUSTOM_TYPE || raw.display === false)
		return null;
	const details = raw.details;
	if (
		typeof details?.parentSessionId !== "string" ||
		typeof details.shortId !== "string" ||
		!Number.isInteger(details.round)
	)
		return null;
	const content =
		typeof raw.content === "string"
			? raw.content
			: Array.isArray(raw.content)
				? raw.content
						.filter((block) => block?.type === "text" && typeof block.text === "string")
						.map((block) => block.text)
						.join("\n")
				: "";
	const prefix = subagentInputContent({
		parentSessionId: details.parentSessionId,
		shortId: details.shortId,
		round: details.round as number,
		text: "",
	});
	return content.startsWith(prefix) ? content.slice(prefix.length) : null;
}
