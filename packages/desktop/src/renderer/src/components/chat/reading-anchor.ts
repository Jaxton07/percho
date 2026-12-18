import type { ChatRow, UIMessage } from "@percho/shared";
import type { ReadingAnchor } from "../../stores/session-reading-position";
import type { RowPositions } from "./row-positions";

export interface ReadingProjection {
	rows: readonly ChatRow[];
	positions: RowPositions;
	messagesById: ReadonlyMap<string, UIMessage>;
}

function rowSource(row: ChatRow, messagesById: ReadingProjection["messagesById"]): UIMessage | undefined {
	if (row.kind === "message") return row.message;
	if (row.kind === "metaGroup") {
		for (const { sourceId } of row.items) {
			const message = sourceId && messagesById.get(sourceId);
			if (message) return message;
		}
	}
	if (row.kind === "turnDiff") {
		const id = row.timing?.turnId ?? row.changes?.turnId;
		if (id) return messagesById.get(id);
	}
}

function fingerprint(text: string, length: number): number {
	let hash = 2166136261;
	// Sample through the known prefix without retaining any message text.
	for (let i = 0, step = Math.max(1, Math.floor(length / 192)); i < length; i += step)
		hash = Math.imul(hash ^ text.charCodeAt(i), 16777619);
	return hash;
}

function readingAnchor(projection: ReadingProjection, index: number, top: number): ReadingAnchor | undefined {
	const { rows, messagesById } = projection;
	const row = rows[index];
	if (!row) return;
	const source = rowSource(row, messagesById);
	const entryId = source && "entryId" in source ? source.entryId : undefined;
	let turn: ReadingAnchor["turn"];
	for (let i = index; i >= 0; i--) {
		const candidate = rows[i];
		if (candidate?.kind !== "message" || candidate.message.kind !== "user") continue;
		const { entryId, timestamp, pending } = candidate.message;
		if (!pending && Number.isFinite(timestamp)) turn = { entryId, timestamp };
		break;
	}
	let live: ReadingAnchor["live"];
	if (
		!entryId &&
		turn &&
		row.kind === "message" &&
		(source?.kind === "user" || source?.kind === "assistant")
	) {
		const length = source.text.length;
		if (length > 0 || source.kind === "user")
			live = { kind: source.kind, length, fingerprint: fingerprint(source.text, length) };
	}
	return { key: row.key, kind: row.kind, top, entryId, turn, live };
}

export function captureReadingAnchors(
	content: HTMLElement,
	scroll: HTMLElement,
	projection: ReadingProjection,
): ReadingAnchor[] {
	const viewport = scroll.getBoundingClientRect();
	const anchors: ReadingAnchor[] = [];
	for (const wrapper of content.querySelectorAll<HTMLElement>(":scope > [data-chat-row-key]")) {
		const box = wrapper.firstElementChild?.getBoundingClientRect();
		if (!box || box.height <= 0 || box.bottom <= viewport.top || box.top >= viewport.bottom) continue;
		const index = projection.positions.indexOfKey(wrapper.dataset.chatRowKey ?? "");
		const anchor = readingAnchor(projection, index, box.top - viewport.top);
		if (anchor) anchors.push(anchor);
		if (anchors.length === 2) break;
	}
	return anchors;
}

/** A scroll can leave the mounted window just before the user switches tabs. */
export function estimateReadingAnchor(projection: ReadingProjection, top: number): ReadingAnchor | undefined {
	const index = projection.positions.indexAt(top);
	return readingAnchor(projection, index, projection.positions.offsetOf(index) - top);
}

/** A source entry can produce several visible rows. Prefer the exact projection key;
 * accept an alternate projection only if it identifies one row unambiguously. */
export function resolveReadingAnchor(
	anchor: ReadingAnchor,
	projection: ReadingProjection,
	sameGeneration: boolean,
): string | undefined {
	const { rows, messagesById, positions } = projection;
	const exact = rows[positions.indexOfKey(anchor.key)];
	if (sameGeneration && exact) return exact.key;
	if (exact?.kind === "message" && exact.key.startsWith("entry:")) return exact.key;
	if (anchor.entryId) {
		const sources = new Set<string>();
		for (const message of messagesById.values())
			if ("entryId" in message && message.entryId === anchor.entryId) sources.add(message.id);
		if (!sources.size) return;
		const matches = rows.filter((row) => {
			if (row.kind !== anchor.kind) return false;
			switch (row.kind) {
				case "message":
					return sources.has(row.message.id);
				case "metaGroup":
					return row.items.some((item) => item.sourceId && sources.has(item.sourceId));
				case "turnDiff":
					return sources.has(row.timing?.turnId ?? row.changes?.turnId ?? "");
				default:
					return false;
			}
		});
		return (
			matches.find((row) => row.key === anchor.key)?.key ??
			(matches.length === 1 ? matches[0]?.key : undefined)
		);
	}
	const { live, turn } = anchor;
	if (!live || !turn) return;
	let inTurn = false;
	let match: string | undefined;
	for (const row of rows) {
		if (row.kind !== "message") continue;
		const message = row.message;
		if (message.kind === "user")
			inTurn = turn.entryId ? message.entryId === turn.entryId : message.timestamp === turn.timestamp;
		if (!inTurn || message.kind !== live.kind || message.text.length < live.length) continue;
		if (fingerprint(message.text, live.length) !== live.fingerprint) continue;
		if (match) return undefined;
		match = row.key;
	}
	return match;
}
