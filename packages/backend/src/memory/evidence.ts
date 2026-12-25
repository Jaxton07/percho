import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { defineTool, type InlineExtension, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type MemoryTask, type SessionMeta, SUBAGENT_REPORT_CUSTOM_TYPE } from "@percho/shared";
import { Type } from "typebox";
import { readSessionBranchFromContent } from "../session/messages";
import type { MemoryHost, MemoryState } from "./contracts";

export function redact(text: string) {
	return text
		.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted]")
		.replace(
			/(?:\b(?:api[_-]?key|password|authorization|cookie|token|secret|bearer)\b|密码|验证码|密钥)\s*["':=： ]+[^\n]+|\bsk-[a-zA-Z0-9_-]{10,}/gi,
			"[redacted]",
		);
}

export function sourceTime(at: number) {
	const d = new Date(at);
	const offset = -d.getTimezoneOffset();
	const iso = new Date(at + offset * 60_000).toISOString();
	const pad = (n: number) => String(n).padStart(2, "0");
	const zone = `${offset < 0 ? "-" : "+"}${pad(Math.floor(Math.abs(offset) / 60))}:${pad(Math.abs(offset) % 60)}`;
	return {
		localTime: iso.slice(0, 19) + zone,
		eventPath: `events/${iso.slice(0, 10).replaceAll("-", "/")}.md`,
	};
}

export async function history(host: MemoryHost, meta: SessionMeta) {
	const file = meta.sessionFile;
	if (!file || meta.readOnly || meta.archivedAt) throw new Error("Source unavailable");
	await host.accessible(file, meta.sessionId);
	const branch = readSessionBranchFromContent(await readFile(file, "utf8"), meta.sessionId);
	const edits = new Map(
		branch.flatMap((e) => (e.type === "context_edit" ? [[e.targetId, e.replacement] as const] : [])),
	);
	const messages = [];
	for (const entry of branch) {
		const msg =
			entry.type === "message"
				? entry.message
				: entry.type === "custom_message" && entry.customType === SUBAGENT_REPORT_CUSTOM_TYPE
					? {
							role: "toolResult" as const,
							toolName: "subagent",
							content: entry.content,
							timestamp: Date.parse(entry.timestamp),
						}
					: undefined;
		if (!msg) continue;
		if (msg.role !== "user" && msg.role !== "assistant" && msg.role !== "toolResult") continue;
		const replacement = edits.get(entry.id);
		if (replacement === null) continue;
		const content = replacement?.content ?? msg.content;
		const body =
			typeof content === "string"
				? content
				: content.flatMap((c) => (c.type === "text" ? [c.text] : [])).join("\n");
		if (!body.trim()) continue;
		const at = msg.timestamp ?? Date.parse(entry.timestamp);
		const key = createHash("sha256")
			.update(JSON.stringify([entry.id, at, msg.role, body]))
			.digest("hex");
		messages.push({
			key,
			id: entry.id,
			parent: entry.parentId,
			at,
			role: msg.role,
			text: redact(body),
			tool: msg.role === "toolResult" ? msg.toolName : undefined,
		});
	}
	return messages;
}
type Message = Awaited<ReturnType<typeof history>>[number];
interface Page {
	meta: SessionMeta;
	messages: Message[];
	allowed: Set<string>;
}

// Approval is tied to the previewed source; the digest alone is shared by copies in forks.
const approvalKey = (meta: SessionMeta, key: string) => `${meta.sessionId}:${key}`;
export const approvalKeys = (pages: Page[]) =>
	pages.flatMap(({ meta, allowed }) => [...allowed].map((key) => approvalKey(meta, key)));

