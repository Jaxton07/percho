import { type EnvironmentRef, environmentEntityRef, environmentKey, type SessionMeta } from "@percho/shared";
import {
	type CatalogEnvironmentState,
	indexedSidebarSessions,
	isRejectedCatalogReference,
} from "../stores/session-catalog";

type Catalogs = Readonly<Record<string, CatalogEnvironmentState>>;

/** The same unfiltered session candidates supply group rendering and first-join registration. */
export function sidebarProjectCandidates(
	catalogs: Catalogs,
	known: readonly SessionMeta[],
	memory: readonly SessionMeta[],
	pending: Readonly<Record<string, SessionMeta>>,
	pinnedSessions: readonly string[],
): SessionMeta[] {
	const pins = new Set(pinnedSessions);
	const entries = new Map<string, SessionMeta>();
	const accept = (session: SessionMeta) => {
		const id = session.sessionId;
		const key = environmentKey(environmentEntityRef(id).environment);
		if (
			environmentKey(environmentEntityRef(session.cwd).environment) === key &&
			!isRejectedCatalogReference(catalogs[key], id, pending[id])
		)
			entries.set(id, session);
	};
	for (const session of [...known, ...memory])
		if (pins.has(session.sessionId) || !session.sessionFile) accept(session);
	if (pins.size)
		for (const catalog of Object.values(catalogs)) {
			for (const session of indexedSidebarSessions(catalog)) if (pins.has(session.sessionId)) accept(session);
			for (const [id, reference] of Object.entries(catalog.references ?? {}))
				if (reference.status === "present" && pins.has(id)) accept(reference.meta);
		}
	for (const session of Object.values(pending)) accept(session);
	return [...entries.values()];
}

export function sidebarProjectSummaries(environments: readonly EnvironmentRef[], catalogs: Catalogs) {
	return environments.flatMap(
		(environment) => catalogs[environmentKey(environment)]?.projects?.projects ?? [],
	);
}
