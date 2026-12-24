import { createHmac, randomBytes } from "node:crypto";
import { constants, lstatSync, statSync } from "node:fs";
import { open } from "node:fs/promises";
import {
	emptyTranscript,
	isActiveSubagent,
	LAN_IMAGE_PLACEHOLDER,
	type LanSubagentInspection,
	type LanSubagentReference,
	messagesToUIMessages,
	type SessionMeta,
	type SessionTranscriptState,
	type SubagentRunData,
	todosFromBranch,
	type UIMessage,
	type UIToolCall,
	UiResultProjection,
} from "@percho/shared";
import { readSessionBranchFromContent, toBranchSessionMessages } from "../session/messages";
import type { RunningSessionSource } from "../session/read-only-view";
import { readSessionIdentitySync } from "../session/session-header";
import { canonicalSubagentFile } from "../storage/path-policy";
import { sanitizeSessionMessage } from "./sanitize";

export interface LanSubagentBackendSource {
	list(parent: SessionMeta): Promise<LanSubagentReference[]>;
	inspect(
		parent: SessionMeta,
		reference: LanSubagentReference,
		previous?: string,
	): Promise<InspectionSample | null>;
}

export interface InspectionSample {
	/** Server only; the stream sends the projection, not the underlying source version. */
	version: string;
	inspection?: LanSubagentInspection;
	stillOwned(): boolean;
	active: boolean;
}

type LiveChild = {
	parentSessionId?: string;
	source: RunningSessionSource;
	sequence: number;
	snapshot: () => SessionTranscriptState;
};

const TAIL = 100;
const SHORT_ID = /^A[1-9][0-9]{0,11}$/;

function fingerprint(file: string) {
	const stat = lstatSync(file, { bigint: true });
	if (!stat.isFile()) throw new Error("Session source is unavailable");
	return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
}

async function readVerifiedBranch(file: string, identity: { dev: bigint; ino: bigint }) {
	const source = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW);
	try {
		const stat = await source.stat({ bigint: true });
		if (!stat.isFile() || stat.dev !== identity.dev || stat.ino !== identity.ino)
			throw new Error("Session source changed during inspection");
		return readSessionBranchFromContent(await source.readFile("utf8"));
	} finally {
		await source.close();
	}
}

function displayTool(tool: UIToolCall, id: string, redact: (text: string) => string): UIToolCall {
	// Child inspection never returns raw tool content, receipts, diffs, or file locations.
	return {
		key: id,
		id,
		name: redact(tool.name),
		state: tool.state,
		args: "",
		output: "",
		blockIndex: tool.blockIndex,
	};
}

function wireTranscript(
	state: SessionTranscriptState,
	redact: (value: string) => string,
): SessionTranscriptState {
	return {
		...emptyTranscript(),
		agentActive: state.agentActive,
		compacting: state.compacting,
		todos: state.todos.map(({ content, status }) => ({ content: redact(content), status })),
		streaming: state.streaming && {
			id: "child-live",
			text: redact(state.streaming.text),
			thinking: "",
			tools: state.streaming.tools.map((tool, index) => displayTool(tool, `child-live:${index}`, redact)),
			activity: [],
			pendingImages: [],
			subagentRuns: [],
			subagentByToolCallId: {},
			activeToolIndex: -1,
			toolByContentIndex: {},
			textBlockIndex: state.streaming.textBlockIndex,
		},
		messages: state.messages.slice(-TAIL).flatMap((message, index): UIMessage[] => {
			const base = { id: `child-row:${index}`, timestamp: message.timestamp };
			const placeholders = (images: unknown[]) =>
				images.map(() => ({ data: LAN_IMAGE_PLACEHOLDER, mimeType: "image/x-lan-stripped" }));
			switch (message.kind) {
				case "assistant":
					return [
						{
							...base,
							kind: "assistant",
							text: redact(message.text),
							thinking: "",
							tools: message.tools.map((tool, i) => displayTool(tool, `${base.id}:${i}`, redact)),
						},
					];
				case "user":
					return [
						{
							...base,
							kind: "user",
							text: redact(message.text),
							images: placeholders(message.images),
							fromParentAgent: message.fromParentAgent,
						},
					];
				case "image":
					return [{ ...base, kind: "image", images: placeholders(message.images), paths: [] }];
				case "error":
					return [
						{
							...base,
							kind: "error",
							text: "",
							error: {
								titleKey: message.error.titleKey,
								severity: message.error.severity,
								source: "session",
								actions: [],
								timestamp: message.timestamp,
							},
						},
					];
				case "system":
					return message.compact
						? [{ ...base, kind: "system", text: "", compact: { status: message.compact.status } }]
						: [];
				default:
					return [];
			}
		}),
	};
}

