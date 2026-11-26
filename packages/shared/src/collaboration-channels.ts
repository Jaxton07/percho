export interface ChannelHumanPostRequest extends ChannelTarget {
	requestId: string;
	body: string;
}

export interface ChannelHumanPostLookup extends ChannelTarget {
	requestId: string;
}

export interface ChannelHumanPostResult extends ChannelTarget {
	requestId: string;
	message: ChannelObservedMessage;
}

export type ChannelHumanPostRejectionCode =
	| "directory_unavailable"
	| "directory_changed"
	| "not_directory"
	| "watch_disabled"
	| "trust_required"
	| "trust_revoked"
	| "no_subscribers"
	| "invalid_message";

export type ChannelHumanPostOutcome =
	| ChannelHumanPostResult
	| (ChannelHumanPostLookup & {
			rejected: true;
			reason: ChannelHumanPostRejectionCode;
	  });

/** A missing receipt does not rule out an in-flight post. */
export interface ChannelHumanPostConfirmation extends ChannelTarget {
	requestId: string;
	message: ChannelObservedMessage | null;
}

export interface ChannelDataChange {
	databaseId: string | null;
	projectRoot?: string;
	topic?: string;
	kind: "messages" | "directory" | "availability";
}

/** Channel identities are local to one execution backend; the renderer adds its environment reference. */
export interface ChannelTarget {
	databaseId: string;
	projectRoot: string;
	topic: string;
}

export interface ChannelDirectoryEntry extends ChannelTarget {
	subscriberCount: number;
	archived: boolean;
	lastMessageAt: string | null;
}

export interface ChannelDirectoryQuery {
	filter?: "active" | "archived" | "all";
	cursor?: string;
	limit?: number;
}

export interface ChannelDirectoryPage {
	databaseId: string | null;
	channels: ChannelDirectoryEntry[];
	nextCursor?: string;
}

export interface ChannelObservedMessage {
	id: string;
	topic: string;
	sender: string;
	authorKind: "session" | "human";
	handle: string | null;
	name: string;
	at: string;
	body: string;
}

export interface ChannelHistoryRequest extends ChannelTarget {
	cursor?: string;
	limit?: number;
	/** Last range endpoint actually covered by a completed query, never a send acknowledgement. */
	after?: string;
}

export interface ChannelHistoryPage extends ChannelTarget {
	subscriberCount: number;
	archived: boolean;
	messages: ChannelObservedMessage[];
	upper: string;
	coveredThrough: string;
	hasMore: boolean;
	nextCursor?: string;
	direction: "older" | "newer";
}
