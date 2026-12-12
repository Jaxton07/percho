import {
	type EnvironmentRef,
	environmentEntityRef,
	environmentKey,
	type RemoteConnectionStatus,
	type SessionCatalogChange,
	type SessionCatalogPage,
	type SessionCatalogProject,
	type SessionCatalogProjects,
	type SessionCatalogQuery,
	type SessionCatalogVerification,
	type SessionMeta,
} from "@percho/shared";
import { create } from "zustand";
import { getExecutionApi } from "../environment-api";
import { useLocalSessionsStore } from "./local-sessions";

export interface CatalogPageState extends SessionCatalogPage {
	query: SessionCatalogQuery;
	loading: boolean;
	loadingStartedAt?: number;
	error?: string;
	/** A read or finished scan confirmed incompleteness, rather than just reporting work in progress. */
	confirmedIncomplete?: boolean;
	invalidated?: boolean;
	connection?: string;
	readToken?: number;
}
export interface CatalogEnvironmentState {
	projects: SessionCatalogProjects | undefined;
	/** Unmerged project identities from a settled discovery, not the retained display cache. */
	projectBaseline?: SessionCatalogProject[];
	projectRead?: { token: number; revision: string; connection?: string; previousRevision?: string };
	loading: boolean;
	error?: string;
	pages: Record<string, CatalogPageState>;
	references?: Record<string, CatalogReferenceState>;
	referenceRevision?: number;
	observedScan?: SessionCatalogChange["scan"];
}
type CatalogReferenceState =
	| { status: "present"; meta: SessionMeta; pending?: SessionMeta }
	| { status: "archived" | "missing"; pending: SessionMeta | undefined; token: number };

export function isRejectedCatalogReference(
	catalog: CatalogEnvironmentState | undefined,
	id: string,
	pending?: SessionMeta,
) {
	const reference = catalog?.references?.[id];
	return reference && reference.status !== "present" && (!pending || pending === reference.pending);
}

function isSidebarIndexQuery(query: SessionCatalogQuery): boolean {
	return !!query.cwd && !query.search && query.archived === false && query.sort === undefined;
}

export function indexedSidebarSessions(
	catalog: CatalogEnvironmentState | undefined,
	currentOnly = false,
): SessionMeta[] {
	return Object.values(catalog?.pages ?? {}).flatMap((page) =>
		isSidebarIndexQuery(page.query) &&
		(!currentOnly ||
			(!page.invalidated &&
				!page.error &&
				(!catalog?.projects || catalog.projects.revision === page.revision)))
			? page.sessions
			: [],
	);
}
interface CatalogStore {
	byEnvironment: Record<string, CatalogEnvironmentState>;
	loadProjects: (environment: EnvironmentRef, refresh?: boolean) => Promise<void>;
	loadPage: (
		environment: EnvironmentRef,
		query: SessionCatalogQuery,
		append?: boolean,
		preserve?: boolean,
		source?: CatalogConnection,
	) => Promise<void>;
	/** Release a transient query owned by the caller. The single search dialog owns global unarchived keys. */
	releasePage: (environment: EnvironmentRef, query: SessionCatalogQuery) => void;
	verifyReferences: (
		environment: EnvironmentRef,
		pinnedIds: readonly string[],
		source?: CatalogConnection,
	) => () => void;
	watch: (environment: EnvironmentRef, source?: CatalogConnection) => () => void;
	invalidate: (environment: EnvironmentRef) => void;
	retainSidebarSearch: (search: string) => void;
	clear: (environment?: EnvironmentRef) => void;
}

export const EMPTY_CATALOG_ENVIRONMENT: CatalogEnvironmentState = {
	projects: undefined,
	loading: false,
	pages: {},
};
export function sessionCatalogPageKey(query: SessionCatalogQuery): string {
	return JSON.stringify([
		query.cwd ?? null,
		query.search ?? null,
		query.archived ?? null,
		query.sort ?? null,
	]);
}
export const catalogConnectionKey = (status: RemoteConnectionStatus) =>
	JSON.stringify([status.epoch, status.generation, status.instanceId]);

