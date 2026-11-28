import type { ToolResultMessage } from "@earendil-works/pi-ai";
import {
	defineTool,
	type SessionEntry,
	sessionEntryToContextMessages,
	type ToolDefinition,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const parameters = Type.Object(
	{
		entryId: Type.Optional(
			Type.String({ minLength: 1, description: "Saved result entry id returned by discovery" }),
		),
		toolCallId: Type.Optional(
			Type.String({ minLength: 1, description: "Actual tool call id; use entryId as well if ambiguous" }),
		),
		offset: Type.Optional(
			Type.Integer({ minimum: 0, description: "Zero-based Unicode character offset (default 0)" }),
		),
		length: Type.Optional(
			Type.Integer({
				minimum: 0,
				maximum: 16000,
				description: "Unicode characters to read (default 8000, maximum 16000)",
			}),
		),
		cursor: Type.Optional(
			Type.Integer({
				minimum: 0,
				description: "Discovery only: result offset, default 0; returns at most 50 sources",
			}),
		),
	},
	{ additionalProperties: false },
);

interface SavedResult {
	entryId: string;
	callEntryId: string;
	message: ToolResultMessage;
	contentMissing: boolean;
}

/** Codemode retains actual nested call names even when only a text fragment is emitted. */
export function hasSavedResultRead(toolName: string | undefined, details: unknown): boolean {
	if (toolName === "tool_result_read") return true;
	if (toolName !== "codemode" || !details || typeof details !== "object") return false;
	const calls = (details as { calls?: unknown }).calls;
	return (
		Array.isArray(calls) &&
		calls.some((call) => call && typeof call === "object" && call.name === "tool_result_read")
	);
}

/** The current SDK branch is the authority, including facts before compaction. No file/path lookup. */
function savedResults(branch: SessionEntry[]): SavedResult[] {
	const calls = new Map<string, { entryId: string; name: string }>();
	const results: SavedResult[] = [];
	for (const entry of branch) {
		if (entry.type !== "message") continue;
		for (const message of sessionEntryToContextMessages(entry)) {
			if (message.role === "assistant") {
				for (const block of message.content) {
					if (block.type === "toolCall") calls.set(block.id, { entryId: entry.id, name: block.name });
				}
			} else if (message.role === "toolResult") {
				const call = calls.get(message.toolCallId);
				if (call?.name === message.toolName)
					results.push({
						entryId: entry.id,
						callEntryId: call.entryId,
						message,
						contentMissing: entry.message.role === "toolResult" && entry.message.content == null,
					});
			}
		}
	}
	return results;
}

function savedText(result: SavedResult): string {
	return result.message.content
		.filter((block) => block.type === "text")
		.map((block) => block.text)
		.join("\n");
}

function source(result: SavedResult) {
	return {
		entryId: result.entryId,
		callEntryId: result.callEntryId,
		toolCallId: result.message.toolCallId,
		toolName: result.message.toolName,
		originalIsError: result.message.isError,
	};
}

function characterCount(text: string): number {
	let count = 0;
	for (const _character of text) count++;
	return count;
}

export function makeToolResultReadTool(): ToolDefinition<typeof parameters> {
	return defineTool({
		name: "tool_result_read",
		label: "tool_result_read",
		annotations: { readOnlyHint: true, openWorldHint: false },
		description:
			"Read saved tool results from this session's current branch, including before compaction. Never executes the original tool or calls a model. Omit both ids to discover up to 50 real sources (cursor paginates). Otherwise use entryId and/or toolCallId; ambiguous call ids require an entryId, never select the newest. Reads text blocks in stored order joined by one newline, with zero-based Unicode character ranges (default 8000, maximum 16000). Empty/end ranges are valid. Returns source, range, remaining and completeness. Original tool errors remain readable and are distinct from lookup errors. Only saved text is recoverable: original truncation, missing nested results and media are not restored. For a trusted original output artifact use the ordinary read tool with current path permissions; arbitrary details/body paths do not authorize this reader. No session paths, URLs, parent or sibling access. Do not rerun side-effect tools to recover missing output.",
		promptSnippet: "tool_result_read({entryId?, toolCallId?, offset?, length?, cursor?})",
		parameters,
		async execute(_id, params, _signal, _update, ctx) {
			const results = savedResults(ctx.sessionManager.getBranch());
			let data: object;
			if (!params.entryId && !params.toolCallId) {
				const cursor = params.cursor ?? 0;
				if (cursor > results.length) throw new Error("Result discovery cursor is outside this branch");
				data = {
					kind: "sources",
					results: results
						.slice(cursor, cursor + 50)
						.map((result) => ({ ...source(result), textChars: characterCount(savedText(result)) })),
					nextCursor: cursor + 50 < results.length ? cursor + 50 : null,
				};
			} else {
				const matches = results.filter(
					(result) =>
						(!params.entryId || result.entryId === params.entryId) &&
						(!params.toolCallId || result.message.toolCallId === params.toolCallId),
				);
				const result = matches[0];
				if (!result)
					throw new Error(
						"No saved result matches this reference in the current session branch; it may be unfinished, omitted, or outside this scope. Discover sources without ids. No tool was rerun.",
					);
				if (matches.length > 1)
					throw new Error(
						`Ambiguous tool call id; use a real entryId from discovery. Candidates: ${JSON.stringify(matches.slice(0, 50).map(source))}${matches.length > 50 ? " (more candidates in discovery)" : ""}`,
					);
				const offset = params.offset ?? 0,
					length = params.length ?? 8000;
				let total = 0,
					text = "";
				for (const character of savedText(result)) {
					if (total >= offset && total < offset + length) text += character;
					total++;
				}
				if (offset > total)
					throw new Error(`Result offset exceeds saved text length (${total} Unicode characters)`);
				const end = Math.min(total, offset + length);
				const details = result.message.details as
					| { truncation?: { truncated?: boolean }; truncated?: boolean }
					| undefined;
				data = {
					kind: "result",
					source: source(result),
					text,
					range: { offset, end, total, hasMore: end < total },
					completeness: {
						savedText: result.contentMissing ? "missing" : "complete",
						originalOutput:
							details?.truncation?.truncated === true || details?.truncated === true
								? "tool-truncated"
								: result.message.toolName === "codemode"
									? "outer-result-only"
									: "unknown",
					},
					blocks: result.message.content.slice(0, 50).map((block, index) => ({ index, type: block.type })),
					blockCount: result.message.content.length,
				};
			}
			return { content: [{ type: "text", text: JSON.stringify(data) }], details: data };
		},
	});
}
