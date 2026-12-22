import type { EnvironmentRef } from "./environment";
import type { EnvironmentMethod } from "./ipc";
import { CHANNEL_TABLE, SUBSCRIPTION_TABLE } from "./ipc-channels";

/** Control messages only. Business method identities and payloads remain in ipc-channels.ts. */
export const REMOTE_PROTOCOL_VERSION = 3;
export const REMOTE_OUTCOME_UNKNOWN = "[PERCHO_REMOTE_OUTCOME_UNKNOWN]";
export const REMOTE_ROUTE_OFFLINE = "[PERCHO_REMOTE_ROUTE_OFFLINE]";
export const REMOTE_ROUTE_CHANGED = "[PERCHO_REMOTE_ROUTE_CHANGED]";
export const REMOTE_METHOD_UNSUPPORTED = "[PERCHO_REMOTE_METHOD_UNSUPPORTED]";
export const EXECUTION_EVENT_CONTRACT_VERSION = 9;
export const OPTIONAL_EXECUTION_METHODS = [
	"getSessionNavigation",
	"listProjectDirectories",
	"setSessionGoal",
] as const;
export function executionContract() {
	return {
		eventContract: EXECUTION_EVENT_CONTRACT_VERSION,
		methods: Object.entries(CHANNEL_TABLE)
			.filter(([, definition]) => definition.scope === "environment")
			.map(([method]) => method),
		subscriptions: Object.entries(SUBSCRIPTION_TABLE)
			.filter(([, definition]) => definition.scope === "environment")
			.map(([method]) => method),
	};
}
export interface RuntimeInfo {
	sdkVersion: string;
	eventContract: number;
	methods: string[];
	subscriptions: string[];
	protocol: number;
	runtimeVersion: string;
	releaseId?: string;
	environmentId: string;
	instanceId: string;
	canonicalAgentDir: string;
	uid: number;
	pid: number;
	startedAt: number;
}
export type RuntimeRequest =
	| { type: "inspect"; id: string }
	| { type: "attach"; id: string; protocol: number; clientTag: string }
	| {
			type: "invoke";
			id: string;
			instanceId: string;
			epoch: number;
			method: EnvironmentMethod;
			args?: unknown;
			mutationSeq?: number;
	  }
	| { type: "receipt"; id: string; instanceId: string; epoch: number; operation: MutationReference }
	| { type: "pong"; instanceId: string; epoch: number; nonce: string }
	| { type: "stop"; id: string; instanceId: string; epoch: number };
export type RuntimeFrame =
	| { type: "result"; id: string; result?: unknown; error?: string; code?: string }
	| { type: "event"; method: string; payload: unknown }
	| { type: "ping"; nonce: string; instanceId: string; epoch: number };
export interface RuntimeAttachment {
	info: RuntimeInfo;
	epoch: number;
}

export interface SshAliasDiscovery {
	aliases: string[];
	/** Unreadable/unsupported includes or discovery limits; manual entry remains available. */
	incomplete: boolean;
}

export interface SshPreflight {
	alias: string;
	target: { hostname: string; user: string; port: string };
	uid: number;
	home: string;
	node: string;
	nodeVersion: string;
	platform: string;
	arch: string;
	glibc: string;
	/** Read-only acquisition of an existing owner lock proved it was released at probe time. */
	ownerReleased?: boolean;
	commands: Record<string, boolean>;
	installed: boolean;
	installedReleaseId?: string;
	agentDir?: string;
	environmentId?: string;
	agentDataExists?: boolean;
	serviceState?: "running" | "stopped" | "unreachable";
	service?: RuntimeInfo & { controller?: { clientTag: string } | null };
}
/**
 * A live runtime holds the owner lock for its whole lifetime, so an unreachable socket whose lock was
 * released is only a leftover file from an unclean exit; it must not block installing or starting.
 */
