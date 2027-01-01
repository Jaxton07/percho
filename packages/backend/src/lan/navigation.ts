import { createHash, randomUUID } from "node:crypto";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute } from "node:path";
import {
	environmentEntityRef,
	type LanNavigationPage,
	type LanNavigationProject,
	type LanNavigationProjects,
	type LanNavigationSessionProject,
	type LoadedSessionSummary,
	type PermissionRequest,
	type SessionCatalogPage,
	type SessionCatalogQuery,
	type SessionCatalogReference,
	type SessionCatalogVerification,
	type SessionMeta,
} from "@percho/shared";

export interface LocalLanNavigationTarget {
	project: LanNavigationProject;
	/** Server-only; never serialize this target. */
	cwd: string;
}
export interface LocalLanNavigationSource {
	read(): Promise<{ targets: LocalLanNavigationTarget[]; pinnedSessions: readonly string[] }>;
	/** Changes only when desktop acknowledges a change to local project visibility. */
	visibilityRevision?(): number;
}

export interface LanNavigationBackend {
	querySessionCatalog(query: SessionCatalogQuery): Promise<SessionCatalogPage>;
	verifySessionCatalog(references: SessionCatalogReference[]): Promise<SessionCatalogVerification[]>;
	getLoadedSessions(): LoadedSessionSummary[];
	listActiveSessionRuntime(): Array<{ sessionId: string; streaming: boolean; compacting: boolean }>;
	getPendingPermissionRequests(): PermissionRequest[];
}
type Continuation = {
	projectId: string;
	pinKey: string;
	pinOffset: number;
	pinOrder?: string;
	catalogCursor?: string;
};
const fingerprint = (ids: readonly string[]) =>
	createHash("sha256").update(JSON.stringify(ids)).digest("base64url");
type Route = { kind: "projects" } | { kind: "sessions"; id: string } | { kind: "session" };

export function matchNavigationRoute(path: string): Route | undefined {
	if (path === "/api/navigation") return { kind: "projects" };
	if (path === "/api/navigation/session") return { kind: "session" };
	const match = /^\/api\/navigation\/([\w-]{1,128})\/sessions$/.exec(path);
	if (match?.[1]) return { kind: "sessions", id: match[1] };
}

export function isLocalNavigationSession(meta: SessionMeta): boolean {
	return (
		!meta.archivedAt &&
		!meta.readOnly &&
		!!meta.cwd &&
		environmentEntityRef(meta.sessionId).environment.kind === "local" &&
		environmentEntityRef(meta.cwd).environment.kind === "local" &&
		(!meta.sessionFile || environmentEntityRef(meta.sessionFile).environment.kind === "local")
	);
}

async function writableDirectoryIdentity(target: LocalLanNavigationTarget): Promise<string | undefined> {
	if (
		target.project.canCreate === false ||
		!isAbsolute(target.cwd) ||
		environmentEntityRef(target.cwd).environment.kind !== "local"
	)
		return;
	try {
		const resolved = await realpath(target.cwd);
		if (resolved !== target.cwd) return;
		const current = await stat(resolved, { bigint: true });
		if (current.isDirectory()) return JSON.stringify([resolved, String(current.dev), String(current.ino)]);
	} catch (error) {
		const code = (error as NodeJS.ErrnoException).code;
		if (code !== "ENOENT" && code !== "ENOTDIR" && code !== "ELOOP" && code !== "EACCES" && code !== "EPERM")
			throw error;
	}
}

export class LanNavigationDirectory {
	// Catalog cursors contain the query's actual cwd. Keep them on the server and only emit bounded handles.
	private readonly cursors = new Map<string, Continuation>();

	constructor(
		private readonly backend: LanNavigationBackend,
		private readonly source: LocalLanNavigationSource,
	) {}

	clear() {
		this.cursors.clear();
	}

	/** Write callers re-resolve and compare the server-only identity at each async checkpoint. */
	async resolveWritableTarget(
		id: string,
	): Promise<
		(LocalLanNavigationTarget & { directoryIdentity: string; isCurrent: () => boolean }) | undefined
	> {
		if (!/^[\w-]{1,128}$/.test(id)) return;
		const revision = this.source.visibilityRevision?.();
		const isCurrent = () => this.source.visibilityRevision?.() === revision;
		const { targets } = await this.source.read();
		const target = targets.find(({ project }) => project.id === id);
		if (!target) return;
		const directoryIdentity = await writableDirectoryIdentity(target);
		return directoryIdentity && isCurrent() ? { ...target, directoryIdentity, isCurrent } : undefined;
	}

