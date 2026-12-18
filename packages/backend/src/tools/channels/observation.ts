import { createHmac, timingSafeEqual } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type {
	ChannelDirectoryPage,
	ChannelDirectoryQuery,
	ChannelHistoryPage,
	ChannelHistoryRequest,
	ChannelObservedMessage,
} from "@percho/shared";
import type { ChannelDatabase } from "./database";

type Filter = "active" | "archived" | "all";
type DirectoryCursor = {
	purpose: "directory";
	databaseId: string;
	filter: Filter;
	upper: string;
	project: string;
	topic: string;
};
type HistoryCursor = {
	purpose: "history";
	databaseId: string;
	project: string;
	topic: string;
	direction: "older" | "newer";
	upper: string;
	position: string;
};
type Cursor = DirectoryCursor | HistoryCursor;

function limit(value: number | undefined): number {
	if (value === undefined) return 50;
	if (!Number.isInteger(value) || value < 1 || value > 100) throw new Error("Invalid channel page limit");
	return value;
}

function id(value: unknown): value is string {
	return (
		typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value) && BigInt(value) <= 9223372036854775807n
	);
}

function sign(database: ChannelDatabase, cursor: Cursor): string {
	if (!database.cursorSecret) throw new Error("Channel store is closed");
	const payload = Buffer.from(JSON.stringify(cursor)).toString("base64url");
	return `${payload}.${createHmac("sha256", database.cursorSecret).update(payload).digest("base64url")}`;
}

function parse(database: ChannelDatabase, token: string): Cursor {
	if (typeof token !== "string" || token.length > 8192 || !database.cursorSecret)
		throw new Error("Invalid channel cursor");
	const parts = token.split(".");
	if (parts.length !== 2 || !parts[0] || !parts[1]) throw new Error("Invalid channel cursor");
	const signature = Buffer.from(parts[1], "base64url");
	const expected = createHmac("sha256", database.cursorSecret).update(parts[0]).digest();
	if (
		signature.length !== expected.length ||
		signature.toString("base64url") !== parts[1] ||
		!timingSafeEqual(signature, expected)
	)
		throw new Error("Invalid channel cursor");
	let value: unknown;
	try {
		const bytes = Buffer.from(parts[0], "base64url");
		if (bytes.toString("base64url") !== parts[0]) throw new Error();
		value = JSON.parse(bytes.toString("utf8"));
	} catch {
		throw new Error("Invalid channel cursor");
	}
	if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid channel cursor");
	const v = value as Record<string, unknown>;
	const keys = Object.keys(v).sort().join(",");
	if (
		typeof v.databaseId !== "string" ||
		v.databaseId !== database.databaseId ||
		typeof v.project !== "string" ||
		typeof v.topic !== "string" ||
		!id(v.upper)
	)
		throw new Error("Invalid channel cursor");
	if (
		v.purpose === "directory" &&
		keys === "databaseId,filter,project,purpose,topic,upper" &&
		(v.filter === "active" || v.filter === "archived" || v.filter === "all")
	)
		return v as DirectoryCursor;
	if (
		v.purpose === "history" &&
		keys === "databaseId,direction,position,project,purpose,topic,upper" &&
		(v.direction === "older" || v.direction === "newer") &&
		id(v.position) &&
		BigInt(v.position) <= BigInt(v.upper)
	)
		return v as HistoryCursor;
	throw new Error("Invalid channel cursor");
}

// Directory changes and displayed counts must apply the same maintenance fences.
export const subscriberCountSql = `(SELECT COUNT(*) FROM members m WHERE m.project=t.project AND m.topic=t.topic AND m.active=1
	AND NOT EXISTS (SELECT 1 FROM fences f WHERE f.project=m.project AND f.session=m.session))`;

export function directory(database: ChannelDatabase, query: ChannelDirectoryQuery): ChannelDirectoryPage {
	const pageLimit = limit(query.limit);
	const filter = query.filter ?? "active";
	if (filter !== "active" && filter !== "archived" && filter !== "all")
		throw new Error("Invalid channel directory filter");
	if (!database.open(false)) {
		if (query.cursor !== undefined) throw new Error("Invalid channel cursor");
		return { databaseId: null, channels: [] };
	}
	return database.transaction((db) => {
		const databaseId = database.databaseId as string;
		let cursor: DirectoryCursor | undefined;
		if (query.cursor !== undefined) {
			const parsed = parse(database, query.cursor);
			if (parsed.purpose !== "directory" || parsed.filter !== filter)
				throw new Error("Invalid channel cursor");
			cursor = parsed;
		}
		const upper =
			cursor?.upper ??
			String(db.prepare("SELECT CAST(COALESCE(MAX(id),0) AS TEXT) AS id FROM topics").get()?.id);
		const rows = db
			.prepare(`SELECT t.project,t.topic, ${subscriberCountSql} AS count,
			(SELECT at FROM messages WHERE project=t.project AND topic=t.topic ORDER BY id DESC LIMIT 1) AS last_at
			FROM topics t JOIN projects p ON p.project=t.project
			WHERE t.id<=CAST(? AS INTEGER) AND (?='' OR t.project COLLATE BINARY > ? COLLATE BINARY OR (t.project=? AND t.topic COLLATE BINARY > ? COLLATE BINARY))
			AND (?='all' OR (?='active' AND ${subscriberCountSql}>0) OR (?='archived' AND ${subscriberCountSql}=0))
			ORDER BY t.project COLLATE BINARY,t.topic COLLATE BINARY LIMIT ?`)
			.all(
				upper,
				cursor?.project ?? "",
				cursor?.project ?? "",
				cursor?.project ?? "",
				cursor?.topic ?? "",
				filter,
				filter,
				filter,
				pageLimit + 1,
			);
		const hasMore = rows.length > pageLimit;
		const page = rows.slice(0, pageLimit);
		const channels = page.map((row) => ({
			databaseId,
			projectRoot: String(row.project),
			topic: String(row.topic),
			subscriberCount: Number(row.count),
			archived: Number(row.count) === 0,
			lastMessageAt: row.last_at === null ? null : String(row.last_at),
		}));
		const last = channels.at(-1);
		return {
			databaseId,
			channels,
			...(hasMore && last
				? {
						nextCursor: sign(database, {
							purpose: "directory",
							databaseId,
							filter,
							upper,
							project: last.projectRoot,
							topic: last.topic,
						}),
					}
				: {}),
		};
	}, false);
}

