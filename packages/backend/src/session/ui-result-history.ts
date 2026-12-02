import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import {
	isReferenceImage,
	type SessionImageMessage,
	type SessionMessage,
	type SessionSubagentMessage,
	uiResultEntries,
} from "@percho/shared";

type Display = { position: number; order: number; message: SessionImageMessage | SessionSubagentMessage };

/** Add UI-only results to their original assistant projection, never to SDK messages. */
export function projectUiResults(
	messages: SessionMessage[],
	branch: readonly SessionEntry[],
	ownerSessionId?: string,
): SessionMessage[] {
	const records = uiResultEntries(branch);
	if (!records.length && !messages.some((m) => m.role === "image" || m.role === "subagent")) return messages;
	const sources = new Map<
		string,
		{
			calls: Map<string, number>;
			bodyIndex: number;
			charts: typeof records;
			displays: Display[];
		}
	>();
	const directResults = new Map<string, { source: string; call: string }>();
	let current = "";
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		if (entry.message.role === "assistant") {
			current = entry.id;
			const content = entry.message.content;
			if (!Array.isArray(content)) continue;
			sources.set(current, {
				calls: new Map(content.flatMap((b, i) => (b?.type === "toolCall" ? [[b.id, i] as const] : []))),
				bodyIndex: content.findIndex(
					(b) => b?.type === "text" && typeof b.text === "string" && b.text.trim().length > 0,
				),
				charts: [],
				displays: [],
			});
		} else if (
			entry.message.role === "toolResult" &&
			sources.get(current)?.calls.has(entry.message.toolCallId)
		) {
			directResults.set(entry.id, { source: current, call: entry.message.toolCallId });
		}
	}
	const identity = (entry: string, suffix: string) =>
		`entry:${ownerSessionId ? `${encodeURIComponent(ownerSessionId)}:` : ""}${entry}:ui:${suffix}`;
	for (const record of records) {
		const { entryId, data } = record;
		const source = sources.get(data.sourceEntryId);
		if (!source || data.payload.kind === "todo") continue;
		if (data.payload.kind === "chart") {
			source.charts.push(record);
			continue;
		}
		const message: Display["message"] =
			data.payload.kind === "image"
				? {
						role: "image",
						entryId,
						historyId: identity(entryId, "image"),
						...(ownerSessionId ? { ownerSessionId } : {}),
						images: data.payload.images.map((image) =>
							isReferenceImage(image) && ownerSessionId ? { ...image, ownerSessionId } : image,
						),
						paths: data.payload.paths,
						timestamp: data.timestamp,
					}
				: {
						role: "subagent",
						runs: data.payload.runs,
						timestamp: data.timestamp,
					};
		source.displays.push({
			position: source.calls.get(data.rootToolCallId) ?? 0,
			order: data.order,
			message,
		});
	}
	const last = new Map<string, number>();
	messages.forEach((m, i) => {
		if (m.role === "assistant" && m.entryId) last.set(m.entryId, i);
	});
	const moved = new Set<SessionMessage>();
	for (const message of messages) {
		if ((message.role !== "image" && message.role !== "subagent") || !message.entryId) continue;
		const direct = directResults.get(message.entryId);
		const source = direct && sources.get(direct.source);
		if (!direct || !source || !last.has(direct.source)) continue;
		if (
			records.some(
				(record) =>
					record.data.sourceEntryId === direct.source &&
					record.data.toolCallId === direct.call &&
					record.data.payload.kind === "subagent",
			)
		) {
			moved.add(message);
			continue;
		}
		source.displays.push({ position: source.calls.get(direct.call) ?? 0, order: 0, message });
		moved.add(message);
	}
	const sides = new Map<string, { before: SessionMessage[]; after: SessionMessage[] }>();
	for (const [id, source] of sources) {
		source.charts.sort((a, b) => a.data.order - b.data.order);
		source.displays.sort((a, b) => a.position - b.position || a.order - b.order);
		const side = (before: boolean): SessionMessage[] => {
			const displays = source.displays.filter(
				(d) => (source.bodyIndex < 0 || d.position < source.bodyIndex) === before,
			);
			const runs = displays.flatMap((d) => (d.message.role === "subagent" ? d.message.runs : []));
			const result: SessionMessage[] = [];
			if (runs.length)
				result.push({
					role: "subagent",
					entryId: id,
					historyId: identity(id, `subagents:${before ? "before" : "after"}`),
					runs,
					timestamp: Math.max(
						...displays.filter((d) => d.message.role === "subagent").map((d) => d.message.timestamp),
					),
				});
			result.push(...displays.flatMap((d) => (d.message.role === "image" ? [d.message] : [])));
			return result;
		};
		sides.set(id, { before: side(true), after: side(false) });
	}
	const result: SessionMessage[] = [];
	for (const [index, original] of messages.entries()) {
		if (moved.has(original)) continue;
		if (original.role !== "assistant" || !original.entryId) {
			result.push(original);
			continue;
		}
		const source = sources.get(original.entryId);
		const display = sides.get(original.entryId);
		if (!source || !display) {
			result.push(original);
			continue;
		}
		const tools = original.tools.flatMap((tool) => [
			tool,
			...source.charts.flatMap(({ data }) =>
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
		if (original.text.trim() && display.before.length) {
			result.push({
				...original,
				text: "",
				sourceText: undefined,
				stopReason: undefined,
				errorMessage: undefined,
				errorOmitted: undefined,
				historyId: `${original.historyId}:meta`,
				tools,
			});
			result.push(...display.before);
			result.push({ ...original, thinking: "", tools: [], generation: null });
		} else result.push({ ...original, tools });
		if (last.get(original.entryId) === index) {
			if (source.bodyIndex < 0) result.push(...display.before);
			result.push(...display.after);
		}
	}
	return result;
}
