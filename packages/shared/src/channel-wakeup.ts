export function channelWakeDetails(message: unknown): { topics: string[] } | null {
	if (!message || typeof message !== "object") return null;
	const raw = message as { role?: unknown; customType?: unknown; details?: { topics?: unknown } };
	if (raw.role !== "custom" || raw.customType !== "channel-wakeup" || !Array.isArray(raw.details?.topics))
		return null;
	const topics = raw.details.topics;
	if (
		!topics.length ||
		!topics.every((topic): topic is string => typeof topic === "string" && topic.length > 0)
	)
		return null;
	return { topics: [...topics] };
}

export interface ChannelWakePause {
	reason: "stopped" | "protection" | "failed" | "unavailable";
	message?: string;
	timestamp: number;
}