export async function candidates(
	host: MemoryHost,
	state: MemoryState,
	from: number | undefined,
	to: number,
	approved?: string[],
) {
	const pages: Page[] = [];
	const known = new Set(state.processed);
	const scope = approved && new Set(approved);
	for (const meta of await host.list()) {
		if (meta.readOnly || meta.archivedAt || !meta.sessionFile) continue;
		const all = await history(host, meta);
		if (!all.some((m) => m.role === "user")) continue;
		const eligible = all.filter(
			(m) =>
				m.at <= to &&
				(from !== undefined
					? m.at >= from
					: state.periods.some((w) => m.at >= w.from && (w.to === undefined || m.at < w.to))) &&
				// Older persisted jobs stored bare digests. They still require live branch membership.
				(!scope || scope.has(approvalKey(meta, m.key)) || scope.has(m.key)),
		);
		const messages = eligible.filter((m) => {
			if (m.tool || known.has(m.key)) return false;
			known.add(m.key);
			return true;
		});
		if (messages.length) pages.push({ meta, messages, allowed: new Set(eligible.map((m) => m.key)) });
	}
	return pages;
}
const page = Type.Optional(Type.Integer({ minimum: 0 }));
const result = (data: unknown) => ({
	content: [{ type: "text" as const, text: JSON.stringify(data) }],
	details: {},
});
export function evidenceTools(
	host: MemoryHost,
	task: MemoryTask,
	pages: Page[],
	confirm: (keys: string[], outcome: string) => Promise<void>,
): { tools: ToolDefinition[]; review: InlineExtension; hasReadHistory: () => boolean } {
	const seen = new Set<string>();
	const confirmed = new Set<string>();
	const total = pages.reduce((sum, page) => sum + page.messages.length, 0);
	const remaining = (page: Page) => page.messages.filter((m) => !confirmed.has(m.key)).length;
	const reads = new Map<string, string[]>();
	// Calls in one response can execute in any order. A page is reviewable only on the next turn.
	const review: InlineExtension = {
		name: "memory-review",
		factory(pi) {
			pi.on("turn_end", ({ toolResults }) => {
				for (const tool of toolResults) {
					if (tool.toolName !== "session_read" || tool.isError) continue;
					for (const key of reads.get(tool.toolCallId) ?? []) seen.add(key);
				}
				reads.clear();
			});
		},
	};
	const batch = !task.source;
	let readHistory = false;
	const tools: ToolDefinition[] = [
		defineTool({
			name: "session_list",
			label: "Sessions",
			description:
				"Page through eligible local sources. Use next as offset. In a batch, check batchRemaining across all pages and remaining per session. Offsets stay fixed.",
			parameters: Type.Object({ offset: page }),
			async execute(_id, { offset = 0 }) {
				const local = (m?: Message) => m && sourceTime(m.at).localTime;
				const sessions = await Promise.all(
					pages.slice(offset, offset + 20).map(async (source) => {
						const { meta } = source;
						const current = await history(host, meta).catch(() => []);
						const available = new Set(current.map((m) => m.key));
						const messages = source.messages.filter((m) => available.has(m.key));
						return {
							sessionId: meta.sessionId,
							cwd: meta.cwd,
							first: local(messages[0]),
							last: local(messages.at(-1)),
							count: messages.length,
							remaining: remaining(source),
							overview: messages[0]?.text.slice(0, 100),
						};
					}),
				);
				return result({
					sessions,
					batchRemaining: total - confirmed.size,
					next: offset + 20 < pages.length ? offset + 20 : undefined,
				});
			},
		}),
		defineTool({
			name: "session_read",
			label: "Evidence",
			description:
				"Read visible messages in this batch, or check an exact cited entry by sessionId and entryId. Use offset for pages, tools=true for tool evidence. In batches after processing call again with the same sessionId, confirm='read' and outcome to acknowledge all reviewed messages in this session (including assistant replies). Use an array of IDs only for partial progress. Check remaining and follow next offsets.",
			parameters: Type.Object({
				sessionId: Type.Optional(Type.String()),
				offset: page,
				entryId: Type.Optional(Type.String()),
				tools: Type.Optional(Type.Boolean()),
				confirm: Type.Optional(Type.Union([Type.Literal("read"), Type.Array(Type.String())])),
				outcome: Type.Optional(Type.String()),
			}),
			async execute(callId, params) {
				const sessionId = params.sessionId ?? task.source?.sessionId;
				const source = pages.find((p) => p.meta.sessionId === sessionId);
				const meta = source?.meta ?? (await host.list()).find((s) => s.sessionId === sessionId);
				if (!meta?.sessionFile || (!source && sessionId !== task.source?.sessionId && !params.entryId))
					throw new Error("Source unavailable. Specify an exact citation.");
				if (batch && !source) throw new Error("Outside this batch");
				const current = (await history(host, meta)).filter((m) => !batch || source?.allowed.has(m.key));
				const available = new Set(current.map((m) => m.key));
				if (params.confirm) {
					if (!batch || !source || !params.outcome?.trim()) throw new Error("Provide a batch outcome");
					const selection = params.confirm;
					const keys = source.messages
						.filter((m) =>
							selection === "read" ? seen.has(m.key) && !confirmed.has(m.key) : selection.includes(m.id),
						)
						.map((m) => m.key);
					if (
						!keys.length ||
						(selection !== "read" && keys.length !== selection.length) ||
						keys.some((k) => !seen.has(k) || !available.has(k) || confirmed.has(k))
					)
						throw new Error("Unread, changed or already confirmed source");
					await confirm(keys, params.outcome);
					for (const key of keys) confirmed.add(key);
					return result({
						confirmed: keys.length,
						remaining: remaining(source),
						batchRemaining: total - confirmed.size,
					});
				}
				let items = source?.messages ?? [];
				if (params.entryId || !source) {
					const anchor = params.entryId ?? task.source?.entryId;
					const i = current.findIndex((m) => m.id === anchor);
					if (i < 0) throw new Error("Source unavailable");
					// Earlier visible entries on this same branch are ancestors of the anchor.
					items = current
						.slice(0, i + 1)
						.filter((m) => !m.tool || params.tools)
						.slice(-8);
				} else if (params.tools) {
					items = current.filter(
						(m) => m.tool && m.at <= (task.to ?? task.createdAt) && m.at >= (source.messages[0]?.at ?? 0),
					);
				}
				const offset = params.offset ?? 0;
				const pageItems = items.slice(offset, offset + 10);
				const messages = pageItems.map(({ key, ...m }) => {
					if (!available.has(key)) throw new Error("Source changed. Review this batch.");
					return { ...m, ...sourceTime(m.at), text: m.tool ? m.text.slice(0, 2500) : m.text };
				});
				if (batch)
					reads.set(
						callId,
						pageItems.map((m) => m.key),
					);
				else if (pageItems.some((m) => sessionId !== task.source?.sessionId || m.id !== task.source?.entryId))
					readHistory = true;
				return result({ sessionId, messages, next: offset + 10 < items.length ? offset + 10 : undefined });
			},
		}),
	];
	return { tools, review, hasReadHistory: () => readHistory };
}