export function isRemoteServiceStopped(probe: Pick<SshPreflight, "serviceState" | "ownerReleased">): boolean {
	return (
		probe.serviceState === "stopped" || (probe.serviceState === "unreachable" && probe.ownerReleased === true)
	);
}
/** Desktop-owned saved records; a bookmark is not an executable environment. */
export interface RemoteConnectionBinding {
	environmentId: string;
	uid: number;
	canonicalAgentDir: string;
	node?: string;
	releaseId?: string;
	target?: SshPreflight["target"];
}
export interface RemoteConnectionRecord {
	connectionId: string;
	alias: string;
	revision: number;
	/** Absent on older records; defaults to true. Does not control in-process reconnects. */
	startupAutoConnect?: boolean;
	binding?: RemoteConnectionBinding;
}
export interface RemoteCatalogSnapshot {
	epoch: string;
	revision: number;
	records: RemoteConnectionRecord[];
	lastSuccessfulConnectionId: string | null;
	error?: string;
	errorKind?: "corrupted" | "invalid" | "version" | "io";
	resetToken?: string;
}
export interface RemoteControlContext {
	epoch: string;
	generation: number;
}
export interface RemoteRecordCommand extends RemoteControlContext {
	connectionId: string;
}
export interface RemoteAddCommand extends RemoteControlContext {
	alias: string;
	catalogRevision: number;
}
export interface RemoteRemoveCommand extends RemoteRecordCommand {
	recordRevision: number;
}
/** A saved-record edit, independent of the live connection generation. */
export interface RemoteStartupAutoConnectCommand {
	epoch: string;
	connectionId: string;
	recordRevision: number;
	startupAutoConnect: boolean;
}
export interface RemoteTokenCommand extends RemoteRecordCommand {
	token: string;
}
/** Local desktop delivery metadata, not part of the remote service protocol. */
export interface RemoteEventBoundary {
	epoch: string;
	generation: number;
}
export type RemoteConnectionPhase =
	| "preparingNode"
	| "downloadingNode"
	| "uploadingNode"
	| "installingNode"
	| "checkingVersion"
	| "preparing"
	| "downloading"
	| "stoppingService"
	| "uploading"
	| "installing"
	| "starting"
	| "attaching"
	| "cancelling";
export interface RemoteConnectionFailure {
	error: string;
	errorKind?: RemoteConnectionStatus["errorKind"];
	failedPhase?: RemoteConnectionPhase;
	runtimeUpdate?: { fromReleaseId?: string; toReleaseId: string };
	stopUnconfirmed?: boolean;
}
export interface RemoteConnectionStatus {
	revision: number;
	/** Full desktop snapshot, keyed by saved connection ID. Per-connection entries omit this field. */
	connections?: Readonly<Record<string, RemoteConnectionStatus>>;
	/** Absent only in initial renderer/legacy test snapshots; main always supplies these. */
	epoch?: string;
	generation?: number;
	connectionId?: string;
	phase?: RemoteConnectionPhase;
	failedPhase?: RemoteConnectionPhase;
	runtimeUpdate?: { fromReleaseId?: string; toReleaseId: string };
	/** In-process diagnostics, retained per saved connection across target switches. */
	failures?: Record<string, RemoteConnectionFailure>;
	targetConfirmation?: { token: string; target: SshPreflight["target"] };
	stopUnconfirmed?: boolean;
	cancelledUncertain?: boolean;
	operationsTruncated?: boolean;
	state: "disconnected" | "checking" | "connecting" | "stopping" | "reconnecting" | "connected" | "error";
	preflight?: SshPreflight;
	/** Read-only detection confirmed the target but found no usable Node. */
	nodePreparationNeeded?: boolean;
	detectedTarget?: SshPreflight["target"];
	detectedPlatform?: Pick<SshPreflight, "platform" | "arch" | "glibc">;
	installation?: { token: string; releaseId: string; bytes: number; directory: string };
	errorKind?:
		| "network"
		| "authentication"
		| "hostKey"
		| "identity"
		| "incompatible"
		| "newerRuntime"
		| "notInstalled"
		| "busy"
		| "requirements"
		| "other";
	retryAt?: number;
	serviceStopped?: boolean;
	instanceId?: string;
	alias?: string;
	environment?: Extract<EnvironmentRef, { kind: "ssh" }>;
	error?: string;
	operations?: UncertainRemoteOperation[];
}

/** Main-process attachment identity observed in renderer connection status. */
export interface RemoteConnectionBoundary {
	epoch: string;
	generation: number;
}

export interface MutationReference {
	instanceId: string;
	epoch: number;
	sequence: number;
}
export type MutationReceipt =
	| { state: "pending" }
	| { state: "succeeded"; result?: unknown; resultOmitted?: true }
	| { state: "failed" | "rejected"; error: string }
	| { state: "expired" | "unknown" };
export interface UncertainRemoteOperation {
	environment: EnvironmentRef;
	id: string;
	operation: MutationReference;
	createdAt: number;
	receipt?: MutationReceipt;
	/** Present while this operation vetoes automatic close of the session and cannot be dismissed. */
	gcSessionId?: string;
}

/** A pending confirmation reserves the same slot as a running transport operation. */
export function isRemoteConnectionBusy(status: RemoteConnectionStatus): boolean {
	return (
		["checking", "connecting", "reconnecting", "stopping"].includes(status.state) ||
		!!status.installation ||
		!!status.targetConfirmation ||
		!!status.phase
	);
}

export interface RemoteAuthGuide {
	sshCommand: string;
	authCommand: string;
	agentDir: string;
}