type CatalogConnection = { key: string; current: () => boolean };
export function catalogConnection(
	environment: EnvironmentRef,
	key: string | undefined,
	getStatus: () => RemoteConnectionStatus,
): CatalogConnection | undefined {
	if (environment.kind !== "ssh" || key === undefined) return undefined;
	return {
		key,
		current: () => {
			const status = getStatus();
			return (
				status.state === "connected" &&
				!!status.environment &&
				environmentKey(status.environment) === environmentKey(environment) &&
				catalogConnectionKey(status) === key
			);
		},
	};
}

function pageBehindProjects(
	catalog: CatalogEnvironmentState | undefined,
	page: { revision: string; connection?: string; readToken?: number },
): boolean {
	const read = catalog?.projectRead;
	// Revisions are opaque. A known superseded version or a conflicting newer read in
	// this environment/connection is evidence of staleness, not mere inequality.
	return (
		!!read &&
		read.connection === page.connection &&
		read.revision !== page.revision &&
		(read.previousRevision === page.revision || (page.readToken !== undefined && read.token > page.readToken))
	);
}

/** A complete index can still have unread pages; an offline snapshot is never negative evidence. */
export function catalogQueryFacts(
	catalog: CatalogEnvironmentState | undefined,
	query: SessionCatalogQuery,
	online: boolean,
	connection?: string,
) {
	const page = catalog?.pages[sessionCatalogPageKey(query)];
	const current = online && (connection === undefined || page?.connection === connection);
	const scan = page?.scan ?? catalog?.projects?.scan ?? catalog?.observedScan;
	const diagnostics = page?.diagnostics;
	const errors =
		(diagnostics?.errors ?? page?.errors ?? 0) + (catalog?.projects?.environmentDiagnostics?.errors ?? 0);
	const loading = online && (!page || !current || page.loading);
	const incomplete = !!(page && (page.confirmedIncomplete || errors));
	const stale = !!page && (!!page.invalidated || pageBehindProjects(catalog, page));
	// Search must not use stale or in-progress results as evidence that no match exists.
	const partial = !online || !!(page && (!page.complete || page.error || errors || scan || stale));
	const hasMore = !!page?.nextCursor;
	return {
		page,
		current,
		scan,
		diagnostics,
		loading,
		incomplete,
		stale,
		partial,
		hasMore,
		exhausted: current && !loading && !partial && !hasMore,
	};
}

function sameCatalogVersion(a: SessionCatalogChange, b: SessionCatalogChange): boolean {
	return (
		a.revision === b.revision &&
		a.complete === b.complete &&
		a.diagnostics?.revision === b.diagnostics?.revision
	);
}

function hasProjectBaseline(projects: SessionCatalogProjects): boolean {
	if (projects.scan) return false;
	// Individual unreadable/invalid files may omit projects, but do not invalidate directory traversal.
	// Unknown errors (including missing diagnostics from older runtimes) still prevent migration.
	const { unreadable = 0, invalid = 0 } = projects.diagnostics?.reasons ?? {};
	const errors = Math.max(
		projects.errors,
		projects.diagnostics?.errors ?? 0,
		projects.environmentDiagnostics?.errors ?? 0,
	);
	return errors === 0 ? projects.complete : errors === unreadable + invalid;
}