export function history(database: ChannelDatabase, request: ChannelHistoryRequest): ChannelHistoryPage {
	const pageLimit = limit(request.limit);
	if (request.cursor !== undefined && request.after !== undefined)
		throw new Error("Conflicting channel cursor and after");
	if (request.after !== undefined && !id(request.after)) throw new Error("Invalid channel after");
	if (!database.open(false)) throw new Error("Channel database missing");
	return database.transaction((db: DatabaseSync) => {
		const databaseId = database.databaseId as string;
		if (request.databaseId !== databaseId) throw new Error("Channel database identity mismatch");
		if (
			typeof request.projectRoot !== "string" ||
			!db.prepare("SELECT 1 FROM projects WHERE project=?").get(request.projectRoot)
		)
			throw new Error("Channel project not registered");
		const topic = db
			.prepare(`SELECT ${subscriberCountSql} AS count FROM topics t WHERE t.project=? AND t.topic=?`)
			.get(request.projectRoot, request.topic);
		if (!topic) throw new Error("Channel topic not found");
		let cursor: HistoryCursor | undefined;
		if (request.cursor !== undefined) {
			const parsed = parse(database, request.cursor);
			if (
				parsed.purpose !== "history" ||
				parsed.project !== request.projectRoot ||
				parsed.topic !== request.topic
			)
				throw new Error("Invalid channel cursor");
			cursor = parsed;
		}
		const direction = cursor?.direction ?? (request.after !== undefined ? "newer" : "older");
		const latest = String(
			db
				.prepare("SELECT CAST(COALESCE(MAX(id),0) AS TEXT) AS id FROM messages WHERE project=? AND topic=?")
				.get(request.projectRoot, request.topic)?.id,
		);
		const upper =
			cursor?.upper ??
			(request.after !== undefined && BigInt(request.after) > BigInt(latest) ? request.after : latest);
		const position = cursor?.position ?? (direction === "newer" ? (request.after as string) : upper);
		const rows = db
			.prepare(`SELECT CAST(m.id AS TEXT) AS id,m.topic,m.sender,m.name,m.at,m.body,m.author_kind,p.handle
			FROM messages m LEFT JOIN participants p ON p.project=m.project AND p.session=m.sender AND m.author_kind='session'
			WHERE m.project=? AND m.topic=? AND m.id<=CAST(? AS INTEGER)
			AND m.id ${direction === "newer" ? ">" : cursor ? "<" : "<="} CAST(? AS INTEGER)
			ORDER BY m.id ${direction === "newer" ? "ASC" : "DESC"} LIMIT ?`)
			.all(request.projectRoot, request.topic, upper, position, pageLimit + 1);
		const hasMore = rows.length > pageLimit;
		const selected = rows.slice(0, pageLimit);
		const nextPosition = selected.length ? String(selected[selected.length - 1]?.id) : position;
		if (direction === "older") selected.reverse();
		const messages: ChannelObservedMessage[] = selected.map((row) => ({
			id: String(row.id),
			topic: String(row.topic),
			sender: String(row.sender),
			name: String(row.name),
			at: String(row.at),
			body: String(row.body),
			authorKind: row.author_kind as "session" | "human",
			handle: row.handle === null ? null : String(row.handle),
		}));
		return {
			databaseId,
			projectRoot: request.projectRoot,
			topic: request.topic,
			subscriberCount: Number(topic.count),
			archived: Number(topic.count) === 0,
			messages,
			upper,
			coveredThrough: direction === "older" ? upper : hasMore ? nextPosition : upper,
			hasMore,
			direction,
			...(hasMore
				? {
						nextCursor: sign(database, {
							purpose: "history",
							databaseId,
							project: request.projectRoot,
							topic: request.topic,
							direction,
							upper,
							position: nextPosition,
						}),
					}
				: {}),
		};
	}, false);
}
