export interface DeleteFingerprint {
	dev: number;
	ino: number;
	ctimeMs: number;
	mtimeMs: number;
	id: string;
	archiveOperationId?: string | null;
}

export interface ChannelActor {
	sessionId: string;
	sessionName?: string;
}
export interface ChannelManageParams {
	action: "create" | "subscribe" | "unsubscribe" | "list";
	topic?: string;
	scope?: "all" | "subscribed";
	limit?: number;
	cursor?: string;
}
export interface ChannelEntry {
	topic: string;
	subscribed: boolean;
	unread: number;
}
export interface ChannelParticipantIdentity {
	sessionId: string;
	handle: string;
}
export interface ChannelManageResult {
	self: ChannelParticipantIdentity | null;
	channels: ChannelEntry[];
	nextCursor?: string;
}
export interface ChannelSnapshotEntry {
	topic: string;
	unread: number;
}
export interface ChannelNotificationSnapshotEntry extends ChannelSnapshotEntry {
	epoch: number;
	upper: string;
}
export interface ChannelNotificationMember {
	topic: string;
	epoch: number;
}
export interface ChannelCommittedPost {
	projectRoot: string;
	message: Pick<ChannelMessage, "id" | "topic" | "sender">;
	recipients: { sessionId: string; epoch: number }[];
}
export interface ChannelMessage {
	id: string;
	topic: string;
	sender: string;
	authorKind: "session" | "human";
	handle: string | null;
	name: string;
	at: string;
	body: string;
}
export interface ChannelReadParams {
	topic: string;
	mode?: "unread" | "recent" | "start";
	cursor?: string;
	limit?: number;
}
export interface ChannelReadResult {
	mode: "unread" | "recent" | "start";
	self: ChannelParticipantIdentity | null;
	legacyReceiptReplay?: boolean;
	projectionVersion?: 2;
	messages: (
		| (ChannelMessage & { isSelf: boolean; bodyOmitted?: never })
		| (Omit<ChannelMessage, "body" | "name"> & {
				isSelf: true;
				bodyOmitted: true;
				status: "sent";
				body?: never;
		  })
	)[];
	direction: "older" | "newer";
	upper: string;
	count: number;
	stopReason: "end" | "limit" | "budget";
	hasMore: boolean;
	nextCursor?: string;
	unread: number;
}
export type ChannelMaintenanceOutcome = "archived" | "active" | "deleted-traces-pending" | "deleted";

export interface ChannelFence {
	sessionId: string;
	opId: string;
	kind: "archive" | "delete";
	source: string;
	state: "archive" | "delete" | "archived" | "deleted-traces-pending" | "deleted";
}
