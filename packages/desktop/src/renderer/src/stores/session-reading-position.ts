import type { ChatRow } from "@percho/shared";

export interface ReadingAnchor {
	key: string;
	kind: ChatRow["kind"];
	top: number;
	entryId?: string;
	turn?: { entryId?: string; timestamp: number };
	/** Live text can be reprojected under a different ID on reconnect. */
	live?: { kind: "user" | "assistant"; length: number; fingerprint: number };
}

export interface ReadingPosition {
	generation: string | number | undefined;
	anchors: ReadingAnchor[];
}

// Independent of the loaded transcript: automatic unloading releases the UI tree,
// not the small bookmark for this desktop run. No bookmark means follow the tail.
export const sessionReadingPositions = new Map<string, ReadingPosition>();

// Only an explicit send in the visible composer expresses this scroll intent.
// A user row received in a baseline, via LAN, or via automatic delivery does not.
const sendListeners = new Set<(sessionId: string) => void>();
export function onConversationSend(listener: (sessionId: string) => void): () => void {
	sendListeners.add(listener);
	return () => sendListeners.delete(listener);
}
export function notifyConversationSend(sessionId: string): void {
	for (const listener of sendListeners) listener(sessionId);
}
