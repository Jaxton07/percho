import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { defineTool, parseSessionEntries, type ToolDefinition } from "@earendil-works/pi-coding-agent";
import { type MemoryTask, type SessionMeta, SUBAGENT_REPORT_CUSTOM_TYPE } from "@percho/shared";
import { Type } from "typebox";
import type { MemoryHost, MemoryState } from "./contracts";

export function redact(text: string) {
	return text
		.replace(/-----BEGIN [^-]*PRIVATE KEY-----[\s\S]*?-----END [^-]*PRIVATE KEY-----/g, "[redacted]")
		.replace(
			/(?:\b(?:api[_-]?key|password|authorization|cookie|token|secret|bearer)\b|密码|验证码|密钥)\s*["':=： ]+[^\n]+|\bsk-[a-zA-Z0-9_-]{10,}/gi,
			"[redacted]",
		);
}

export async function history(host: MemoryHost, meta: SessionMeta) {
	const file = meta.sessionFile;
	if (!file || meta.readOnly || meta.archivedAt) throw new Error("Source unavailable");
	await host.accessible(file, meta.sessionId);
	const entries = parseSessionEntries(await readFile(file, "utf8"));
	const header = entries[0];
	if (header?.type !== "session" || header.id !== meta.sessionId) throw new Error("Source identity changed");
	const edits = new Map(
		entries.flatMap((e) => (e.type === "context_edit" ? [[e.targetId, e.replacement] as const] : [])),
	);
	const messages = [];
	for (const entry of entries) {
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
		if (!msg || entry.type === "session") continue;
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
				(!scope || scope.has(m.key)),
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
): ToolDefinition[] {
	const seen = new Set<string>();
	const batch = !task.source;
	return [
		defineTool({
			name: "session_list",
			label: "Sessions",
			description:
				"Page through eligible local sources. Use next as offset. For a batch, review every pending message.",
			parameters: Type.Object({ offset: page }),
			async execute(_id, { offset = 0 }) {
				const sessions = pages.slice(offset, offset + 20).map(({ meta, messages }) => ({
					sessionId: meta.sessionId,
					cwd: meta.cwd,
					first: messages[0]?.at,
					last: messages.at(-1)?.at,
					count: messages.length,
					overview: messages[0]?.text.slice(0, 100),
				}));
				return result({ sessions, next: offset + 20 < pages.length ? offset + 20 : undefined });
			},
		}),
		defineTool({
			name: "session_read",
			label: "Evidence",
			description:
				"Read visible messages in this batch, or check an exact cited entry by sessionId and entryId. Use offset for pages, tools=true for tool evidence. In batches call again after processing with confirm=[read message ids] and outcome describing changes or why nothing new. Never confirm unread material.",
			parameters: Type.Object({
				sessionId: Type.Optional(Type.String()),
				offset: page,
				entryId: Type.Optional(Type.String()),
				tools: Type.Optional(Type.Boolean()),
				confirm: Type.Optional(Type.Array(Type.String())),
				outcome: Type.Optional(Type.String()),
			}),
			async execute(_id, params) {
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
					const keys = source.messages.filter((m) => params.confirm?.includes(m.id)).map((m) => m.key);
					if (
						!keys.length ||
						keys.length !== params.confirm.length ||
						keys.some((k) => !seen.has(k) || !available.has(k))
					)
						throw new Error("Unread or changed source");
					await confirm(keys, params.outcome);
					return result({ confirmed: keys.length });
				}
				let items = source?.messages ?? [];
				if (params.entryId || !source) {
					const anchor = params.entryId ?? task.source?.entryId;
					const i = current.findIndex((m) => m.id === anchor);
					if (i < 0) throw new Error("Source unavailable");
					const ancestors = new Set<string>();
					const entries = parseSessionEntries(await readFile(meta.sessionFile, "utf8"));
					let cursor: string | null | undefined = anchor;
					const parents = new Map(
						entries.flatMap((e) => (e.type === "session" ? [] : [[e.id, e.parentId] as const])),
					);
					while (cursor && !ancestors.has(cursor)) {
						ancestors.add(cursor);
						cursor = parents.get(cursor);
					}
					items = current.filter((m) => ancestors.has(m.id) && (!m.tool || params.tools)).slice(-8);
				} else if (params.tools) {
					items = current.filter(
						(m) => m.tool && m.at <= (task.to ?? task.createdAt) && m.at >= (source.messages[0]?.at ?? 0),
					);
				}
				const offset = params.offset ?? 0;
				const messages = items.slice(offset, offset + 10).map(({ key, ...m }) => {
					if (!available.has(key)) throw new Error("Source changed. Review this batch.");
					seen.add(key);
					return { ...m, text: m.tool ? m.text.slice(0, 2500) : m.text };
				});
				return result({ sessionId, messages, next: offset + 10 < items.length ? offset + 10 : undefined });
			},
		}),
	];
}
