import { open, stat } from "node:fs/promises";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { type ScheduleRun, scheduleIssue } from "@percho/shared";
import { catalogFingerprint } from "../session/catalog-summary";
import { scheduledRunId } from "./admission";
import {
	resultOf,
	SCHEDULE_FAILURE_TOOL,
	SCHEDULE_SUCCESS_TOOL,
	type ScheduledReport,
	settleScheduledResult,
} from "./results";

type Thinking = Extract<SessionEntry, { type: "thinking_level_change" }>["thinkingLevel"];
type Settings = { model?: { provider: string; modelId: string }; thinkingLevel: Thinking };
type LineEntry = SessionEntry | { type: "session"; id: string; version?: number };
const defaults: Settings = { thinkingLevel: "off" };

function invalid(): never {
	throw new Error("Invalid scheduled session transcript");
}

/** Match SDK context settings: each entry inherits from its parent, not from the
 * preceding file line. Compaction and context edits do not change these settings. */
function settingsOf(entry: SessionEntry, inherited: Settings): Settings {
	if (entry.type === "thinking_level_change") {
		if (typeof entry.thinkingLevel !== "string") invalid();
		return { ...inherited, thinkingLevel: entry.thinkingLevel };
	}
	const model =
		entry.type === "model_change"
			? { provider: entry.provider, modelId: entry.modelId }
			: entry.type === "message" && entry.message.role === "assistant"
				? { provider: entry.message.provider, modelId: entry.message.model }
				: undefined;
	if (!model) return inherited;
	if (typeof model.provider !== "string" || typeof model.modelId !== "string") invalid();
	return { ...inherited, model };
}

/** Store only recovery evidence along the continuations of scheduled inputs.
 * A second child makes that step ambiguous. The scanner rejects forward edges
 * and duplicate ids, so a continuation cannot cycle. */
interface Evidence {
	id: string;
	next?: Evidence | null;
	time: number;
	inputAt?: number;
	edit?: { target: string; withdrawn: boolean };
	report?: { planId: string; runId?: string; value: ScheduledReport };
	assistant?: { result: ReturnType<typeof resultOf> };
}

class RecoveryIndex {
	private readonly inputs = new Map<string, Evidence | null>();
	private readonly byId = new Map<string, Evidence>();

	add(entry: SessionEntry) {
		const parent = entry.parentId ? this.byId.get(entry.parentId) : undefined;
		const marker = entry.type === "message" && scheduledRunId(entry.message);
		if (!parent && !marker) return;
		const step: Evidence = { id: entry.id, time: Date.parse(entry.timestamp) };
		this.byId.set(step.id, step);
		if (parent) parent.next = parent.next === undefined ? step : null;
		if (entry.type === "context_edit")
			step.edit = { target: entry.targetId, withdrawn: entry.replacement === null };
		if (entry.type !== "message") return;
		const message = entry.message;
		if (message.role === "user") {
			step.inputAt = message.timestamp;
			if (marker) this.inputs.set(marker, this.inputs.has(marker) ? null : step);
		} else if (message.role === "assistant") {
			const result = resultOf(message);
			// A JS substring can retain the entire original body (including large tool output).
			if (result?.summary) result.summary = result.summary.split("").join("");
			step.assistant = { result };
		} else if (message.role === "toolResult" && !message.isError) {
			const details = message.details as { planId?: unknown; runId?: unknown; reason?: unknown } | undefined;
			if (typeof details?.planId !== "string") return;
			const runId = typeof details.runId === "string" ? details.runId : undefined;
			if (message.toolName === SCHEDULE_FAILURE_TOOL && typeof details.reason === "string") {
				step.report = {
					planId: details.planId,
					runId,
					value: { status: "failed", summary: details.reason.slice(0, 300) },
				};
			} else if (message.toolName === SCHEDULE_SUCCESS_TOOL && runId) {
				step.report = { planId: details.planId, runId, value: { status: "done" } };
			}
		}
	}