const errorMessage = (error: unknown) => (error instanceof Error ? error.message : String(error));
// The IPC table is being extended separately. Validate each capability at runtime until it lands.
function projectsApi(
	value: unknown,
): value is { querySessionProjects: () => Promise<SessionCatalogProjects> } {
	return (
		typeof value === "object" &&
		value !== null &&
		"querySessionProjects" in value &&
		typeof value.querySessionProjects === "function"
	);
}
function pageApi(
	value: unknown,
): value is { querySessionCatalog: (input: { query: SessionCatalogQuery }) => Promise<SessionCatalogPage> } {
	return (
		typeof value === "object" &&
		value !== null &&
		"querySessionCatalog" in value &&
		typeof value.querySessionCatalog === "function"
	);
}
function watchApi(
	value: unknown,
): value is { onSessionCatalogChanged: (handler: (change: SessionCatalogChange) => void) => () => void } {
	return (
		typeof value === "object" &&
		value !== null &&
		"onSessionCatalogChanged" in value &&
		typeof value.onSessionCatalogChanged === "function"
	);
}

type Watch = {
	refs: number;
	source?: CatalogConnection;
	off: () => void;
	last?: string;
	lastData?: string;
	timer?: ReturnType<typeof setTimeout>;
};
export const useSessionCatalogStore = create<CatalogStore>((set, get) => {
	let sequence = 0;
	const requests = new Map<string, number>();
	const watches = new Map<string, Watch>();
	// Track positive page evidence only for identities in the active reference read.
	const referenceReads = new Map<
		string,
		{ token: number; wanted: Set<string>; seenOnNewerPage: Set<string> }
	>();
	const observationsByEnvironment = new Map<string, SessionCatalogChange & { sequence: number }>();
	const request = (key: string) => {
		const id = ++sequence;
		requests.set(key, id);
		return id;
	};
	const update = (key: string, fn: (state: CatalogEnvironmentState) => CatalogEnvironmentState) =>
		set((state) => ({
			byEnvironment: {
				...state.byEnvironment,
				[key]: fn(state.byEnvironment[key] ?? EMPTY_CATALOG_ENVIRONMENT),
			},
		}));
	// 服务端时长换算为本机展示起点；同一次扫描复用起点，不依赖 SSH 两端时钟同步。
	const localScan = (key: string, scan: SessionCatalogChange["scan"]): SessionCatalogChange["scan"] => {
		if (!scan || scan.elapsedMs === undefined || !Number.isFinite(scan.elapsedMs)) return scan;
		const state = get().byEnvironment[key];
		const known = [
			observationsByEnvironment.get(key)?.scan,
			state?.projects?.scan,
			...Object.values(state?.pages ?? {}).map((page) => page.scan),
		].find((candidate) => candidate?.id === scan.id);
		return { ...scan, startedAt: known?.startedAt ?? Date.now() - Math.max(0, scan.elapsedMs) };
	};
	const cancelRequests = (key: string) => {
		observationsByEnvironment.delete(key);
		referenceReads.delete(key);
		for (const tokenKey of requests.keys()) if (JSON.parse(tokenKey)[0] === key) requests.delete(tokenKey);
		update(key, (state) => ({
			...state,
			loading: false,
			observedScan: undefined,
			projectRead: undefined,
			projectBaseline: undefined,
			pages: Object.fromEntries(
				Object.entries(state.pages).map(([pageKey, page]) => [
					pageKey,
					{ ...page, loading: false, loadingStartedAt: undefined, invalidated: true },
				]),
			),
		}));
	};
	const refresh = (environment: EnvironmentRef) => {
		const key = environmentKey(environment);
		const pages = Object.values(get().byEnvironment[key]?.pages ?? {});
		void get().loadProjects(environment);
		for (const page of pages) void get().loadPage(environment, page.query, false, !!page.query.cwd);
	};
	return {
		byEnvironment: {},
		loadProjects: async (environment, refresh = false) => {
			const key = environmentKey(environment);
			const tokenKey = JSON.stringify([key, "projects"]);
			const source = watches.get(key)?.source;
			if (source && !source.current()) return;
			const token = request(tokenKey);
			const active = () => requests.get(tokenKey) === token && (source?.current() ?? true);
			const observations = observationsByEnvironment.get(key)?.sequence ?? 0;
			update(key, (state) => ({ ...state, loading: true }));
			try {
				const api = getExecutionApi(environment);
				if (!projectsApi(api)) throw new Error("Execution environment does not support querySessionProjects");
				const previous = get().byEnvironment[key]?.projects;
				if (refresh && (!previous || previous.scan !== undefined) && pageApi(api)) {
					await api.querySessionCatalog({ query: { limit: 1, refresh: true } });
					if (!active()) return;
				}
				const result = await api.querySessionProjects();
				const projects = { ...result, scan: localScan(key, result.scan) };
				const observation = observationsByEnvironment.get(key);
				const newer = observation && observation.sequence !== observations ? observation : undefined;
				const superseded = !!newer && !sameCatalogVersion(newer, projects);
				if (active())
					update(key, (state) => ({
						...state,
						projectRead:
							superseded ||
							(state.projectRead?.connection === source?.key &&
								state.projectRead?.revision === projects.revision)
								? state.projectRead
								: {
										token,
										revision: projects.revision,
										connection: source?.key,
										previousRevision:
											state.projectRead?.connection === source?.key ? state.projectRead?.revision : undefined,
									},
						projectBaseline:
							environment.kind === "local" && !superseded && !newer?.scan && hasProjectBaseline(projects)
								? projects.projects
								: undefined,
						projects: {
							...projects,
							...(state.projects &&
							(superseded ||
								!projects.complete ||
								(projects.diagnostics?.errors ?? projects.errors) > 0 ||
								!!projects.scan)
								? {
										projects: [
											...state.projects.projects.filter(
												(old) => !projects.projects.some((item) => item.cwd === old.cwd),
											),
											...projects.projects,
										],
									}
								: {}),
							...((superseded || projects.scan) &&
							projects.errors === 0 &&
							(projects.diagnostics?.errors ?? 0) === 0 &&
							(projects.environmentDiagnostics?.errors ?? 0) === 0 &&
							state.projects &&
							(state.projects.diagnostics?.errors ?? state.projects.errors) > 0
								? {
										errors: state.projects.errors,
										diagnostics: state.projects.diagnostics,
										environmentDiagnostics: state.projects.environmentDiagnostics,
									}
								: {}),
							...(newer ? { scan: newer.scan } : {}),
						},
						loading: false,
						error: superseded || !projects.complete || projects.scan ? state.error : undefined,
					}));
			} catch (error) {
				if (active())
					update(key, (state) => ({
						...state,
						projectBaseline: undefined,
						loading: false,
						error: errorMessage(error),
					}));
			}
		},
		loadPage: async (environment, query, append = false, preserve = false, callerSource) => {
			const key = environmentKey(environment);
			const pageKey = sessionCatalogPageKey(query);
			const tokenKey = JSON.stringify([key, "page", pageKey]);
			const old = get().byEnvironment[key]?.pages[pageKey];
			const source = callerSource ?? watches.get(key)?.source;
			const connection = source?.key;
			if (source && !source.current()) return;
			if (append && (!old?.nextCursor || old.loading || old.connection !== connection)) return;
			const { cursor: _cursor, limit, refresh: forceRefresh, ...base } = query;
			const normalized = { ...base, limit: limit ?? 6 };
			const pending = useLocalSessionsStore.getState().pending;
			const token = request(tokenKey);
			const observations = observationsByEnvironment.get(key)?.sequence ?? 0;
			// Retain the unfiltered page and only the latest search for each project and sort.
			if (query.search) {
				for (const [otherKey, page] of Object.entries(get().byEnvironment[key]?.pages ?? {})) {
					if (
						otherKey !== pageKey &&
						page.query.search &&
						page.query.cwd === query.cwd &&
						page.query.archived === query.archived &&
						page.query.sort === query.sort
					) {
						requests.delete(JSON.stringify([key, "page", otherKey]));
						update(key, (state) => {
							const pages = { ...state.pages };
							delete pages[otherKey];
							return { ...state, pages };
						});
					}
				}
			}
			const initial: CatalogPageState = old ?? {
				query: normalized,
				sessions: [],
				revision: "",
				complete: false,
				errors: 0,
				loading: false,
			};
			update(key, (state) => ({
				...state,
				pages: {
					...state.pages,
					[pageKey]: {
						...initial,
						query: normalized,
						connection,
						loading: true,
						loadingStartedAt: initial.loading ? (initial.loadingStartedAt ?? Date.now()) : Date.now(),
						error: initial.connection === connection ? initial.error : undefined,
					},
				},
			}));
			const active = () => requests.get(tokenKey) === token && (source?.current() ?? true);
			try {
				const api = getExecutionApi(environment);
				if (!pageApi(api)) throw new Error("Execution environment does not support querySessionCatalog");
				let result: SessionCatalogPage;
				let shouldAppend = append;
				try {
					result = await api.querySessionCatalog({
						query: {
							...(append ? { ...base, limit: 16, cursor: old?.nextCursor } : normalized),
							...(forceRefresh === true ? { refresh: true } : {}),
						},
					});
				} catch (error) {
					if (!append || !/stale/i.test(errorMessage(error))) throw error;
					if (!active()) return;
					shouldAppend = false;
					result = await api.querySessionCatalog({ query: normalized });
				}
				if (!active()) return;
				if (!shouldAppend && preserve && old && query.cwd) {
					const target = old.sessions.length;
					while (result.nextCursor && result.sessions.length < target) {
						const next = await api.querySessionCatalog({
							query: {
								...base,
								limit: Math.min(100, target - result.sessions.length),
								cursor: result.nextCursor,
							},
						});
						if (!active()) return;
						if (next.revision !== result.revision) throw new Error("CATALOG_STALE_CURSOR");
						result = { ...next, sessions: [...result.sessions, ...next.sessions] };
						if (!next.sessions.length) break;
					}
				}
				if (shouldAppend && result.revision !== old?.revision) {
					shouldAppend = false;
					result = await api.querySessionCatalog({ query: normalized });
					if (!active()) return;
				}
				const indexed = result.sessions.filter(
					(meta) =>
						environmentKey(environmentEntityRef(meta.sessionId).environment) === key && !meta.archivedAt,
				);
				const observation = observationsByEnvironment.get(key);
				const newer = observation && observation.sequence !== observations ? observation : undefined;
				const knownObservation =
					newer ?? (initial.invalidated && initial.revision === result.revision ? observation : undefined);
				const invalidated =
					(!!knownObservation && !sameCatalogVersion(knownObservation, result)) ||
					pageBehindProjects(get().byEnvironment[key], {
						revision: result.revision,
						connection,
						readToken: token,
					});
				const positive = !invalidated && query.archived !== true ? indexed : [];
				const read = referenceReads.get(key);
				if (read && token > read.token) {
					for (const meta of positive)
						if (read.wanted.has(meta.sessionId)) read.seenOnNewerPage.add(meta.sessionId);
				}
				update(key, (state) => {
					const retained = state.pages[pageKey];
					if (!retained) return state;
					let references = state.references;
					for (const meta of positive) {
						const reference = references?.[meta.sessionId];
						if (reference && reference.status !== "present" && token > reference.token) {
							references = { ...references };
							delete references[meta.sessionId];
						}
					}
					// Superseded pages are not evidence of absence. Retain displayed rows and any
					// newly returned rows, but do not let these snapshots confirm references.
					const sessions = invalidated
						? [
								...new Map(
									[...result.sessions, ...retained.sessions].map((meta) => [meta.sessionId, meta]),
								).values(),
							]
						: shouldAppend
							? [...initial.sessions, ...result.sessions]
							: result.sessions;
					return {
						...state,
						references,
						pages: {
							...state.pages,
							[pageKey]: {
								...result,
								confirmedIncomplete: invalidated
									? retained.confirmedIncomplete
									: !result.complete && (!result.scan || result.errors > 0 || initial.confirmedIncomplete),
								...(invalidated
									? {
											error: retained.error,
											...((retained.diagnostics?.errors ?? retained.errors) >
											(result.diagnostics?.errors ?? result.errors)
												? { diagnostics: retained.diagnostics, errors: retained.errors }
												: {}),
										}
									: {}),
								scan: newer && environment.kind === "local" ? newer.scan : localScan(key, result.scan),
								invalidated,
								sessions:
									query.archived === false && references
										? sessions.filter(
												(meta) => (references[meta.sessionId]?.status ?? "present") === "present",
											)
										: sessions,
								query: normalized,
								connection,
								readToken: token,
								loading: false,
							},
						},
					};
				});
				// Only the unfiltered sidebar page can take over the original navigation row.
				const landed = get().byEnvironment[key]?.pages[pageKey];
				if (isSidebarIndexQuery(query) && !landed?.invalidated && active()) {
					const refs = get().byEnvironment[key]?.references;
					for (const meta of indexed) {
						const expected = pending[meta.sessionId];
						if (
							expected &&
							expected.cwd === query.cwd &&
							meta.cwd === query.cwd &&
							(refs?.[meta.sessionId]?.status ?? "present") === "present"
						)
							useLocalSessionsStore.getState().forget(meta.sessionId, expected);
					}
				}
			} catch (error) {
				if (active())
					update(key, (state) => ({
						...state,
						pages: {
							...state.pages,
							[pageKey]: {
								...initial,
								...state.pages[pageKey],
								loading: false,
								loadingStartedAt: undefined,
								error: errorMessage(error),
							},
						},
					}));
			}
		},
		releasePage: (environment, query) => {
			const key = environmentKey(environment);
			const pageKey = sessionCatalogPageKey(query);
			requests.delete(JSON.stringify([key, "page", pageKey]));
			if (!get().byEnvironment[key]?.pages[pageKey]) return;
			update(key, (state) => {
				const pages = { ...state.pages };
				delete pages[pageKey];
				return { ...state, pages };
			});
		},
		verifyReferences: (environment, pinnedIds, callerSource) => {
			const key = environmentKey(environment);
			const tokenKey = JSON.stringify([key, "references"]);
			const token = request(tokenKey);
			const snapshot = get().byEnvironment[key];
			const source = callerSource ?? watches.get(key)?.source;
			if (source && !source.current()) return () => {};
			const pending = useLocalSessionsStore.getState().pending;
			const indexed = new Set(
				indexedSidebarSessions(snapshot, true)
					.filter(
						(meta) =>
							!meta.archivedAt && environmentKey(environmentEntityRef(meta.sessionId).environment) === key,
					)
					.map((meta) => meta.sessionId),
			);
			const references = [...new Set([...pinnedIds, ...Object.keys(pending)])]
				.filter((id) => environmentKey(environmentEntityRef(id).environment) === key && !indexed.has(id))
				.map((sessionId) => ({
					sessionId,
					...(pending[sessionId]?.sessionFile ? { sessionFile: pending[sessionId].sessionFile } : {}),
				}));
			const wanted = new Set(references.map((ref) => ref.sessionId));
			const read = { token, wanted, seenOnNewerPage: new Set<string>() };
			referenceReads.set(key, read);
			const active = () => {
				const catalog = get().byEnvironment[key];
				return (
					requests.get(tokenKey) === token &&
					(source?.current() ?? true) &&
					catalog?.referenceRevision === snapshot?.referenceRevision &&
					catalog?.projects?.revision === snapshot?.projects?.revision
				);
			};
			for (let offset = 0; offset < references.length; offset += 100) {
				const batch = references.slice(offset, offset + 100);
				const ids = new Set(batch.map((ref) => ref.sessionId));
				void (async () => {
					let results: SessionCatalogVerification[];
					try {
						results = await getExecutionApi(environment).verifySessionCatalog({ references: batch });
					} catch {
						return; // A failed read cannot invalidate the last known candidate.
					}
					if (!active()) return;
					const currentPending = useLocalSessionsStore.getState().pending;
					const prior = get().byEnvironment[key]?.references;
					const changes: Record<string, CatalogReferenceState> = {};
					const rejected = new Set<string>();
					for (const { reference, status, meta } of results) {
						const id = reference.sessionId;
						if (!id || !ids.has(id) || (meta && meta.sessionId !== id) || currentPending[id] !== pending[id])
							continue;
						const expected = pending[id];
						if (status === "present" && meta && !meta.archivedAt) {
							changes[id] = { status, meta, pending: expected };
						} else if (status === "archived" || status === "missing") {
							if (read.seenOnNewerPage.has(id)) continue;
							// An empty creation can have a planned pathname but no conversation file yet.
							// A fork with history is already materialized; authoritative absence applies to it.
							const last = prior?.[id];
							if (
								status === "missing" &&
								expected?.messageCount === 0 &&
								!meta &&
								!(last?.status === "present" && last.pending === expected)
							)
								continue;
							changes[id] = { status, pending: expected, token };
							rejected.add(id);
						}
					}
					if (!Object.keys(changes).length) return;
					update(key, (state) => ({
						...state,
						references: { ...state.references, ...changes },
						pages: rejected.size
							? Object.fromEntries(
									Object.entries(state.pages).map(([pageKey, page]) => [
										pageKey,
										page.query.archived === false &&
										page.sessions.some((meta) => rejected.has(meta.sessionId))
											? { ...page, sessions: page.sessions.filter((meta) => !rejected.has(meta.sessionId)) }
											: page,
									]),
								)
							: state.pages,
					}));
					for (const id of rejected) {
						if (pending[id]) useLocalSessionsStore.getState().forget(id, pending[id]);
					}
				})();
			}
			// Preserve pinned candidates already on an indexed page and any definitive rejection.
			if (snapshot?.references) {
				const retained = Object.entries(snapshot.references).filter(
					([id, value]) => wanted.has(id) || pinnedIds.includes(id) || value.status !== "present",
				);
				if (retained.length !== Object.keys(snapshot.references).length)
					update(key, (state) => ({ ...state, references: Object.fromEntries(retained) }));
			}
			return () => {
				if (requests.get(tokenKey) === token) requests.delete(tokenKey);
				if (referenceReads.get(key) === read) referenceReads.delete(key);
			};
		},
		watch: (environment, source) => {
			const key = environmentKey(environment);
			let watch = watches.get(key);
			if (watch && watch.source?.key !== source?.key) {
				watches.delete(key);
				clearTimeout(watch.timer);
				watch.off();
				cancelRequests(key);
				watch = undefined;
			}
			if (watch) watch.refs++;
			else {
				const existing = get().byEnvironment[key];
				const baseline = existing?.projects ?? Object.values(existing?.pages ?? {})[0];
				watch = {
					refs: 1,
					source,
					off: () => {},
					lastData: baseline
						? JSON.stringify([baseline.revision, baseline.complete, baseline.diagnostics?.revision])
						: undefined,
				};
				watches.set(key, watch);
				const entry = watch;
				try {
					const api = getExecutionApi(environment);
					if (!watchApi(api))
						throw new Error("Execution environment does not support onSessionCatalogChanged");
					entry.off = api.onSessionCatalogChanged((change) => {
						if (watches.get(key) !== entry || (source && !source.current())) return;
						const signature = JSON.stringify({
							revision: change.revision,
							complete: change.complete,
							scan: change.scan && { id: change.scan.id, startedAt: change.scan.startedAt },
							diagnosticsRevision: change.diagnostics?.revision,
						});
						if (entry.last === signature) return;
						entry.last = signature;
						const scan = localScan(key, change.scan);
						const dataSignature = JSON.stringify([
							change.revision,
							change.complete,
							change.diagnostics?.revision,
						]);
						const changed = entry.lastData !== dataSignature;
						const scanFinished =
							!scan &&
							!!(observationsByEnvironment.get(key)?.scan || get().byEnvironment[key]?.projects?.scan);
						observationsByEnvironment.set(key, { ...change, sequence: ++sequence, scan });
						update(key, (state) => ({
							...state,
							projectBaseline: changed ? undefined : state.projectBaseline,
							referenceRevision: changed ? sequence : state.referenceRevision,
							observedScan: scan,
							projects: state.projects
								? {
										...state.projects,
										scan,
										...(change.diagnostics && change.diagnostics.errors > 0
											? { diagnostics: change.diagnostics }
											: {}),
									}
								: undefined,
							pages: Object.fromEntries(
								Object.entries(state.pages).map(([pageKey, page]) => [
									pageKey,
									{
										...page,
										...(environment.kind === "local" ? { scan } : {}),
										confirmedIncomplete:
											page.confirmedIncomplete ||
											(!scan && !change.complete && !page.complete && page.revision === change.revision),
										invalidated: page.invalidated || changed,
									},
								]),
							),
						}));
						if (!changed) {
							if (
								environment.kind === "local" &&
								scanFinished &&
								!entry.timer &&
								!get().byEnvironment[key]?.projectBaseline
							)
								void get().loadProjects(environment);
							return;
						}
						entry.lastData = dataSignature;
						if (entry.timer) return;
						entry.timer = setTimeout(() => {
							entry.timer = undefined;
							if (watches.get(key) === entry) refresh(environment);
						}, 150);
					});
					// 新的远端连接不能依赖断线前的空搜索缓存或等待下一次目录变化。
					if (environment.kind === "ssh") refresh(environment);
					else void get().loadProjects(environment);
				} catch (error) {
					watches.delete(key);
					clearTimeout(entry.timer);
					cancelRequests(key);
					update(key, (state) => ({ ...state, loading: false, error: errorMessage(error) }));
				}
			}
			const entry = watch;
			let disposed = false;
			return () => {
				if (disposed) return;
				disposed = true;
				if (watches.get(key) !== entry) return;
				if (--entry.refs === 0) {
					watches.delete(key);
					clearTimeout(entry.timer);
					entry.off();
					cancelRequests(key);
				}
			};
		},
		invalidate: (environment) => {
			update(environmentKey(environment), (state) => ({ ...state, referenceRevision: ++sequence }));
			refresh(environment);
		},
		retainSidebarSearch: (search) => {
			for (const [key, state] of Object.entries(get().byEnvironment)) {
				const stale = Object.entries(state.pages).filter(
					([, page]) =>
						page.query.cwd &&
						page.query.archived === false &&
						page.query.search &&
						page.query.search !== search,
				);
				if (!stale.length) continue;
				for (const [pageKey] of stale) requests.delete(JSON.stringify([key, "page", pageKey]));
				update(key, (current) => {
					const pages = { ...current.pages };
					for (const [pageKey] of stale) delete pages[pageKey];
					return { ...current, pages };
				});
			}
		},
		clear: (environment) => {
			const keys = environment
				? [environmentKey(environment)]
				: [...new Set([...Object.keys(get().byEnvironment), ...watches.keys()])];
			for (const key of keys) {
				const watch = watches.get(key);
				watches.delete(key);
				observationsByEnvironment.delete(key);
				referenceReads.delete(key);
				clearTimeout(watch?.timer);
				watch?.off();
				for (const tokenKey of requests.keys())
					if (JSON.parse(tokenKey)[0] === key) requests.delete(tokenKey);
			}
			set((state) => {
				const next = { ...state.byEnvironment };
				for (const key of keys) delete next[key];
				return { byEnvironment: next };
			});
		},
	};
});
