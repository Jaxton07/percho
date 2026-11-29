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
			/\b(authorization|api[-_]?key|access[-_]?token|refresh[-_]?token|token|password|secret|cookie|set-cookie)\b\s*[:=]\s*["']?(?:bearer\s+)?[^\s,"';}]+/giu,
			"$1=[redacted]",
		)
		.replace(/\bBearer\s+[\w./+~=-]+/giu, "Bearer [redacted]")
		.replace(/\b(?:sk-[\w-]{8,}|ghp_[\w]+|github_pat_[\w]+)\b/gu, "[redacted]")
		.replace(/(?:\/Users\/|\/home\/|\/private\/|\/tmp\/|[A-Za-z]:\\)[^\s"'<>]*/gu, "[local path]");
	return { text: redacted.slice(0, limit), truncated: redacted.length > limit };
}

export function observeSubagent(run: SubagentRunData) {
	const report = run.report === undefined ? undefined : diagnosticText(run.report, 6000);
	const error = run.error === undefined ? undefined : diagnosticText(run.error, 1000);
	return {
		shortId: run.shortId,
		round: run.round,
		agent: run.agent,
		title: run.title === undefined ? undefined : diagnosticText(run.title).text,
		status: run.status,
		cancellation: run.cancellation,
		model: run.model,
		thinkingLevel: run.thinkingLevel,
		tools: run.tools,
		toolRestrictions: run.toolRestrictions?.map((reason) => diagnosticText(reason).text),
		usage: run.usage,
		activity: run.activity,
		exitCode: run.exitCode,
		// This owned local file is an intentional readable source, separate from diagnostic prose.
		reportSource: run.sessionFile ? { sessionFile: run.sessionFile } : undefined,
		...(report ? { report: report.text, reportTruncated: report.truncated } : {}),
		...(error ? { error: error.text, errorTruncated: error.truncated } : {}),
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