/** Only built-in, current-branch ownership facts can mint a reference. No path comes from HTTP. */
export class LanSubagentSource implements LanSubagentBackendSource {
	private readonly key = randomBytes(32);
	private readonly historicalFacts = new Map<string, { version: string; runs: SubagentRunData[] }>();

	constructor(
		private readonly deps: {
			root: () => string;
			liveParent: (meta: SessionMeta) => SubagentRunData[] | undefined;
			liveChild: (id: string) => LiveChild | undefined;
		},
	) {}

	private async facts(parent: SessionMeta) {
		const file = parent.sessionFile;
		if (!file || parent.readOnly || parent.archivedAt !== undefined) return null;
		const identity = readSessionIdentitySync(file);
		if (identity.sessionId !== parent.sessionId || identity.cwd !== parent.cwd) return null;
		const current = () => {
			const stat = statSync(file, { bigint: true });
			return stat.dev === identity.dev && stat.ino === identity.ino;
		};
		const loaded = this.deps.liveParent(parent);
		const version = loaded ? undefined : fingerprint(file);
		const cached = this.historicalFacts.get(file);
		let runs = loaded ?? (cached?.version === version ? cached?.runs : undefined);
		if (!runs && version !== undefined) {
			const facts = new UiResultProjection();
			for (const entry of await readVerifiedBranch(file, identity)) facts.append(entry);
			runs = facts.values().flatMap(({ data }) =>
				data.payload.kind === "subagent"
					? data.payload.runs.map(
							({
								agent,
								shortId,
								round,
								parentSessionId,
								childSessionId,
								sessionFile,
								artifactsDir,
								status,
							}) => ({
								agent,
								shortId,
								round,
								parentSessionId,
								childSessionId,
								sessionFile,
								artifactsDir,
								status,
							}),
						)
					: [],
			);
			if (version !== fingerprint(file)) throw new Error("Parent source changed during inspection");
			this.historicalFacts.delete(file);
			const oldest = this.historicalFacts.keys().next().value;
			if (oldest && this.historicalFacts.size >= 16) this.historicalFacts.delete(oldest);
			this.historicalFacts.set(file, { version, runs });
		}
		return {
			runs: runs ?? [],
			valid: (run: SubagentRunData, sameStatus = true) => {
				if (!current()) return false;
				if (version !== undefined) return !this.deps.liveParent(parent) && version === fingerprint(file);
				return Boolean(
					this.deps
						.liveParent(parent)
						?.some((next) => sameTarget(next, run) && (!sameStatus || next.status === run.status)),
				);
			},
			identity,
			historical: loaded === undefined,
		};
	}

	private async target(
		parent: SessionMeta,
		facts: NonNullable<Awaited<ReturnType<LanSubagentSource["facts"]>>>,
		run: SubagentRunData,
	) {
		const { shortId, childSessionId, sessionFile } = run;
		if (
			!shortId ||
			!SHORT_ID.test(shortId) ||
			!sessionFile ||
			!childSessionId ||
			childSessionId === parent.sessionId ||
			run.parentSessionId !== parent.sessionId
		)
			return null;
		let file: string;
		let identity: ReturnType<typeof readSessionIdentitySync>;
		try {
			file = await canonicalSubagentFile(this.deps.root(), sessionFile);
			identity = readSessionIdentitySync(file);
		} catch {
			return null;
		}
		if (identity.sessionId !== childSessionId || identity.cwd !== parent.cwd) return null;
		if (!facts.valid(run)) throw new Error("Parent source changed during inspection");
		const live = this.deps.liveChild(childSessionId);
		if (
			live &&
			(live.parentSessionId !== parent.sessionId ||
				live.source.sessionFile !== file ||
				live.source.sessionId !== childSessionId ||
				live.source.sessionManager.getCwd() !== parent.cwd)
		)
			return null;
		const ref = createHmac("sha256", this.key)
			.update(
				JSON.stringify([
					parent.sessionId,
					parent.sessionFile,
					`${facts.identity.dev}:${facts.identity.ino}`,
					shortId,
					childSessionId,
					file,
					`${identity.dev}:${identity.ino}`,
				]),
			)
			.digest("hex");
		return { shortId, file, identity, ref, live };
	}