	recover(run: ScheduleRun): Partial<ScheduleRun> | undefined {
		const user = this.inputs.get(run.id);
		if (!user || (run.entryId && user.id !== run.entryId) || !Number.isFinite(user.inputAt)) return;
		let report: ScheduledReport | undefined;
		let assistantSeen = false;
		let pending: Partial<ScheduleRun> | undefined;
		let step = user.next;
		for (; step; step = step.next) {
			if (step.edit?.target === user.id) {
				// A withdrawn SDK follow-up has no claim on the answer to the other inputs.
				if (!step.edit.withdrawn || !Number.isFinite(step.time)) return;
				return { status: "stopped", endedAt: step.time };
			}
			if (step.inputAt !== undefined && assistantSeen) return pending;
			if (
				step.report?.planId === run.planId &&
				(step.report.runId === undefined || step.report.runId === run.id)
			)
				report = step.report.value;
			if (!step.assistant) continue;
			assistantSeen = true;
			pending = undefined;
			const { result } = step.assistant;
			if (!result) continue;
			if (!Number.isFinite(step.time)) return;
			pending = {
				...settleScheduledResult(result, Boolean(run.requireResult), report),
				endedAt: step.time,
				entryId: user.id,
				messageTimestamp: user.inputAt,
			};
			// A provider failure might still be retried, but never by a new user input.
			if (result.status === "failed") continue;
			return pending;
		}
		return step === null ? undefined : pending;
	}
}

/** One physical JSONL record at a time, with no session-size cap. As in the SDK,
 * only new chunks are searched for line boundaries, even for a large image entry. */
export async function scanScheduledSession(path: string, id: string, recovery: boolean, expected?: string) {
	const byId = new Map<string, Settings>();
	const index = recovery ? new RecoveryIndex() : undefined;
	let settings = defaults;
	let header = false;
	let legacy = false;
	const consume = (line: string) => {
		if (!line.trim()) return;
		let entry: LineEntry;
		try {
			entry = JSON.parse(header ? line : line.trim());
		} catch {
			// A JSON parser error can include private transcript contents.
			invalid();
		}
		if (!header) {
			if (entry?.type !== "session" || entry.id !== id) throw new Error(scheduleIssue("identityChanged"));
			header = true;
			legacy = (entry.version ?? 1) < 2;
			return;
		}
		if (!entry || typeof entry.type !== "string" || entry.type === "session") invalid();
		if (entry.type === "message" && typeof entry.message?.role !== "string") invalid();
		if (legacy) {
			// SDK v1 migration assigns a straight parent chain in file order.
			settings = settingsOf(entry, settings);
			return;
		}
		if (typeof entry.id !== "string" || !entry.id || byId.has(entry.id)) invalid();
		const inherited = entry.parentId === null ? defaults : byId.get(entry.parentId);
		if (!inherited) invalid();
		settings = settingsOf(entry, inherited);
		byId.set(entry.id, settings);
		index?.add(entry);
	};
	const file = await open(path, "r");
	try {
		const before = await file.stat();
		if (!before.isFile()) invalid();
		if (!before.size) throw new Error(scheduleIssue("identityChanged"));
		const fingerprint = catalogFingerprint(before);
		if (expected && fingerprint !== expected) throw new Error(scheduleIssue("unavailable"));
		// Scan this snapshot, not an ever-growing tail while another writer appends.
		let pending = "";
		for await (const chunk of file.createReadStream({
			encoding: "utf8",
			autoClose: false,
			end: before.size - 1,
		})) {
			const text = chunk as string;
			let start = 0;
			let end = text.indexOf("\n");
			while (end !== -1) {
				consume(pending + text.slice(start, end));
				pending = "";
				start = end + 1;
				end = text.indexOf("\n", start);
			}
			pending += text.slice(start);
		}
		consume(pending);
		if (!header) throw new Error(scheduleIssue("identityChanged"));
		if (
			fingerprint !== catalogFingerprint(await file.stat()) ||
			fingerprint !== catalogFingerprint(await stat(path))
		)
			throw new Error(scheduleIssue("unavailable"));
		return { settings, recover: (run: ScheduleRun) => index?.recover(run) };
	} finally {
		await file.close();
	}
}