	async respond(route: Route, params: URLSearchParams): Promise<{ status: number; body: unknown }> {
		try {
			if (route.kind === "projects") {
				const { targets } = await this.source.read();
				const projects: LanNavigationProject[] = [];
				for (let start = 0; start < targets.length; start += 32) {
					projects.push(
						...(await Promise.all(
							targets.slice(start, start + 32).map(async (target) => ({
								...target.project,
								canCreate: Boolean(await writableDirectoryIdentity(target)),
							})),
						)),
					);
				}
				return { status: 200, body: { projects } satisfies LanNavigationProjects };
			}
			if (route.kind === "session") {
				const sessionId = params.get("sessionId");
				if (!sessionId || sessionId.length > 4096) return failure(400, "invalid session id");
				try {
					if (environmentEntityRef(sessionId).environment.kind !== "local")
						return failure(404, "session not found");
				} catch {
					return failure(400, "invalid session id");
				}
				const sessionFile = this.backend.getLoadedSessions().find(({ meta }) => meta.sessionId === sessionId)
					?.meta.sessionFile;
				const [result] = await this.backend.verifySessionCatalog([
					{ sessionId, ...(sessionFile ? { sessionFile } : {}) },
				]);
				if (!result || result.status === "unknown") return failure(503, "catalog unavailable");
				const { meta } = result;
				if (result.status !== "present" || meta?.sessionId !== sessionId)
					return failure(404, "session not found");
				const { targets } = await this.source.read();
				const projectId = isLocalNavigationSession(meta)
					? (targets.find(({ cwd }) => cwd === meta.cwd)?.project.id ?? null)
					: null;
				return { status: 200, body: { projectId } satisfies LanNavigationSessionProject };
			}
			return await this.page(route.id, params);
		} catch (error) {
			if (error instanceof Error && error.message === "CATALOG_STALE_CURSOR")
				return failure(409, "directory changed");
			return failure(503, "catalog unavailable");
		}
	}

	private async page(projectId: string, params: URLSearchParams) {
		const rawLimit = params.get("limit") ?? "20";
		const limit = Number(rawLimit);
		if (!/^\d+$/.test(rawLimit) || limit < 1 || limit > 100) return failure(400, "invalid limit");
		const { targets, pinnedSessions } = await this.source.read();
		const target = targets.find(({ project }) => project.id === projectId);
		if (!target) return failure(404, "project not found");
		const pinKey = fingerprint(pinnedSessions);
		const handle = params.get("cursor");
		const cursor = handle ? this.cursors.get(handle) : undefined;
		if (handle !== null && (!cursor || cursor.pinKey !== pinKey || cursor.projectId !== projectId))
			return failure(409, "directory changed");

		const pins = new Set(pinnedSessions);
		const belongs = (meta: SessionMeta) => meta.cwd === target.cwd && isLocalNavigationSession(meta);
		let pinOffset = cursor?.pinOffset ?? 0;
		let pinOrder: string | undefined;
		let catalogCursor = cursor?.catalogCursor;
		const rows: SessionMeta[] = [];
		if (pinOffset < pins.size) {
			const pinned: SessionMeta[] = [];
			for (let index = 0; index < pinnedSessions.length; index += 100) {
				const results = await this.backend.verifySessionCatalog(
					pinnedSessions.slice(index, index + 100).map((sessionId) => ({ sessionId })),
				);
				for (const result of results) {
					if (result.status === "unknown") return failure(503, "catalog unavailable");
					if (result.status === "present" && result.meta && belongs(result.meta)) pinned.push(result.meta);
				}
			}
			pinned.sort(
				(a, b) =>
					(b.modifiedAt ?? b.createdAt) - (a.modifiedAt ?? a.createdAt) ||
					(a.sessionFile ?? "").localeCompare(b.sessionFile ?? "") ||
					a.sessionId.localeCompare(b.sessionId),
			);
			pinOrder = fingerprint(pinned.map(({ sessionId }) => sessionId));
			if (cursor?.pinOrder && cursor.pinOrder !== pinOrder) return failure(409, "directory changed");
			rows.push(...pinned.slice(pinOffset, pinOffset + limit));
			pinOffset = pinOffset + rows.length < pinned.length ? pinOffset + rows.length : pins.size;
		}
		let hasMore = true;
		if (rows.length < limit) {
			const page = await this.backend.querySessionCatalog({
				cwd: target.cwd,
				archived: false,
				sort: "modified",
				limit: limit - rows.length,
				cursor: catalogCursor,
			});
			if (!page.complete || (page.diagnostics?.errors ?? page.errors) > 0)
				return failure(503, "catalog unavailable");
			rows.push(...page.sessions.filter((meta) => belongs(meta) && !pins.has(meta.sessionId)));
			catalogCursor = page.nextCursor;
			hasMore = !!catalogCursor;
		}
		const runtime = new Set(
			this.backend
				.listActiveSessionRuntime()
				.filter((entry) => entry.streaming || entry.compacting)
				.map((entry) => entry.sessionId),
		);
		const pending = new Set(this.backend.getPendingPermissionRequests().map((entry) => entry.sessionId));
		const body: LanNavigationPage = {
			sessions: [...new Map(rows.map((row) => [row.sessionId, row])).values()].map(({ sessionId, name }) => ({
				sessionId,
				projectId,
				name: name?.trim() || "New session",
				status: pending.has(sessionId) ? "approval" : runtime.has(sessionId) ? "working" : "idle",
			})),
			nextCursor: hasMore
				? this.remember({ projectId, pinKey, pinOffset, pinOrder, catalogCursor })
				: undefined,
		};
		return { status: 200, body };
	}

	private remember(cursor: Continuation): string {
		const id = randomUUID();
		if (this.cursors.size >= 512) this.cursors.delete(this.cursors.keys().next().value as string);
		this.cursors.set(id, cursor);
		return id;
	}
}

function failure(status: number, error: string) {
	return { status, body: { error } };
}
