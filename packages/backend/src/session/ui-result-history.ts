import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { isReferenceImage, type SessionMessage, uiResultEntries } from "@percho/shared";

/** Add UI-only records to their original assistant projection, never to SDK messages. */
export function projectUiResults(
	messages: SessionMessage[],
	branch: readonly SessionEntry[],
	ownerSessionId?: string,
): SessionMessage[] {
	const records = uiResultEntries(branch);
	if (!records.length) return messages;
	const bySource = new Map<string, typeof records>();
	const callOrder = new Map<string, Map<string, number>>();
	for (const entry of branch) {
		if (entry.type !== "message" || entry.message.role !== "assistant") continue;
		callOrder.set(
			entry.id,
			new Map(
				entry.message.content.flatMap((block, index) =>
					block.type === "toolCall" ? [[block.id, index] as const] : [],
				),
			),
		);
	}
	for (const record of records) {
		if (record.data.payload.kind === "todo") continue;
		const group = bySource.get(record.data.sourceEntryId) ?? [];
		group.push(record);
		bySource.set(record.data.sourceEntryId, group);
	}
	for (const [source, group] of bySource) {
		const order = callOrder.get(source);
		group.sort(
			(a, b) =>
				(order?.get(a.data.rootToolCallId) ?? 0) - (order?.get(b.data.rootToolCallId) ?? 0) ||
				a.data.order - b.data.order,
		);
	}
	// Only move direct results in rounds that also contain persisted nested images.
	const directResults = new Map<string, { source: string; call: string }>();
	let source = "";
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") source = entry.id;
		else if (
			entry.message.role === "toolResult" &&
			callOrder.get(source)?.has(entry.message.toolCallId) &&
			bySource.get(source)?.some((record) => record.data.payload.kind === "image")
		) {
			directResults.set(entry.id, { source, call: entry.message.toolCallId });
		}
	}
	const directBySource = new Map<string, Array<{ message: SessionMessage; call: string }>>();
	for (const message of messages) {
		const direct =
			message.role === "image" && message.entryId ? directResults.get(message.entryId) : undefined;
		if (!direct) continue;
		const group = directBySource.get(direct.source) ?? [];
		group.push({ message, call: direct.call });
		directBySource.set(direct.source, group);
	}
	const last = new Map<string, number>();
	messages.forEach((message, index) => {
		if (message.entryId && message.role === "assistant") last.set(message.entryId, index);
	});
	const result: SessionMessage[] = [];
	const identity = (entry: string, suffix: string) =>
		`entry:${ownerSessionId ? `${encodeURIComponent(ownerSessionId)}:` : ""}${entry}:ui:${suffix}`;
	for (const [index, message] of messages.entries()) {
		const direct =
			message.role === "image" && message.entryId ? directResults.get(message.entryId) : undefined;
		if (direct && last.has(direct.source)) continue;
		const group = message.entryId ? bySource.get(message.entryId) : undefined;
		if (message.role === "assistant" && group) {
			const tools = message.tools.flatMap((tool) => [
				tool,
				...group.flatMap(({ data }) =>
					data.rootToolCallId === tool.id && data.payload.kind === "chart"
						? [
								{
									id: data.toolCallId,
									name: "show_chart",
									args: "{}",
									output: "",
									isError: false,
									endedAt: data.timestamp,
									chart: data.payload.chart,
								},
							]
						: [],
				),
			]);
			result.push({ ...message, tools });
		} else result.push(message);
		if (!group || !message.entryId || last.get(message.entryId) !== index) continue;
		const runs = group.flatMap(({ data }) => (data.payload.kind === "subagent" ? data.payload.runs : []));
		if (runs.length)
			result.push({
				role: "subagent",
				entryId: message.entryId,
				historyId: identity(message.entryId, "subagents"),
				runs,
				timestamp: Math.max(
					...group.filter((r) => r.data.payload.kind === "subagent").map((r) => r.data.timestamp),
				),
			});
		const images: Array<{ call: string; order: number; message: SessionMessage }> = (
			directBySource.get(message.entryId) ?? []
		).map((direct) => ({ ...direct, order: 0 }));
		for (const { entryId, data } of group) {
			if (data.payload.kind !== "image") continue;
			images.push({
				call: data.rootToolCallId,
				order: data.order,
				message: {
					role: "image",
					entryId,
					historyId: identity(entryId, "image"),
					...(ownerSessionId ? { ownerSessionId } : {}),
					images: data.payload.images.map((image) =>
						isReferenceImage(image) && ownerSessionId ? { ...image, ownerSessionId } : image,
					),
					paths: data.payload.paths,
					timestamp: data.timestamp,
				},
			});
		}
		const order = callOrder.get(message.entryId);
		images.sort((a, b) => (order?.get(a.call) ?? 0) - (order?.get(b.call) ?? 0) || a.order - b.order);
		result.push(...images.map((image) => image.message));
	}
	return result;
}
