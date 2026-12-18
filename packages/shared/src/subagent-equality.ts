import type {
	SubagentActivity,
	SubagentObservedUsage,
	SubagentRunData,
	SubagentRunSummary,
} from "./subagent";
import type { SubagentRunUi } from "./transcript/types";

function sameArray<T>(
	a: readonly T[] | undefined,
	b: readonly T[] | undefined,
	equal: (a: T, b: T) => boolean = Object.is,
): boolean {
	return (
		a === b || (!!a && !!b && a.length === b.length && a.every((value, index) => equal(value, b[index] as T)))
	);
}

function sameSummary(a: SubagentRunSummary | undefined, b: SubagentRunSummary | undefined): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.durationMs === b.durationMs &&
			a.failedCommands === b.failedCommands &&
			sameArray(
				a.commands,
				b.commands,
				(x, y) => x.command === y.command && x.isError === y.isError && x.outcome === y.outcome,
			) &&
			sameArray(
				a.changedFiles,
				b.changedFiles,
				(x, y) => x.path === y.path && x.added === y.added && x.removed === y.removed,
			))
	);
}

function sameActivity(a: SubagentActivity | undefined, b: SubagentActivity | undefined): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.scope === b.scope &&
			a.lastActivityAt === b.lastActivityAt &&
			a.truncated === b.truncated &&
			sameArray(
				a.events,
				b.events,
				(x, y) =>
					x.at === y.at &&
					x.event === y.event &&
					x.tool === y.tool &&
					x.text === y.text &&
					x.isError === y.isError,
			))
	);
}

function sameUsage(a: SubagentObservedUsage | undefined, b: SubagentObservedUsage | undefined): boolean {
	return (
		a === b ||
		(!!a &&
			!!b &&
			a.input === b.input &&
			a.output === b.output &&
			a.cacheRead === b.cacheRead &&
			a.cacheWrite === b.cacheWrite &&
			a.contextPeak === b.contextPeak &&
			a.estimatedCostUsd === b.estimatedCostUsd)
	);
}

const DATA_FIELDS = [
	"agent",
	"shortId",
	"parentSessionId",
	"childSessionId",
	"round",
	"report",
	"error",
	"cancellation",
	"title",
	"task",
	"status",
	"index",
	"model",
	"thinkingLevel",
	"tokens",
	"exitCode",
	"artifactsDir",
	"sessionFile",
] as const satisfies readonly (keyof SubagentRunData)[];
/** Current protocol fields only; expensive history is never serialized for comparison. */
export function sameSubagentData(a: SubagentRunData, b: SubagentRunData): boolean {
	return (
		DATA_FIELDS.every((key) => a[key] === b[key]) &&
		sameArray(a.tools, b.tools) &&
		sameArray(a.toolRestrictions, b.toolRestrictions) &&
		sameSummary(a.summary, b.summary) &&
		sameActivity(a.activity, b.activity) &&
		sameUsage(a.usage, b.usage)
	);
}

const UI_FIELDS = [
	"key",
	"shortId",
	"agent",
	"title",
	"task",
	"status",
	"index",
	"model",
	"thinkingLevel",
	"exitCode",
	"artifactsDir",
	"sessionFile",
] as const satisfies readonly (keyof SubagentRunUi)[];
/** Cards do not consume usage or activity; those remain current in the parent's subagent facts. */
export function sameSubagentUi(a: SubagentRunUi, b: SubagentRunUi): boolean {
	return UI_FIELDS.every((key) => a[key] === b[key]);
}
