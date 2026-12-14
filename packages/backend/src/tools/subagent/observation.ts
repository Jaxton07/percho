import type { SubagentRunData } from "@percho/shared";

/** Diagnostics carry visible summaries, never tool arguments, results, prompts or raw thoughts. */
export function diagnosticText(text: string, limit = 400): { text: string; truncated: boolean } {
	const redacted = text
		.replace(/https?:\/\/[^\s<>"']+/giu, (url) => {
			try {
				return `[url:${new URL(url).hostname}]`;
			} catch {
				return "[url]";
			}
		})
		.replace(
			/\b(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|secret|cookie|set-cookie)\b["']?\s*[:=]\s*(?:"(?:\\.|[^"\\])*(?:"|$)|'(?:\\.|[^'\\])*(?:'|$)|(?:bearer\s+)?[^\s,"';}]+)/giu,
			"$1=[redacted]",
		)
		.replace(/\bBearer\s+[\w./+~=-]+/giu, "Bearer [redacted]")
		.replace(/\b(?:sk-[\w-]{8,}|ghp_[\w]+|github_pat_[\w]+)\b/gu, "[redacted]")
		.replace(/(?:\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Za-z]:\\)[^\s"'<>]*/gu, "[local path]");
	return { text: redacted.slice(0, limit), truncated: redacted.length > limit };
}

export type WaitingReason = (sessionId: string) => "permission" | "interaction" | "unknown";

function identity(run: SubagentRunData) {
	return {
		shortId: run.shortId,
		round: run.round,
		title: run.title && diagnosticText(run.title).text,
		status: run.status,
	};
}

function waitingFor(run: SubagentRunData, lookup: WaitingReason) {
	if (run.status !== "waiting") return;
	return run.childSessionId ? lookup(run.childSessionId) : "unknown";
}

function outcome(run: SubagentRunData) {
	const report = run.report === undefined ? undefined : diagnosticText(run.report, 6000);
	const error = run.error === undefined ? undefined : diagnosticText(run.error, 1000);
	return {
		...identity(run),
		cancellation: run.cancellation,
		exitCode: run.exitCode,
		...(report ? { report: report.text, reportTruncated: report.truncated } : {}),
		...(error ? { error: error.text, errorTruncated: error.truncated } : {}),
	};
}

export function observeSubagent(run: SubagentRunData, lookup: WaitingReason) {
	return {
		...outcome(run),
		waitingFor: waitingFor(run, lookup),
		agent: run.agent,
		model: run.model,
		thinkingLevel: run.thinkingLevel,
		tools: run.tools,
		toolRestrictions: run.toolRestrictions?.map((reason) => diagnosticText(reason).text),
		usage: run.usage,
		activity: run.activity,

		// This owned local file is an intentional readable source, separate from diagnostic prose.
		reportSource: run.sessionFile ? { sessionFile: run.sessionFile } : undefined,
		...(run.summary
			? {
					summary: {
						...run.summary,
						commands: run.summary.commands
							.slice(-10)
							.map((command) => ({ ...command, command: diagnosticText(command.command).text })),
						changedFiles: run.summary.changedFiles
							.slice(-20)
							.map((file) => ({ ...file, path: diagnosticText(file.path).text })),
						truncated:
							run.summary.commands.length > 10 ||
							run.summary.changedFiles.length > 20 ||
							run.summary.commands.slice(-10).some((command) => diagnosticText(command.command).truncated) ||
							run.summary.changedFiles.slice(-20).some((file) => diagnosticText(file.path).truncated),
					},
				}
			: {}),
		observationScope:
			"Current round only: tool names, completed visible replies, status and retries; no prompts, thinking, arguments or tool results. Silence is not failure. Cost is an estimate, not a bill.",
	};
}

/** Only receipt-sized facts. Never embed free-form replies or full diagnostics in a list. */
export function progressSummary(run: SubagentRunData, lookup: WaitingReason) {
	const task = identity(run);
	if (run.status === "done") return task;
	const last = run.activity?.events.at(-1);
	return {
		...task,
		waitingFor: waitingFor(run, lookup),
		lastActivity: last
			? { at: last.at, event: last.event, tool: last.tool, isError: last.isError }
			: run.activity && { at: run.activity.lastActivityAt, event: "none-observed" },
		reason: run.error ? diagnosticText(run.error, 160).text : run.cancellation,
	};
}

export function statusOverview(runs: SubagentRunData[], waitingReason: WaitingReason) {
	const counts: Record<string, number> = {};
	for (const { status } of runs) counts[status] = (counts[status] ?? 0) + 1;
	return {
		observedAt: Date.now(),
		total: runs.length,
		counts,
		runs: runs
			.map((run) => progressSummary(run, waitingReason))
			.sort((a, b) => Number(a.status === "done") - Number(b.status === "done")),
		detail:
			"Use subagent_status with id and optional round for evidence. Last activity does not establish progress or failure.",
	};
}

/** Keep the child's account separate from observed facts. Full diagnostics remain available by round. */
export function terminalReport(run: SubagentRunData) {
	const summary = run.summary;
	const facts = outcome(run);
	return {
		...facts,
		report: facts.report ?? null,
		evidence: summary
			? {
					durationMs: summary.durationMs,
					changedFiles: summary.changedFiles.length,
					commands: summary.commands.length,
					failedCommands: summary.failedCommands,
				}
			: null,
	};
}