	async list(parent: SessionMeta): Promise<LanSubagentReference[]> {
		const facts = await this.facts(parent);
		if (!facts) return [];
		const counts = new Map<string, number>();
		for (const { shortId } of facts.runs) if (shortId) counts.set(shortId, (counts.get(shortId) ?? 0) + 1);
		const refs: LanSubagentReference[] = [];
		for (const run of facts.runs
			.filter(
				(candidate) => candidate.shortId && candidate.sessionFile && counts.get(candidate.shortId) === 1,
			)
			.slice(-TAIL)) {
			const target = await this.target(parent, facts, run);
			if (target) refs.push({ shortId: target.shortId, ref: target.ref });
		}
		return refs;
	}

	async inspect(
		parent: SessionMeta,
		reference: LanSubagentReference,
		previous?: string,
	): Promise<InspectionSample | null> {
		const facts = await this.facts(parent);
		const matches = facts?.runs.filter((run) => run.shortId === reference.shortId);
		const run = matches?.[0];
		if (!facts || !run || matches?.length !== 1) return null;
		const target = await this.target(parent, facts, run);
		if (!target || target.ref !== reference.ref) return null;
		const { file, live } = target;
		const status = facts.historical && !live && isActiveSubagent(run.status) ? "interrupted" : run.status;
		const active = isActiveSubagent(status);
		const disk = fingerprint(file);
		const version = JSON.stringify([status, run.round, disk, live?.sequence]);
		const stillOwned = () => {
			const stat = lstatSync(file, { bigint: true });
			const running = this.deps.liveChild(target.identity.sessionId);
			return (
				stat.isFile() &&
				stat.dev === target.identity.dev &&
				stat.ino === target.identity.ino &&
				(!running || (running.parentSessionId === parent.sessionId && running.source.sessionFile === file)) &&
				facts.valid(run, false)
			);
		};
		if (version === previous) return { version, active, stillOwned };
		const branch = live ? undefined : await readVerifiedBranch(file, target.identity);
		const state = live
			? live.snapshot()
			: {
					...emptyTranscript(),
					messages: messagesToUIMessages(
						toBranchSessionMessages(branch ?? []).map((message) => sanitizeSessionMessage(message)),
					),
					todos: todosFromBranch(branch ?? []),
				};
		if (
			(!live && (fingerprint(file) !== disk || this.deps.liveChild(target.identity.sessionId))) ||
			!facts.valid(run)
		)
			throw new Error("Child source changed during inspection");
		const sensitive = [
			file,
			run.sessionFile,
			run.artifactsDir,
			this.deps.root(),
			parent.sessionFile,
			parent.cwd,
			parent.sessionId,
			run.childSessionId,
		].filter((str): str is string => Boolean(str && str.length > 1));
		const redact = (value: string) =>
			sensitive.reduce((text, secret) => text.replaceAll(secret, "[redacted]"), value);
		return {
			version,
			active,
			stillOwned,
			inspection: {
				ref: target.ref,
				status,
				state: wireTranscript(state, redact),
				truncated: state.messages.length > TAIL,
			},
		};
	}
}

function sameTarget(a: SubagentRunData, b: SubagentRunData) {
	return (
		a.shortId === b.shortId &&
		a.parentSessionId === b.parentSessionId &&
		a.childSessionId === b.childSessionId &&
		a.sessionFile === b.sessionFile &&
		a.round === b.round
	);
}
